/** Recovery hints must target the account that just made the payment, including on failure. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_DEFAULTS } from "../shared/config.js";
import { shellQuote } from "../shared/safe_text.js";
import { V2_TESTNET, clientKeyPath } from "../v2_account.js";
import { buyerCommands, cmdV2Vault, marketDefaults, type Flags } from "../v2_cli.js";
import { cmdInit } from "../v2_init.js";
import { writePrivateFile } from "../v2_market_store.js";
import { InMemoryV2Ledger } from "../v2_settlement.js";
import { createWireDomain } from "../v2_wire.js";
import { DEPOSITS, fakeContracts } from "./fake_contracts.js";
import { tempRoot } from "./strict_market.js";

function buyer(t: TestContext) {
  const root = join(tempRoot(t), "host's buyer");
  mkdirSync(root, { mode: 0o700 });
  for (const name of ["STARCAST_STATE_DIR", "STARCAST_WALLET_SECRET", "STARCAST_V2_CHANNELS_CONTRACT_ID",
    "STARCAST_V2_DEPOSITS_CONTRACT_ID", "STARCAST_DIRECTORY_URL"]) {
    const previous = process.env[name];
    delete process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
  }
  process.env.STARCAST_STATE_DIR = root;
  const wallet = Keypair.random();
  writePrivateFile(clientKeyPath(), wallet.secret());
  const ledger = new InMemoryV2Ledger({
    domain: createWireDomain(TESTNET_DEFAULTS.networkPassphrase, V2_TESTNET.channelsContractId),
  });
  t.after(fakeContracts(ledger, V2_TESTNET.depositsContractId));
  return { ledger, wallet, root };
}

test("fresh Testnet status and proxy recovery commands keep the public contracts and selected port", async t => {
  buyer(t);
  const lines: string[] = [];
  assert.equal(await cmdV2Vault(new Map([["testnet", true]]), ["status"], (line = "") => lines.push(line)), 0);
  assert.match(lines.join("\n"), /starcast vault deposit <usdc> --testnet/);
  assert.match(lines.join("\n"), /starcast vault approve-module --testnet/);
  const commands = buyerCommands(marketDefaults(new Map()));
  assert.equal(commands.vault("close"), "starcast vault close --testnet");
  assert.equal(commands.vault("finalize", "ab".repeat(32)), "starcast vault finalize --testnet --channel " + "ab".repeat(32));
  assert.equal(commands.diagnose(9321), "starcast diagnose --port 9321");
});

test("gateway funding that deposited before approval failed stays on the same gateway", async t => {
  const { ledger, wallet, root } = buyer(t);
  t.mock.method(globalThis, "fetch", async (url: unknown) => String(url).includes("/accounts/")
    ? Response.json({ sequence: "1", balances: [{
        asset_code: TESTNET_DEFAULTS.assetCode, asset_issuer: TESTNET_DEFAULTS.assetIssuer, balance: "5.0000000",
      }] })
    : new Response(null, { status: 503 }));
  t.mock.method(ledger, "setModuleApproval", () => { throw new Error("offline approval"); });
  const lines: string[] = [];
  const code = await cmdInit(new Map([["deposit", "1"]]), [], (line = "") => lines.push(line), { gateway: true });
  assert.equal(code, 1);
  assert.equal(ledger.getBuyer(wallet.publicKey())?.availableStroops, 10_000_000n);
  const log = lines.join("\n");
  for (const action of ["approve-module", "status"]) {
    assert.ok(log.includes(`starcast gateway vault ${action} --state-dir ${shellQuote(root)}`));
  }
  assert.doesNotMatch(log, /starcast vault |--channels-contract|--deposits-contract|--wallet/);
  assert.ok(!log.includes(wallet.secret()));
  const commands = buyerCommands(marketDefaults(new Map()), true);
  assert.equal(commands.fund, `starcast gateway fund --state-dir ${shellQuote(root)} --deposit <usdc>`);
  assert.equal(commands.diagnose(9333), `starcast gateway diagnose --state-dir ${shellQuote(root)} --port 9333`);
  assert.equal(commands.vault("close"), `starcast gateway vault close --state-dir ${shellQuote(root)}`);
});

test("custom deployments keep the reviewed contracts and only close needs the directory", () => {
  const flags: Flags = new Map([
    ["channels-contract", DEPOSITS], ["deposits-contract", V2_TESTNET.depositsContractId],
    ["token-contract", TESTNET_DEFAULTS.tokenContractId], ["rpc-url", "http://127.0.0.1:9777"],
    ["directory", "http://127.0.0.1:9778"],
  ]);
  const commands = buyerCommands(flags, false, "node cli.js");
  const options = `--channels-contract ${DEPOSITS} --deposits-contract ${V2_TESTNET.depositsContractId}` +
    ` --token-contract ${TESTNET_DEFAULTS.tokenContractId} --rpc-url http://127.0.0.1:9777`;
  assert.equal(commands.vault("status"), `node cli.js vault status ${options}`);
  assert.equal(commands.vault("close"), `node cli.js vault close ${options} --directory http://127.0.0.1:9778`);
  const wallet = Keypair.random();
  flags.set("wallet", wallet.secret());
  flags.set("rpc-url", "https://example.invalid/private-path");
  const guarded = buyerCommands(flags);
  for (const command of [guarded.vault("approve-module"), guarded.proxy("--port 9321")]) {
    assert.ok(!command.includes(wallet.secret()));
    assert.doesNotMatch(command, /private-path|--wallet|--testnet/);
    assert.match(command, /STARCAST_WALLET_SECRET:\?/);
    assert.match(command, /STARCAST_RPC_URL:\?/);
  }
});
