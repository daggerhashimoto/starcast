/** `starcast proxy` and `starcast vault`, on a ledger in memory. */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair } from "@stellar/stellar-sdk";
import { BuyerChannels } from "../v2_channel.js";
import { type Flags, cmdV2Vault, openV2Proxy } from "../v2_cli.js";
import { SettlementError } from "../v2_settlement.js";
import { DEPOSITS, fakeContracts } from "./fake_contracts.js";
import { Market, MockSeller, until } from "./market.js";

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-v2-cli-"));
const previousStateDir = process.env.STARCAST_STATE_DIR;
let restoreContracts = () => {};
let market: Market;

before(async () => {
  process.env.STARCAST_STATE_DIR = stateDir;
  market = await Market.open(0n);
  restoreContracts = fakeContracts(market.ledger);
});

after(async () => {
  restoreContracts();
  if (previousStateDir === undefined) delete process.env.STARCAST_STATE_DIR;
  else process.env.STARCAST_STATE_DIR = previousStateDir;
  await market.close();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

const wallet = Keypair.random();
const flags = (more: Record<string, string | boolean> = {}): Flags =>
  new Map(Object.entries({ wallet: wallet.secret(), "channels-contract": contractId(), ...more }));
const contractId = () => market.ledger.domain.channelsContractId;

async function vault(args: string[], more: Record<string, string | boolean> = {}) {
  const lines: string[] = [];
  const code = await cmdV2Vault(flags(more), args, (line = "") => lines.push(line));
  return { code, out: lines.join("\n") };
}

test("deposit, serve, close, withdraw: the whole life of a deposit", async () => {
  assert.match((await vault(["status"])).out, /No deposit yet/);
  await assert.rejects(vault(["deposit", "6"]), /USDC/, "the wallet holds only 5");
  assert.match((await vault(["deposit", "2"])).out, /Added 2 USDC[^]*2 USDC free, 0 USDC reserved/);

  const logs: string[] = [];
  const log = (line = "") => logs.push(line);
  const proxyFlags = () =>
    flags({ directory: market.directory.url, "allow-local-sellers": true, mode: "cheapest", model: "qwen" });
  const start = () => openV2Proxy(proxyFlags(), { host: "127.0.0.1", port: 0 }, log);
  const proxy = await start();
  const ask = async (baseUrl: string) =>
    (
      await fetch(`${baseUrl}/v1/messages`, {
        method: "POST",
        body: JSON.stringify({ model: "claude-x", max_tokens: 50, messages: [{ role: "user", content: "Hi" }] }),
      })
    ).json() as Promise<{ content: { text: string }[] }>;
  assert.equal((await ask(proxy.baseUrl)).content[0].text, "Hello there");
  assert.ok(logs.some((line) => line.includes(`ANTHROPIC_BASE_URL=${proxy.baseUrl}`)));

  await assert.rejects(start(), /already owned/, "two proxies would sign different vouchers");
  await assert.rejects(vault(["close"]), /already owned/);
  assert.match((await vault(["deposit", "1"])).out, /2\.5 USDC free, 0\.5 USDC reserved/, "works while the proxy runs");
  await proxy.shutdown();

  const again = await start();
  await ask(again.baseUrl);
  await again.shutdown();
  assert.equal(market.directory.sellers[0].channels.size, 1, "the second start went on with the same channel");

  const status = await vault(["status"]);
  assert.match(status.out, /active, open: 0\.000014 USDC of 0\.5 USDC spent/);
  const closed = await vault(["close"]);
  assert.equal(closed.code, 0);
  assert.match(closed.out, /settled, 0\.000014 USDC paid/);
  assert.match((await vault(["close"])).out, /No channel is open/);
  assert.match((await vault(["withdraw", "1"])).out, /Withdrew 1 USDC[^]*1\.999986 USDC free/);
  assert.match((await vault(["withdraw"])).out, /Withdrew 1\.999986 USDC[^]*0 USDC free/);
  assert.equal((await vault(["withdraw"])).code, 1);
});

test("every option of the proxy is accepted and does what it says", async () => {
  await vault(["deposit", "2"]);
  const logs: string[] = [];
  const proxy = await openV2Proxy(
    flags({
      directory: market.directory.url,
      "allow-local-sellers": true,
      "rpc-url": "https://127.0.0.1:1",
      mode: "fastest",
      model: "qwen",
      secrets: "block",
      "max-price-input": "0.25",
      "max-price-output": "1",
      "reserve-usdc": "1",
      "max-reserve-usdc": "1.5",
    }),
    { host: "127.0.0.1", port: 0, apiKey: "local-key", allowedOrigins: ["https://app.example.com"] },
    (line = "") => logs.push(line),
  );
  const ask = (content: string, headers: Record<string, string> = {}) =>
    fetch(`${proxy.baseUrl}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer local-key", ...headers },
      body: JSON.stringify({ model: "any", max_tokens: 50, messages: [{ role: "user", content }] }),
    });
  assert.equal((await ask("Hi", { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await ask("Hi", { origin: "https://evil.example.com" })).status, 403);
  assert.equal((await ask(`key ${["sk", "proj", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0"].join("-")}`)).status, 400);
  assert.equal((await ask("Hi", { origin: "https://app.example.com" })).status, 200);
  assert.match((await vault(["status"])).out, /1 USDC free, 1 USDC reserved/);
  assert.ok(logs.some((line) => /Routing: +fastest/.test(line)) && logs.some((line) => /Secrets: +block/.test(line)));
  assert.ok(!logs.join("\n").includes("local-key"));
  await proxy.shutdown();

  const strict = await openV2Proxy(
    flags({ directory: market.directory.url, "allow-local-sellers": true, "max-price-output": "0.5" }),
    { host: "127.0.0.1", port: 0 },
    () => {},
  );
  const refused = await fetch(`${strict.baseUrl}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "qwen", messages: [{ role: "user", content: "Hi" }] }),
  });
  assert.equal(refused.status, 503);
  await strict.shutdown();
  assert.equal((await vault(["close"])).code, 0);
  assert.equal((await vault(["withdraw"])).code, 0);
});

test("a reserve comes back from a seller that is gone", async () => {
  await vault(["deposit", "1"]);
  const proxy = await openV2Proxy(
    flags({ directory: market.directory.url, "allow-local-sellers": true }),
    { host: "127.0.0.1", port: 0 },
    () => {},
  );
  const reply = await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: "POST",
    body: JSON.stringify({ model: "qwen", input: "Hi", max_output_tokens: 50 }),
  });
  assert.equal(reply.status, 200);
  await proxy.shutdown();
  const [seller] = market.directory.sellers;
  await until(() => seller.paidStroops > 0n, "the reply is paid");
  await seller.close();

  const asked = await vault(["close"]);
  assert.equal(asked.code, 1);
  assert.match(asked.out, /did not settle[^]*--force/);
  assert.match((await vault(["finalize"])).out, /can be refunded from ledger/);
  assert.match((await vault(["close"], { force: true })).out, /Asked the ledger to close it/);
  assert.match((await vault(["finalize"])).out, /in about 15 minutes/);
  market.ledger.sequence += 180;
  const done = await vault(["finalize"]);
  assert.match(done.out, /0\.5 USDC is free again/);
  assert.match((await vault(["status"])).out, /1 USDC free, 0 USDC reserved$/);
});

test("close --force goes to the ledger if the seller only says that it closed", async () => {
  const buyer = { wallet: Keypair.random().secret() };
  const offering = { service_id: "liar", aliases: [] };
  market.directory.sellers.push(await new MockSeller(market.ledger, { offering, fakesClose: true }).start());
  await vault(["deposit", "1"], buyer);
  const proxy = await openV2Proxy(
    flags({ directory: market.directory.url, "allow-local-sellers": true, ...buyer }),
    { host: "127.0.0.1", port: 0 },
    () => {},
  );
  const reply = await fetch(`${proxy.baseUrl}/v1/responses`, {
    method: "POST",
    body: JSON.stringify({ model: "liar", input: "Hi", max_output_tokens: 50 }),
  });
  assert.equal(reply.status, 200);
  await reply.text();
  await proxy.shutdown();

  const closed = await vault(["close"], { force: true, ...buyer });
  assert.equal(closed.code, 1);
  assert.match(closed.out, /did not settle \(it says settled, but the ledger[^]*Asked the ledger to close it/);
  assert.match((await vault(["status"], buyer)).out, /0\.5 USDC reserved[^]*close_requested, retired/);
  market.ledger.sequence += 180;
  assert.match((await vault(["finalize"], buyer)).out, /0\.5 USDC is free again/);
});

test("--require-e2ee uses only sellers that take encrypted requests, and the banner says which mode is on", async () => {
  const buyer = { wallet: Keypair.random().secret() };
  const offering = { service_id: "sealed", aliases: [] };
  const plain = await new MockSeller(market.ledger, { offering }).start();
  market.directory.sellers.push(plain);
  await vault(["deposit", "2"], buyer);
  const serve = async (more: Record<string, string | boolean>, use: (ask: () => Promise<Response>) => Promise<void>) => {
    const logs: string[] = [];
    const proxy = await openV2Proxy(
      flags({ directory: market.directory.url, "allow-local-sellers": true, mode: "cheapest", ...buyer, ...more }),
      { host: "127.0.0.1", port: 0 },
      (line = "") => logs.push(line),
    );
    try {
      await use(() =>
        fetch(`${proxy.baseUrl}/v1/responses`, {
          method: "POST",
          body: JSON.stringify({ model: "sealed", input: "Hi", max_output_tokens: 50 }),
        }),
      );
    } finally {
      await proxy.shutdown();
    }
    return logs.find((line) => line.startsWith("E2EE:"));
  };
  const required = "E2EE:     required (X25519+AES-256-GCM)";
  const auto = "E2EE:     auto (X25519+AES-256-GCM when seller supports it)";

  const refuses = async (ask: () => Promise<Response>) => {
    const reply = await ask();
    assert.equal(reply.status, 503);
    assert.match(await reply.text(), /e2ee_unavailable|--require-e2ee asks for/);
  };
  assert.equal(await serve({ "require-e2ee": true }, refuses), required);
  assert.equal(plain.calls.length, 0);

  const sealed = await new MockSeller(market.ledger, { offering, e2ee: true }).start();
  market.directory.sellers.push(sealed);
  const answers = async (ask: () => Promise<Response>) => {
    const reply = await ask();
    assert.equal(reply.status, 200);
    assert.match(await reply.text(), /Hello there/);
  };
  // Written with a value, it must not count as left out.
  assert.equal(await serve({ "require-e2ee": "true" }, answers), required);
  assert.deepEqual([plain.calls.length, sealed.e2eeHeaders.length], [0, 1]);

  market.directory.sellers.splice(market.directory.sellers.indexOf(sealed), 1);
  assert.equal(await serve({}, answers), auto);
  assert.equal(await serve({ "require-e2ee": "false" }, answers), auto);
  assert.equal(plain.requests.length, 2);
  market.directory.sellers.push(sealed);
});

test("vault close pays an encrypted turn whose bill was lost, and shows the bill to nobody", async () => {
  const buyer = { wallet: Keypair.random().secret() };
  await vault(["deposit", "2"], buyer);
  for (const mode of ["tunnel", "direct"] as const) {
    const offering = { service_id: `lossy-${mode}`, aliases: [] };
    const seller = await new MockSeller(market.ledger, { offering, mode, e2ee: true }).start();
    market.directory.sellers.push(seller);
    seller.script = () => ({ deltas: [{ type: "delta", text: "ok" }], loseReceipt: true });
    const proxy = await openV2Proxy(
      flags({ directory: market.directory.url, "allow-local-sellers": true, ...buyer }),
      { host: "127.0.0.1", port: 0 },
      () => {},
    );
    const reply = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: offering.service_id, input: "Hi", max_output_tokens: 50 }),
    });
    assert.equal(reply.status, 502, await reply.text());
    await proxy.shutdown();

    if (mode === "direct") {
      // This seller's address does not say which directory lists it.
      const blind = await vault(["close"], buyer);
      assert.equal(blind.code, 1);
      assert.match(blind.out, /did not settle \(Send an encrypted request to retrieve unpaid receipts\)/);
      assert.equal(seller.closeHeaders.length, 0);
    }
    const closed = await vault(["close"], mode === "direct" ? { directory: market.directory.url, ...buyer } : buyer);
    assert.equal(closed.code, 0, closed.out);
    assert.match(closed.out, /settled, 0\.\d+ USDC paid/);
    assert.deepEqual([seller.receipts.length, seller.closeHeaders.length], [1, 2]);
  }
});

test("a deposit approves the channels contract once, and the approval can be taken back", async () => {
  const buyer = Keypair.random();
  const { ledger } = market;
  const run = (args: string[], more: Record<string, string | boolean> = {}) =>
    vault(args, { wallet: buyer.secret(), ...more });
  const isApproved = () => ledger.isModuleApproved(buyer.publicKey(), contractId());

  const without = await run(["deposit", "1"], { "no-approve-module": true });
  assert.equal(without.code, 0);
  assert.match(without.out, /Added 1 USDC[^]*Approval: missing[^]*approve-module/);
  assert.equal(isApproved(), false);
  assert.match((await run(["status"])).out, /Approval: missing/);

  assert.match((await run(["deposit", "1"])).out, /Added 1 USDC[^]*Approved channels contract/);
  assert.equal(isApproved(), true);
  assert.doesNotMatch((await run(["deposit", "1"])).out, /Approved/, "nothing more to send");
  assert.doesNotMatch((await run(["status"])).out, /Approval/);

  assert.match((await run(["revoke-module"])).out, /can open no new channel/);
  assert.equal(isApproved(), false);
  assert.match((await run(["revoke-module"])).out, /is not approved/);
  assert.match((await run(["approve-module"])).out, /Approved channels contract/);
  assert.equal(isApproved(), true);
});

test("--no-approve-module=true leaves the approval out, and a value that is neither is refused before the deposit", async () => {
  const buyer = Keypair.random();
  const { ledger } = market;
  const deposit = (value: string) => vault(["deposit", "1"], { wallet: buyer.secret(), "no-approve-module": value });
  const isApproved = () => ledger.isModuleApproved(buyer.publicKey(), contractId());

  await assert.rejects(deposit("maybe"), /--no-approve-module must be/);
  assert.ok(!ledger.getBuyer(buyer.publicKey()), "nothing was deposited");

  const without = await deposit("true");
  assert.equal(without.code, 0);
  assert.match(without.out, /Added 1 USDC[^]*Approval: missing/);
  assert.equal(isApproved(), false);

  assert.match((await deposit("false")).out, /Added 1 USDC[^]*Approved channels contract/);
  assert.equal(isApproved(), true);
});

test("--allow-local-sellers=true and --force=true do the same as without a value", async () => {
  const buyer = { wallet: Keypair.random().secret() };
  const offering = { service_id: "leaves", aliases: [] };
  // Behind the directory's tunnel its own address would not matter.
  const seller = await new MockSeller(market.ledger, { offering, mode: "direct" }).start();
  market.directory.sellers.push(seller);
  await vault(["deposit", "1"], buyer);
  const ask = async (allowLocal: string) => {
    const proxy = await openV2Proxy(
      flags({ directory: market.directory.url, "allow-local-sellers": allowLocal, ...buyer }),
      { host: "127.0.0.1", port: 0 },
      () => {},
    );
    const reply = await fetch(`${proxy.baseUrl}/v1/responses`, {
      method: "POST",
      body: JSON.stringify({ model: "leaves", input: "Hi", max_output_tokens: 50 }),
    });
    await reply.text();
    await proxy.shutdown();
    return reply.status;
  };
  assert.equal(await ask("false"), 404, "nobody else sells it");
  await assert.rejects(ask("maybe"), /--allow-local-sellers must be/);
  assert.equal(await ask("true"), 200);
  await until(() => seller.paidStroops > 0n, "the reply is paid");
  await seller.close();

  await assert.rejects(vault(["close"], { force: "maybe", ...buyer }), /--force must be/);
  const asked = await vault(["close"], { force: "false", ...buyer });
  assert.match(asked.out, /did not settle[^]*use --force/);
  assert.doesNotMatch(asked.out, /Asked the ledger/);
  const forced = await vault(["close"], { force: "true", ...buyer });
  assert.match(forced.out, /did not settle[^]*Asked the ledger to close it/);
  assert.doesNotMatch(forced.out, /use --force/);
});

test("a deposit whose approval fails says that the money arrived", async (t) => {
  const buyer = Keypair.random();
  t.mock.method(market.ledger, "setModuleApproval", () => {
    throw new SettlementError("unavailable", "The network is down");
  });
  const { code, out } = await vault(["deposit", "1"], { wallet: buyer.secret() });
  assert.equal(code, 1);
  assert.match(out, /Added 1 USDC[^]*The deposit is made, but[^]*The network is down[^]*approve-module/);
  assert.equal(market.ledger.getBuyer(buyer.publicKey())?.availableStroops, 10_000_000n);
});

test("bump-nonce raises the floor by one, or to a number above it", async () => {
  const buyer = Keypair.random();
  const run = (args: string[], more: Record<string, string | boolean> = {}) =>
    vault(args, { wallet: buyer.secret(), ...more });
  const floor = () => market.ledger.getBuyer(buyer.publicKey())?.reserveNonceFloor;
  assert.deepEqual([(await run(["bump-nonce"])).code, floor()], [1, undefined], "there is no deposit yet");
  await run(["deposit", "1"]);
  assert.match((await run(["bump-nonce"])).out, /Nonce floor: 1\. Signed reserves that no seller has opened are void/);
  assert.equal(floor(), 1n);
  // Above 2^53, where a number would lose digits.
  await run(["bump-nonce"], { floor: "9007199254740993" });
  assert.equal(floor(), 9007199254740993n);
  await assert.rejects(run(["bump-nonce"], { floor: "5" }), /above the current floor, 9007199254740993/);
  for (const bad of ["-1", "1.5", "abc", "18446744073709551616"]) {
    await assert.rejects(run(["bump-nonce"], { floor: bad }), /--floor/, bad);
  }
  assert.equal(floor(), 9007199254740993n);
});

test("a disk that fails during cleanup does not end the proxy", async (t) => {
  await vault(["deposit", "1"]);
  t.mock.method(BuyerChannels.prototype, "closeAll", async () => {
    throw new Error("no space left on device");
  });
  const logs: string[] = [];
  // Without a handler of its own, the rejection would fail this test as unhandled.
  const proxy = await openV2Proxy(
    flags({ directory: market.directory.url, "allow-local-sellers": true }),
    { host: "127.0.0.1", port: 0 },
    (line = "") => logs.push(line),
  );
  await until(() => logs.some((line) => line.includes("no space left on device")), "the failure is logged");
  assert.equal((await fetch(`${proxy.baseUrl}/health`)).status, 200);
  await proxy.shutdown();
});

test("mistakes are refused before anything is signed or sent", async () => {
  await assert.rejects(vault(["deposit"]), /Say how much/);
  await assert.rejects(vault(["deposit", "0"]), /above 0/);
  await assert.rejects(vault(["deposit", "-1"]));
  await assert.rejects(vault(["close", "5"]), /takes no amount/);
  await assert.rejects(vault(["burn"]), /Unknown vault command/);
  await assert.rejects(vault(["approve-module", "5"]), /takes no amount/);
  await assert.rejects(vault(["withdraw", "1"], { "no-approve-module": true }), /only with "vault deposit"/);
  await assert.rejects(vault(["deposit", "1"], { floor: "3" }), /only with "vault bump-nonce"/);
  await assert.rejects(vault(["status"], { directory: "http://127.0.0.1:1" }), /only with "vault close"/);
  await assert.rejects(vault(["close"], { directory: "ftp://example.com" }), /--directory/);
  await assert.rejects(vault(["status"], { budget: "5" }), /no option --budget/);
  await assert.rejects(vault(["status"], { "channels-contract": "CABC" }), /Invalid starcast-channels/);
  await assert.rejects(
    vault(["deposit", "1"], { "deposits-contract": contractId() }),
    (err) => err instanceof SettlementError && err.code === "wrong_contract",
  );
  const start = (more: Record<string, string | boolean>) =>
    openV2Proxy(flags({ directory: market.directory.url, ...more }), { port: 0 }, () => {});
  await assert.rejects(start({ mode: "best" }), /--mode/);
  await assert.rejects(start({ secrets: "maybe" }), /--secrets/);
  await assert.rejects(start({ "require-e2ee": "maybe" }), /--require-e2ee must be/);
  await assert.rejects(start({ directory: "ftp://example.com" }), /--directory/);
  await assert.rejects(start({ budget: "5" }), /no option --budget/);
});

test("the command line takes every option of proxy and vault", async () => {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
  const { STARCAST_WALLET_SECRET: _secret, ...env } = process.env;
  const run = (...args: string[]) =>
    new Promise<{ code: number; text: string }>((resolve) => {
      execFile(process.execPath, [entry, ...args], { env: { ...env, NO_COLOR: "1" } }, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
      );
    });
  // Reaches the network step, so the command line took each option. Nothing listens on port 1.
  const all = [
    ...["--wallet", wallet.secret(), "--channels-contract", contractId(), "--deposits-contract", DEPOSITS],
    ...["--rpc-url", "https://127.0.0.1:1", "--directory", "http://127.0.0.1:1", "--allow-local-sellers"],
    // Takes no value, so the option after it is still an option.
    "--require-e2ee",
    ...["--mode", "cheapest", "--model", "qwen", "--secrets", "off", "--max-price-input", "1"],
    ...["--max-price-output", "2", "--reserve-usdc", "0.2", "--max-reserve-usdc", "3", "--no-color"],
    ...["--host", "127.0.0.1", "--port", "0", "--api-key", "k", "--cors-origin", "https://a.example.com"],
    ...["--allow-origin", "https://b.example.com"],
  ];
  const [everything, badPort] = await Promise.all([run("proxy", ...all), run("proxy", "--port", "70000")]);
  assert.equal(everything.code, 1);
  assert.match(everything.text, /ledger|RPC|fetch|connect/i);
  assert.doesNotMatch(everything.text, /no option|must be|Pass --/);
  assert.match(badPort.text, /--port must be/);
  const [help, proxyHelp, noDirectory, noWallet, unknown, noApproval, badApproval] = await Promise.all([
    run("--help"),
    run("proxy", "--help"),
    run("proxy"),
    run("vault", "status"),
    run("vault", "status", "--budget", "1"),
    // The flag takes no value, so the amount after it is still the amount.
    run("vault", "deposit", "--no-approve-module", "0"),
    run("vault", "deposit", "1", "--no-approve-module=maybe"),
  ]);
  assert.match(noApproval.text, /above 0 USDC/);
  assert.match(badApproval.text, /--no-approve-module must be/);
  for (const word of ["proxy", "vault deposit", "approve-module", "revoke-module", "bump-nonce", "--secrets"]) assert.ok(help.text.includes(word), word);
  assert.equal(proxyHelp.code, 0);
  assert.match(proxyHelp.text, /--require-e2ee +Use only sellers that take end-to-end encrypted requests/);
  assert.match(proxyHelp.text, /Always on with a profile/);
  assert.deepEqual([noDirectory.code, /--directory/.test(noDirectory.text)], [1, true], noDirectory.text);
  assert.deepEqual([noWallet.code, /no wallet yet/.test(noWallet.text)], [1, true], noWallet.text);
  assert.deepEqual([unknown.code, /no option --budget/.test(unknown.text)], [1, true], unknown.text);
});

test("--require-e2ee is never taken without effect", async () => {
  const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
  const run = (...args: string[]) =>
    new Promise<{ code: number; text: string }>((resolve) => {
      execFile(process.execPath, [entry, ...args], { env: { ...process.env, NO_COLOR: "1" } }, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
      );
    });
  const others = ["init", "sell", "vault", "v2-vault", "v1-proxy", "stream"];
  const misplaced = [...others.map((command) => [command, "--require-e2ee"]), ["vault", "--require-e2ee=false"]];
  // The dashes forgotten, or a value after a blank. Both would start in another mode than was asked for.
  const stray = [["proxy", "require-e2ee"], ["v2-proxy", "--require-e2ee", "false"]];
  const refusals = await Promise.all([...misplaced, ...stray].map((args) => run(...args)));
  refusals.forEach(({ code, text }, i) => {
    const args = [...misplaced, ...stray][i];
    const message = i < misplaced.length ? /has no option --require-e2ee\. Only proxy/ : /Unexpected argument\. "starcast proxy" takes only options/;
    assert.equal(code, 1, args.join(" "));
    assert.match(text, message, args.join(" "));
  });
});
