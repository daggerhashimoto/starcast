/**
 * Follow one downloaded profile to the CLI, a real directory tunnel and back.
 * The production browser, CLI, directory and sellers share a disposable ledger.
 * Only the upstream models, contract RPC, faucet and public event index are fixtures.
 */
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { withMarket } from "./market_fixture.mjs";
import { config } from "../packages/starcast-web/.test-build/starcast-web/test/testnet.js";
import { button, context, net, origin, send, startDemo } from "../packages/starcast-web/.test-build/starcast-web/test/browser/harness.js";

// node --test isolates this file in a child process. No inherited buyer, endpoints
// or provider settings may influence the CLI when its modules are first imported.
for (const key of Object.keys(process.env)) {
  if (/^(STARCAST_|BITS_)/.test(key)) delete process.env[key];
}
const { Keypair } = createRequire(new URL("../cli/package.json", import.meta.url))("@stellar/stellar-sdk");
const { TESTNET_DEFAULTS } = await import("../cli/dist/shared/config.js");
const { clientKeyPath } = await import("../cli/dist/.test/v2_account.js");
const { cmdV2Vault, openV2Proxy } = await import("../cli/dist/.test/v2_cli.js");
const { fakeContracts } = await import("../cli/dist/.test/v2_tests/fake_contracts.js");
const { marketCommand } = await import("../cli/dist/.test/v2_market_cli.js");
const { writePrivateFile } = await import("../cli/dist/.test/v2_market_store.js");
const { paidSample } = await import("../cli/dist/.test/v2_sample.js");
const flags = values => new Map(Object.entries(values));
const quiet = () => {};

// Forward only to this process's loopback listener. The browser still uses the
// real origin policy and must verify every catalog signature and encrypted reply.
async function routeDirectory(url) {
  const seen = [];
  await context.route(u => u.origin === config.directoryUrl && u.pathname !== "/v1/testnet/faucet", async route => {
    const request = route.request();
    const { pathname, search } = new URL(request.url());
    assert.match(pathname, /^\/v1\//);
    const headers = new Headers({ origin });
    for (const [name, value] of Object.entries(await request.allHeaders())) {
      if (/^(accept$|content-type$|x-starcast-)/i.test(name)) headers.set(name, value);
    }
    const response = await fetch(url + pathname + search, {
      method: request.method(), headers, body: request.postDataBuffer(), redirect: "error",
    });
    seen.push(pathname);
    assert.equal(response.headers.get("access-control-allow-origin"), origin);
    const outgoing = new Headers(response.headers);
    for (const h of ["content-length", "transfer-encoding", "connection", "keep-alive"]) outgoing.delete(h);
    await route.fulfill({ status: response.status, headers: Object.fromEntries(outgoing), body: Buffer.from(await response.arrayBuffer()) });
  });
  return seen;
}

async function checkGuide(page, report, selection, client) {
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.client, client);
  assert.equal(report.tool_key_checked, true);
  assert.equal(report.ready_for_planned_workload, true);
  assert.equal(report.no_spend, true);
  assert.equal(report.last_verified, null);
  assert.deepEqual(report.offers.map(row => row.seller), [selection.sellers[0].seller_id]);
  await page.getByLabel("Local port").fill(String(report.proxy.port));
  const guide = page.getByRole("group", { name: "Developer guides" });
  await button(guide, "Diagnose").click();
  await page.getByLabel("Also check agent.key on this computer").check();
  const file = JSON.stringify(report, null, 2);
  await page.getByLabel("Read diagnostic file").setInputFiles({
    name: "starcast-diagnose.json", mimeType: "application/json", buffer: Buffer.from(file),
  });
  const result = page.locator(".diagnosis-result");
  await result.getByText(/match your latest download/).waitFor();
  await result.getByText(/The estimated request fits these limits/).waitFor();
  await result.getByText(/2 offers checked · 1 eligible/).waitFor();
  assert.equal(await page.locator(".tested-profiles button").count(), 0);
  await button(page, "Clear report").click();
  assert.equal(await result.count(), 0);
  await button(guide, "Local setup").click();
}

async function runClient(page, { ledger, config: rules, url, control, funding }, file, selection, root, client = "curl") {
  process.env.STARCAST_STATE_DIR = root;
  assert.equal(clientKeyPath(), join(root, "client.key"));
  const signer = Keypair.random();
  const address = signer.publicKey();
  writePrivateFile(clientKeyPath(), signer.secret());
  ledger.deposit(address, Buffer.from(signer.rawPublicKey()).toString("hex"), funding);
  // The browser fixture exposes balances. The CLI additionally reads lifetime
  // totals. This account has exactly one deposit and never withdraws.
  const restore = fakeContracts({
    config: rules, get sequence() { return ledger.sequence; },
    getChannel(id) {
      // The service adapter represents an unset deadline as null. The contract
      // stores u32 and returns zero for an active channel.
      const channel = ledger.getChannel(id);
      return channel && { ...channel, closeRequestedLedger: channel.closeRequestedLedger ?? 0 };
    },
    isModuleApproved: id => ledger.isModuleApproved(id),
    getBuyer(id) {
      assert.equal(id, address);
      const buyer = ledger.getBuyer(id);
      return { ...buyer, totalDepositedStroops: funding, totalWithdrawnStroops: 0n,
        totalSettledStroops: funding - buyer.availableStroops - buyer.lockedStroops };
    },
  }, config.depositsContract);
  const network = { "channels-contract": config.channelsContract, "deposits-contract": config.depositsContract,
    directory: url, "rpc-url": "https://rpc.invalid" };
  const profile = { profile: file, client };
  const turns = selection.required.tools ? 2 : 1;
  const key = join(root, "test-tool.key");
  let proxy;
  try {
    proxy = await openV2Proxy(flags({ ...network, profile: file, "allow-local-sellers": true }),
      { host: "127.0.0.1", port: 0 }, quiet);
    await marketCommand("tools", flags({ ...profile, out: key }), ["issue"]);
    const args = flags({ client: profile.client, port: String(proxy.port) });
    const report = await marketCommand("diagnose", flags({ ...profile, "key-file": key, port: String(proxy.port) }), []);
    await checkGuide(page, report, selection, client);
    assert.deepEqual(control.dispatches, [], "Key setup and diagnosis must not dispatch");
    assert.equal(ledger.getBuyer(address).lockedStroops, 0n);
    const preview = await paidSample(args, false, key);
    assert.equal(preview.sent, false);
    assert.equal(preview.selection_id, selection.selection_id);
    assert.deepEqual(control.dispatches, [], "Review must not dispatch");
    const sample = await paidSample(args, true, key);
    assert.equal(sample.turns.length, turns);
    await assert.rejects(paidSample(args, true, key), /review/);
    assert.deepEqual(control.dispatches, Array(turns).fill(selection.sellers[0].seller_id));
    const evidence = { proof: true, "selection-id": selection.selection_id, client };
    const unrelated = await marketCommand("activity", flags({ ...evidence, client: client === "curl" ? "cursor" : "curl" }), ["export"]);
    assert.equal(unrelated.receipts.length, 0);
    const proof = await marketCommand("activity", flags(evidence), ["export"]);
    assert.equal(proof.receipts.length, turns);
    const ordered = sample.turns.map(turn => proof.receipts.find(p => p.receipt.request_id === turn.request_id));
    assert.ok(ordered.every(Boolean));
    const { receipt } = ordered.at(-1);
    assert.ok(ordered.every(p => p.receipt.channel_id === receipt.channel_id && p.client === client));
    assert.equal(ledger.getChannel(receipt.channel_id).buyer, address);
    await proxy.shutdown();
    proxy = null;
    assert.equal(await cmdV2Vault(flags({ ...network, channel: receipt.channel_id }), ["close"], quiet), 0);
    assert.equal(ledger.getChannel(receipt.channel_id).status, "closed");
    assert.equal(ledger.getBuyer(address).lockedStroops, 0n);
    assert.equal(funding - ledger.getBuyer(address).availableStroops, BigInt(receipt.cumulative_amount_stroops));
    return { ...proof, receipts: ordered };
  } finally {
    try { await proxy?.shutdown(); }
    finally { restore(); delete process.env.STARCAST_STATE_DIR; }
  }
}

/** A disposable account has its trustline already. The fixture will never accept a transaction. */
async function checkPublication(page, { model, url, offers }, directory, backend) {
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  const lookups = [];
  const horizon = createServer((request, response) => {
    lookups.push(request.method + " " + request.url);
    if (request.method !== "GET" || !/^\/accounts\/G[A-Z2-7]{55}$/.test(request.url)) return response.writeHead(403).end();
    const { assetCode, assetIssuer } = TESTNET_DEFAULTS;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ account_id: request.url.slice(10), sequence: "1", balances: [
      { asset_type: "native", balance: "25" },
      { asset_code: assetCode, asset_issuer: assetIssuer, is_authorized: true, balance: "0" },
    ] }));
  });
  horizon.listen(0, "127.0.0.1");
  await once(horizon, "listening");
  const endpoint = "http://127.0.0.1:" + horizon.address().port;
  const env = { HOME: directory, STARCAST_STATE_DIR: directory, NO_COLOR: "1",
    STARCAST_RPC_URL: endpoint, STARCAST_HORIZON_URL: endpoint, STARCAST_FRIENDBOT_URL: endpoint };
  const command = async label => {
    const row = page.locator(".command").filter({ has: button(page, "Copy " + label) });
    const [node, file, action, ...args] = (await row.locator("code").textContent()).split(" ");
    assert.deepEqual([node, file, action], ["node", "cli/dist/index.js", "sell"]);
    assert.deepEqual(args.slice(0, 2), ["--chain", "stellar-testnet"]);
    assert.doesNotMatch(args.slice(2).join(" "), /--(directory|rpc-url|base-url|secret|config-out|chain)\b/);
    return [fileURLToPath(new URL("../cli/dist/index.js", import.meta.url)), action, ...args,
      "--base-url", backend, "--directory", url, "--rpc-url", endpoint];
  };
  try {
    const prepare = await command("prepare seller account");
    assert.ok(prepare.includes("--write-only"));
    const { stderr } = await promisify(execFile)(process.execPath, prepare, { cwd: directory, env });
    const address = /Seller:\s+(G[A-Z2-7]{55})\b/.exec(stderr)?.[1];
    assert.ok(address, "Account preparation must print the public seller address");
    assert.deepEqual(lookups, ["GET /accounts/" + address]);
    await page.getByLabel("Payout address", { exact: true }).fill(address);
    await page.getByLabel(/I checked the payout address/).check();
    await button(page, "Show publish command").click();
    const publish = await command("seller publication");
    assert.deepEqual(publish.slice(-10, -6), ["--seller-address", address, "--publish", "--confirm-rights"]);
    const child = spawn(process.execPath, publish, { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
    const done = once(child, "exit");
    child.stdout.resume();
    const lines = createInterface({ input: child.stderr });
    const stop = () => { child.kill("SIGTERM"); };
    const guard = setTimeout(stop, 30_000);
    try {
      let pending = false;
      for await (const line of lines) {
        assert.doesNotMatch(line, /Listed!/);
        if (line.includes(model + " is pending in the directory")) { pending = true; break; }
      }
      assert.ok(pending, "A new operator must reach pending before any probe");
      assert.deepEqual(lookups, Array(2).fill("GET /accounts/" + address));
      assert.equal((await offers()).length, 2, "Unprobed models must stay out of buyer results");
      const check = page.getByRole("region", { name: "Check your node" });
      await page.getByRole("button", { name: /Check listing/ }).click();
      await check.getByLabel("Stellar address or seller public key").fill(address);
      await button(check, "Check").click();
      await check.locator(".node-model").getByText("Pending", { exact: true }).waitFor();
    } finally {
      clearTimeout(guard);
      lines.close();
      if (child.exitCode === null && !child.killed) stop();
      await done;
    }
  } finally {
    horizon.closeAllConnections();
    await new Promise(resolve => horizon.close(resolve));
  }
}

async function checkSellerFiles(page, market, root) {
  const { model, pair } = market;
  // Exercise the guide's redirect through the packaged CLI entry point, without
  // evaluating shell text. The only substitute is the disposable vLLM port.
  const server = pair[0];
  assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  const directory = await mkdtemp(join(root, "operator-"));
  await page.goto(origin + "/#sell");
  await page.getByLabel("Model server", { exact: true }).selectOption("vllm");
  await page.getByLabel("Exact model ID").fill(model);
  await page.getByLabel("Test tool calls and a follow-up reply").check();
  await button(page, "Continue to pricing").click();
  await button(page, "Review offer").click();
  await page.getByText("Preview settings without running the model").click();
  const report = async (name, kind) => {
    const block = page.locator(".command").filter({ has: button(page, "Copy " + name) });
    const text = await block.locator("code").textContent();
    const [command, path] = text.split(" > ");
    assert.equal(path, "seller-" + kind + ".json");
    const [node, script, subcommand, ...args] = command.split(" ");
    assert.deepEqual([node, script, subcommand], ["node", "cli/dist/index.js", "sell"]);
    assert.doesNotMatch(command, /--publish|--write-only|--config-out|--base-url|--secret|--api-key|--directory|--rpc/);
    assert.ok(args.includes("--json"));
    assert.ok(args.includes(kind === "plan" ? "--dry-run" : "--test-local"));
    const { stdout } = await promisify(execFile)(process.execPath, [
      fileURLToPath(new URL("../cli/dist/index.js", import.meta.url)), subcommand, ...args, "--base-url", server.url,
    ], { cwd: directory, env: { STARCAST_STATE_DIR: directory, HOME: directory, NO_COLOR: "1" } });
    assert.ok(stdout.trim(), "The JSON redirect must receive a report on stdout");
    assert.doesNotMatch(stdout, /127\.0\.0\.1|api_key|secret|data_dir/);
    const result = JSON.parse(stdout);
    await page.getByLabel("Open plan or test", { exact: true }).setInputFiles({
      name: path, mimeType: "application/json", buffer: Buffer.from(stdout),
    });
    return result;
  };
  const before = server.calls.length;
  const plan = await report("seller dry run", "plan");
  assert.equal(plan.offer.service_id, model);
  assert.equal(server.calls.length, before);
  await page.getByText(/Run the local tests next/).waitFor();
  await page.getByLabel(/I run this model/).check();
  const test = await report("local compatibility test", "test");
  await page.getByText(/Local checks passed/).waitFor();
  assert.equal(test.tests[0].tools, "passed");
  assert.equal(server.calls.length, before + 6);
  assert.deepEqual(await readdir(directory), [], "No account or publishing state in a local check");
  await button(page, "Review listing").click();
  await checkPublication(page, market, directory, server.url);
}

test("Prism → scoped CLI → signed bill, consented event match, independent Chat and local seller reports", async t => {
  const root = await mkdtemp(join(tmpdir(), "starcast-prism-buyer-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await withMarket(async market => {
    const { url, model, ledger, pair, control } = market;
    const seen = await routeDirectory(url);
    const page = await context.newPage();
    try {
      await page.goto(origin + "/buy");
      await button(page, "Set up an API client").click();
      await page.waitForURL(/#developers\//);
      const [download] = await Promise.all([page.waitForEvent("download"), button(page, "Download profile").click()]);
      assert.equal(download.suggestedFilename(), "starcast-selection.json");
      const file = join(root, download.suggestedFilename());
      await download.saveAs(file);
      const selection = JSON.parse(await readFile(file, "utf8"));
      assert.equal(selection.service_id, model);
      assert.equal(selection.sellers.length, 1);
      const chosen = selection.sellers[0].seller_id;
      const seller = pair.find(s => s.id === chosen);
      assert.ok(seller);
      assert.equal(await page.getByLabel("Seller", { exact: true }).inputValue(), chosen);
      assert.ok(seen.includes("/v1/offerings"));
      assert.deepEqual(net.writes, []);
      assert.deepEqual(control.dispatches, []);
      const proof = await runClient(page, market, file, selection, root);
      const { receipt } = proof.receipts[0];
      assert.equal(receipt.seller_ed25519_pk, chosen);
      assert.equal(receipt.service_id, model);
      assert.equal(seller.calls.filter(p => p === "Reply with the word ready.").length, 1);
      const lookups = [];
      page.on("request", req => { if (req.url().includes(receipt.channel_id)) lookups.push(req.url()); });
      await page.reload();
      const load = () => page.getByLabel("Import test receipts").setInputFiles({
        name: "checked.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify(proof)),
      });
      await load();
      await page.getByText(/1 receipt checked · 1 added/).waitFor();
      await load();
      await page.getByText(/1 receipt checked · 0 added/).waitFor();
      await page.getByText("Recent profile tests (1)").click();
      await page.locator(".tested-profiles").getByRole("button").click();
      const bill = page.getByRole("dialog", { name: "Request details" });
      await bill.getByTitle(receipt.request_id, { exact: true }).waitFor();
      assert.deepEqual(lookups, []);
      await button(bill, "Check channel on Testnet").click();
      await bill.getByText(/payment matches this final receipt/).waitFor();
      assert.equal(lookups.length, 1);
      assert.deepEqual(net.writes, []);

      // A new web buyer can transact on the same listing. Its signer and
      // channels remain independent from the CLI, even on the same computer.
      await page.goto(origin + "/#market");
      await page.getByRole("button", { name: /^Chat with / }).first().click();
      await startDemo(page);
      const reply = await send(page, "Prism browser test");
      await reply.getByText("ORBIT", { exact: true }).waitFor();
      assert.equal(net.relay.requests.length, 0);
      assert.equal(pair.flatMap(s => s.calls).filter(p => p === "Prism browser test").length, 1);
      assert.equal(seen.filter(path => path.endsWith("/infer")).length, 1);
      const channel = [...ledger.events.keys()].map(id => ledger.getChannel(id)).filter(c => c.status === "active");
      assert.equal(channel.length, 1);
      assert.notEqual(channel[0].buyer, ledger.getChannel(receipt.channel_id).buyer);
      await page.goto(origin + "/#activity/channels");
      await button(page, "Inspect channel " + channel[0].channelIdHex).click();
      const drawer = page.getByRole("dialog", { name: "Channel", exact: true });
      await button(drawer, "Pay and close").click();
      await button(drawer, "Confirm payment").click();
      await drawer.getByText("Seller collected payment", { exact: true }).waitFor();
      assert.equal(ledger.getBuyer(channel[0].buyer).lockedStroops, 0n);
      assert.equal(ledger.getChannel(channel[0].channelIdHex).status, "closed");
      await checkSellerFiles(page, market, root);
    } finally {
      await page.close();
    }
  }, { ledger: net.ledger, corsOrigins: [origin] });
});

test("two priced tool turns require both adjacent bills in the browser after scoped CLI export", async t => {
  const root = await mkdtemp(join(tmpdir(), "starcast-prism-tools-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  await withMarket(async market => {
    await routeDirectory(market.url);
    const page = await context.newPage();
    try {
      await page.goto(origin + "/buy");
      await button(page, "Set up an API client").click();
      await button(page, "Cursor").click();
      await page.getByText("Allow backup sellers").click();
      const primary = await page.getByLabel("Seller", { exact: true }).inputValue();
      await page.locator(".extra-seller input").check();
      const desktop = page.viewportSize();
      await page.setViewportSize({ width: 320, height: 820 });
      const settings = page.locator(".cursor-config");
      await settings.getByText(primary, { exact: true }).waitFor();
      await button(settings, "Copy Primary seller ID").waitFor();
      assert.ok(await settings.evaluate(el => el.scrollWidth <= el.clientWidth));
      await page.setViewportSize(desktop);
      const [download] = await Promise.all([page.waitForEvent("download"), button(page, "Download profile").click()]);
      const file = join(root, "starcast-selection.json");
      await download.saveAs(file);
      const selection = JSON.parse(await readFile(file, "utf8"));
      assert.equal(selection.required.tools, true);
      assert.equal(selection.protocol, "openai-chat");
      assert.equal(selection.sellers.length, 2);
      assert.equal(selection.sellers[0].seller_id, primary);
      assert.deepEqual(new Set(selection.sellers.map(s => s.seller_id)), new Set(market.pair.map(s => s.id)));
      await page.getByText("Run a paid test and export receipts").click();
      const command = page.locator(".command").filter({ has: button(page, "Copy export evidence") });
      assert.equal(await command.locator("code").textContent(),
        "umask 077 && starcast activity export --proof --selection-id " + selection.selection_id + " --client cursor > starcast-receipts.json");
      const proof = await runClient(page, market, file, selection, root, "cursor");
      const [first, last] = proof.receipts;
      assert.equal(first.receipt.finish_reason, "tool_calls");
      assert.equal(last.receipt.finish_reason, "stop");
      assert.equal(BigInt(first.receipt.seq) + 1n, BigInt(last.receipt.seq));
      assert.deepEqual(net.writes, []);
      await page.reload();
      const load = receipts => page.getByLabel("Import test receipts").setInputFiles({
        name: "starcast-receipts.json", mimeType: "application/json", buffer: Buffer.from(JSON.stringify({ ...proof, receipts })),
      });
      await load([last]);
      await page.getByText(/Incomplete test/).waitFor();
      assert.equal(await page.locator(".tested-profiles").count(), 0);
      await load([last, first]);
      await page.getByText(/2 receipts checked · 1 added/).waitFor();
      await page.getByText("Verified test receipts").waitFor();
      await page.reload();
      await page.getByText("Recent profile tests (1)").click();
      await page.locator(".tested-profiles").getByRole("button", { name: /^Cursor/ }).click();
      const bill = page.getByRole("dialog", { name: "Request details" });
      await bill.getByTitle(last.receipt.request_id, { exact: true }).waitFor();
      assert.deepEqual(net.writes, []);
    } finally { await page.close(); }
  }, { ledger: net.ledger, corsOrigins: [origin] });
});
