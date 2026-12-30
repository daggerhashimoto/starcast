/** No real chain, accounts or provider. Run actual commands against local signed sellers and
 * intercept only the Testnet contract interface with the same in-memory ledger as the seller. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { V2_TESTNET, clientKeyPath } from "../v2_account.js";
import { type Flags, cmdV2Vault, openV2Proxy } from "../v2_cli.js";
import { comparable, compare } from "../v2_compare.js";
import { diagnose } from "../v2_diagnose.js";
import { type ClientName, clientRequirements } from "../v2_market.js";
import { marketCommand } from "../v2_market_cli.js";
import { MarketStore, readPrivateFile, writePrivateFile } from "../v2_market_store.js";
import { verifyReceipt } from "../v2_protocol.js";
import { DirectoryDiscoveryAdapter } from "../v2_router.js";
import { paidSample } from "../v2_sample.js";
import { SorobanV2SettlementAdapter } from "../v2_settlement.js";
import { DEPOSITS, fakeContracts } from "./fake_contracts.js";
import { Market, MockSeller, PRICING, type SellerOptions, say } from "./market.js";
import { syntheticSelection } from "./strict_market.js";

const flags = (values: Record<string, string | boolean>): Flags => new Map(Object.entries(values));
const run = (...args: string[]) => promisify(execFile)(process.execPath, [
  fileURLToPath(new URL("../index.js", import.meta.url)), ...args,
], { timeout: 30_000 });
const quiet = () => {};

async function developer(t: TestContext, client: ClientName, funded = true, alternative = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-developer-"));
  const previous = Object.entries(process.env).filter(([k]) => k.startsWith("STARCAST_"));
  for (const [k] of previous) delete process.env[k];
  process.env.STARCAST_STATE_DIR = root;
  const primary: SellerOptions = {
    e2ee: true,
    offering: { supports_tools: true, aliases: ["starcast/local/qwen3-32b"],
      protocols: ["openai-chat", "openai-responses", "anthropic-messages"] },
    script: (request) => request.tool_choice && typeof request.tool_choice === "object"
      ? { deltas: [{ type: "delta", tool_call: { index: 0, name: "starcast_check", id: "check_1", arguments: "{}" } }],
          finish: "tool_calls" } : { deltas: say("ready") },
  };
  const other = { ...primary, offering: { ...primary.offering, pricing_nusd: { ...PRICING, input: 10, output: 20 } } };
  const market = await Market.open(0n, alternative ? [primary, other] : [primary]);
  const restore = fakeContracts(market.ledger);
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    try { await stop?.(); }
    finally {
      restore();
      await market.close();
      delete process.env.STARCAST_STATE_DIR;
      for (const [key, value] of previous) if (value) process.env[key] = value;
      fs.rmSync(root, { force: true, recursive: true });
    }
  });
  const wallet = Keypair.random();
  writePrivateFile(clientKeyPath(), wallet.secret());
  const network = { "channels-contract": market.ledger.domain.channelsContractId, "deposits-contract": DEPOSITS };
  if (funded) assert.equal(await cmdV2Vault(flags(network), ["deposit", "1"], quiet), 0);
  const candidates = await new DirectoryDiscoveryAdapter(market.directory.url, { allowLocalEndpoints: true }).query({});
  if (alternative) candidates.sort((a, b) => b.offering.pricing_nusd.input - a.offering.pricing_nusd.input);
  const { protocol, tools } = clientRequirements(client);
  const selection = syntheticSelection(candidates, {
    protocol, required: { tools, reasoning: false, verified_tee: false, encrypted: true },
  });
  const file = path.join(root, "selection.json");
  fs.writeFileSync(file, JSON.stringify(selection));
  const options = { ...network, profile: file, directory: market.directory.url, "allow-local-sellers": true };
  const proxy = await openV2Proxy(flags(options), { host: "127.0.0.1", port: 0 }, quiet);
  stop = proxy.shutdown;
  const key = path.join(root, "tool.key");
  const config = path.join(root, "client.json");
  return {
    selection, options, root, wallet, file, proxy, key, config, market, seller: market.sellers[0],
    restart: async (profile: string) => {
      const prior = stop;
      stop = undefined;
      await prior?.();
      const next = await openV2Proxy(flags({ ...options, profile }), { host: "127.0.0.1", port: 0 }, quiet);
      stop = next.shutdown;
    },
    issue: () => marketCommand("tools", flags({ profile: file, client, out: key }), ["issue"]),
    setup: (extra = {}) => marketCommand("setup", flags({ client, "key-file": key, out: config, ...extra }), []),
  };
}

test("experimental comparison requires separate reviews, two live profiles and three checked trials per model", async (t) => {
  const { root, file, seller, market, issue, key, selection, restart } = await developer(t, "curl");
  await issue();
  // One synthetic operator lists two local models. Only the explicitly active one executes.
  class OtherListing extends MockSeller {
    override get id() { return seller.id; }
    override manifest() { return seller.manifest({ offerings: [this.offering] }); }
  }
  const first = seller.offering;
  const second = {
    ...first, aliases: ["starcast/local/other"], service_id: "other",
    pricing_nusd: { ...PRICING, input: 100, output: 500 },
  };
  const other = new OtherListing(market.ledger, { offering: second });
  market.directory.sellers.push(other);
  const discovery = new DirectoryDiscoveryAdapter(market.directory.url, { allowLocalEndpoints: true });
  const alternative = syntheticSelection(await discovery.query({ model: "other" }));
  const pathB = path.join(root, "alternative.json");
  fs.writeFileSync(pathB, JSON.stringify(alternative));
  const pin = alternative.sellers[0];
  for (const change of [
    { ...pin, seller_id: "ab".repeat(32) }, { ...pin, processors: ["seller", "hosted", "other"] },
    { ...pin, processors: ["seller", "unknown"] },
  ]) assert.throws(() => comparable(selection, { ...alternative, sellers: [change] }), /pinned seller/);
  assert.throws(() => comparable(selection, selection));
  assert.throws(() => comparable(selection, { ...alternative, required: { ...alternative.required, tools: true } }));
  const db = new MarketStore();
  try {
    const run = (keyFile: string, options = {}) => compare(db, flags({
      profile: file, alternative: pathB, client: "curl", "key-file": keyFile, ...options,
    }));
    await assert.rejects(run(key, { approve: true }), /Review the three/);
    const firstDryRun = await run(key);
    assert.ok("repetitions" in firstDryRun && firstDryRun.repetitions === 3 && !firstDryRun.sent);
    assert.equal(seller.requests.length, 0);
    const baseline = await run(key, { approve: true });
    assert.ok("complete" in baseline && !baseline.complete);
    assert.equal(seller.requests.length, 3);
    assert.ok(seller.requests.every((r) => r.service_id === first.service_id));
    const secondKey = path.join(root, "alternative.key");
    seller.offering = second;
    other.offering = first;
    await restart(pathB);
    await marketCommand("tools", flags({ profile: pathB, client: "curl", out: secondKey }), ["issue"]);
    await assert.rejects(run(key), /current inference key/);
    await assert.rejects(run(secondKey, { approve: true }), /Review the three/);
    await run(secondKey);
    const result = await run(secondKey, { approve: true });
    assert.ok("complete" in result && result.complete);
    assert.equal(result.changed_active_model, false);
    assert.equal(result.outcome, "lower_on_this_task");
    assert.equal(result.baseline.measured_nusd, "21000");
    assert.equal(result.alternative.measured_nusd, "10500");
    assert.equal(seller.requests.length, 6);
    assert.ok(seller.requests.slice(3).every((r) => r.service_id === second.service_id));
    assert.deepEqual(await run(secondKey, { report: true }), result);
    assert.equal(seller.requests.length, 6);
    await marketCommand("activity", flags({ "before-ms": String(Date.now() + 1), consent: true }), ["forget"]);
    const forgotten = await run(secondKey, { report: true });
    assert.ok("complete" in forgotten && !forgotten.complete);
    assert.equal(seller.requests.length, 6);
  } finally { db.close(); }
});

test("coding diagnostics, approval and launch pin the selected primary even when another seller is cheaper", async t => {
  const client = "codex";
  const { market, seller, file, key, issue, setup, selection, root } = await developer(t, client, true, true);
  assert.equal(selection.sellers.length, 2);
  assert.equal(selection.sellers[0].seller_id, seller.id);
  const access = () => marketCommand("tools", flags({ profile: file, client }), ["preview"]) as
    Promise<{ eligible: number; exclusions: Record<string, number> }>;
  const available = await access();
  assert.equal(available.eligible, 1);
  assert.equal(available.exclusions.seller_pin, 1);
  const issued = await issue() as { tool: { sellers: string[] } };
  assert.deepEqual(issued.tool.sellers, [seller.id]);
  // The offline suite never needs an installed editor. Real binaries have a separate opt-in exercise.
  const pathBefore = process.env.PATH;
  try {
    process.env.PATH = root;
    const config = await setup();
    assert.equal((config as { pinned_seller?: string }).pinned_seller, seller.id);
  } finally {
    if (pathBefore === undefined) delete process.env.PATH;
    else process.env.PATH = pathBefore;
  }
  const args = flags({ client });
  const report = () => diagnose(flags({ profile: file, client, "key-file": key }));
  assert.deepEqual((await report()).offers.map(row => row.seller), [seller.id]);
  const fromKey = await diagnose(flags({ "key-file": key }));
  assert.equal(fromKey.client, client);
  assert.deepEqual(fromKey.offers.map(row => row.seller), [seller.id]);
  const preview = await paidSample(args, false, key);
  assert.ok("seller_id" in preview && preview.seller_id === seller.id);
  assert.equal(seller.requests.length, 0);
  await paidSample(args, true, key);
  assert.equal(seller.requests.length, 2);
  seller.offering = { ...seller.offering, supports_tools: false };
  assert.ok((await report()).issues.some(issue => issue.code === "no_coverage"));
  assert.equal((await diagnose(flags({ "key-file": key }))).ready_for_planned_workload, false);
  assert.equal((await access()).eligible, 0);
  const unavailableKey = path.join(root, "other.key");
  await assert.rejects(marketCommand("tools", flags({ profile: file, client, out: unavailableKey }), ["issue"]), /No approved route/);
  assert.equal(fs.existsSync(unavailableKey), false);
  await assert.rejects(paidSample(args, false, key), /No approved seller/);
  assert.equal(market.sellers[1].requests.length, 0);
  assert.equal(market.sellers[1].reserves.size, 0);
});

test("diagnosis never combines an affordable seller with another seller's funded channel", async t => {
  const client = "curl";
  const { market, seller, file, key, issue, selection, root, proxy, wallet } = await developer(t, client, true, true);
  await issue();
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST", headers: {
      authorization: "Bearer " + readPrivateFile(key), "x-starcast-seller": seller.id, "content-type": "application/json",
    },
    body: JSON.stringify({ model: selection.service_id, messages: [{ role: "user", content: "ready" }], max_tokens: 32 }),
  });
  assert.equal(response.status, 200);
  await response.arrayBuffer();
  const address = wallet.publicKey();
  const account = market.ledger.getBuyer(address)!;
  assert.ok(account.lockedStroops > 0n && account.availableStroops > 0n);
  market.ledger.withdraw(address, account.availableStroops);
  const limited = path.join(root, "limited.key");
  await marketCommand("tools", flags({ profile: file, client, out: limited, "daily-stroops": "3000" }), ["issue"]);
  const report = await diagnose(flags({ "key-file": limited }));
  assert.equal(report.offers.length, 2);
  const funded = report.offers.find(x => x.seller === seller.id)!;
  const cheap = report.offers.find(x => x.seller !== seller.id)!;
  assert.ok(funded.reserve?.sufficient && BigInt(funded.workload_maximum_stroops!) > 3000n);
  assert.ok(cheap.reserve?.sufficient === false && BigInt(cheap.workload_maximum_stroops!) <= 3000n);
  assert.equal(report.ready_for_planned_workload, false);
  assert.ok(report.issues.some(i => i.code === "no_funds"));
  assert.equal((await diagnose(flags({ "key-file": key }))).ready_for_planned_workload, true);
  assert.equal(seller.requests.length, 1);
  assert.equal(market.sellers[1].requests.length, 0);
});

test("diagnose uses the actual scoped listener, truthful coverage and funding with no test charge", async (t) => {
  const { file, market, seller, wallet, proxy, options } = await developer(t, "curl", false);
  const report = await diagnose(flags({ profile: file, client: "codex" }));
  assert.equal(report.ok, false);
  assert.equal(report.proxy.port, proxy.port);
  assert.equal(report.proxy.authentication, "tool");
  assert.equal(report.proxy.encryption, "required");
  assert.equal(report.proxy.base_url, proxy.baseUrl + "/v1");
  assert.ok(report.issues.some((i) => i.code === "no_funds"));
  assert.ok(report.issues.some((i) => i.code === "client_mismatch"));
  assert.ok(!JSON.stringify(report).includes(wallet.secret()));
  assert.ok(!JSON.stringify(report).includes(wallet.publicKey()));
  assert.equal(report.last_verified, null);
  const busy = await diagnose(flags({ ...options, port: String(new URL(market.directory.url).port) }));
  assert.ok(busy.issues.some((i) => i.code === "port_busy"));
  market.directory.isDown = true;
  const offline = await diagnose(flags({ profile: file, client: "curl" }));
  assert.equal(offline.ok, false);
  assert.ok(offline.issues.some((i) => i.code === "directory_unavailable"));
  assert.equal(seller.requests.length, 0);
  assert.equal(seller.reserves.size, 0);
});

test("the Testnet vault shortcut pins the public deployment and needs no profile or local history", async (t) => {
  const { file } = await developer(t, "curl");
  fs.unlinkSync(file);
  t.mock.method(SorobanV2SettlementAdapter.prototype, "getBuyerAccount", async function (this: SorobanV2SettlementAdapter) {
    assert.equal(this.domain.channelsContractId, V2_TESTNET.channelsContractId);
    return null;
  });
  t.mock.method(SorobanV2SettlementAdapter.prototype, "isModuleApproved", async () => false);
  assert.equal(await cmdV2Vault(flags({ testnet: true }), ["status"], quiet), 0);
  const overridden = flags({ testnet: true, "channels-contract": DEPOSITS });
  await assert.rejects(cmdV2Vault(overridden, ["withdraw"], quiet), /overrides/);
  await assert.rejects(cmdV2Vault(flags({ testnet: true, "token-contract": DEPOSITS }), ["deposit", "1"], quiet), /overrides/);
  await assert.rejects(run("vault", "status", "--testnet", "--wallet="), /Missing value/);
});

test("reversible client setup, actual curl discovery, one approved test, signed handoff and support export", async (t) => {
  const { file, seller, proxy, key, config, issue, setup } = await developer(t, "curl");
  const client = "curl";
  const args = flags({ client });
  const report = await diagnose(flags({ profile: file, client }));
  assert.equal(report.ok, true, JSON.stringify(report.issues));
  assert.equal(report.ready_for_planned_workload, false);
  assert.equal(report.last_verified, null);
  const issued = await issue();
  const secret = readPrivateFile(key);
  assert.ok(!JSON.stringify(issued).includes(secret));
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  const previous = JSON.stringify({ existing: "local-value-for-restore" });
  fs.writeFileSync(config, previous, { mode: 0o640 });
  await assert.rejects(setup(), /exists/);
  await assert.rejects(setup({ out: clientKeyPath(), replace: true }), /outside wallet/);
  const result = await setup({ replace: true });
  assert.ok("base_url" in Object(result));
  const data = fs.readFileSync(config, "utf8");
  assert.ok(!data.includes(secret));
  assert.ok(!fs.readFileSync(path.join(path.dirname(config), "market-v1", "authority.sqlite")).includes(previous));
  assert.equal(JSON.parse(data).base_url, proxy.baseUrl + "/v1");
  assert.equal(JSON.parse(data).compatibility, "protocol_only");
  const discovery = await run("run", "--config", config);
  assert.equal(JSON.parse(discovery.stdout).data[0].id, "qwen3-32b");
  assert.ok(!(discovery.stdout + discovery.stderr).includes(secret));
  await assert.rejects(paidSample(args, true, key), /review/);
  const preview = await paidSample(args, false, key);
  assert.equal(preview.sent, false);
  assert.equal(seller.requests.length, 0);
  const sample = await paidSample(args, true, key);
  assert.ok("turns" in sample && sample.turns);
  assert.equal(sample.turns.length, 1);
  assert.equal(seller.requests.length, 1);
  await assert.rejects(paidSample(args, true, key), /review/);
  const verified = await diagnose(flags({ profile: file, client, "key-file": key }));
  assert.equal(verified.tool_key_checked, true);
  assert.equal(verified.ready_for_planned_workload, true);
  assert.equal(verified.last_verified?.request_id, sample.turns[0].request_id);
  const handoff = JSON.parse((await run("activity", "export", "--proof")).stdout);
  assert.equal(handoff.schema, "starcast-cli-receipts-v1");
  assert.equal(handoff.receipts.length, 1);
  assert.ok(verifyReceipt(handoff.receipts[0].receipt));
  assert.match(sample.inspect, /^starcast activity export --proof --selection-id [0-9a-f]{32} --client curl --from-ms \d+ --until-ms \d+$/);
  const scoped = JSON.parse((await run(...sample.inspect.split(" ").slice(1))).stdout);
  assert.deepEqual(scoped, handoff);
  const csv = await marketCommand("activity", flags({ format: "csv", client }), ["export"]);
  assert.equal(typeof csv, "string");
  assert.match(String(csv), /^request_id,tool_id,client,/);
  assert.ok(String(csv).includes(sample.turns[0].request_id));
  assert.doesNotMatch(String(csv), /response_hash|request_hash|signature|ready/);
  assert.equal(handoff.receipts[0].receipt.request_id, sample.turns[0].request_id);
  const support = await run("activity", "support");
  assert.equal(JSON.parse(support.stdout).attempts.length, 1);
  for (const privateValue of ["ready", secret, "request_hash", "response_hash", seller.id, key, sample.turns[0].request_id]) {
    assert.ok(!support.stdout.includes(privateValue));
  }
  fs.appendFileSync(config, "edited");
  await assert.rejects(marketCommand("setup", flags({ out: config }), ["restore"]), /changed/);
  fs.writeFileSync(config, data);
  await marketCommand("setup", flags({ out: config }), ["restore"]);
  const replacement = key + ".new";
  await marketCommand("tools", flags({ id: verified.budgets[0].tool, out: replacement }), ["rotate"]);
  const old = await diagnose(flags({ profile: file, client, "key-file": key }));
  assert.ok(old.issues.some((item) => item.code === "invalid_tool_key"));
  const rotated = await diagnose(flags({ profile: file, client, "key-file": replacement }));
  assert.equal(rotated.last_verified, null);
  assert.equal(rotated.budgets[0].limits[0].checked, verified.budgets[0].limits[0].checked);
  assert.equal(fs.readFileSync(config, "utf8"), previous);
  assert.equal(fs.statSync(config).mode & 0o777, 0o640);
  const db = new MarketStore();
  try { assert.equal(db.one("SELECT 1 FROM setups"), undefined); }
  finally { db.close(); }
});

test("the entire two-turn test must fit the key's remaining calls at preview and approval", async (t) => {
  const client = "cursor";
  const { file, key, selection, seller, proxy } = await developer(t, client);
  const args = flags({ client });
  const issue = (out: string, rpm: string) =>
    marketCommand("tools", flags({ profile: file, client, out, rpm }), ["issue"]);
  await issue(key, "1");
  await assert.rejects(paidSample(args, false, key), /at least two requests per minute/);
  await assert.rejects(paidSample(args, true, key), /at least two requests per minute/);
  assert.equal(seller.requests.length, 0);

  const pair = key + ".pair";
  await issue(pair, "2");
  assert.equal((await paidSample(args, false, pair)).sent, false);
  // The client used one call between preview and approval. The test must not spend the last one.
  const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
    method: "POST", headers: { authorization: "Bearer " + readPrivateFile(pair), "content-type": "application/json" },
    body: JSON.stringify({ model: selection.service_id, max_tokens: 32, messages: [{ role: "user", content: "Hello" }] }),
  });
  assert.equal(response.status, 200);
  await response.json();
  await assert.rejects(paidSample(args, true, pair), /Too few requests remain/);
  await assert.rejects(paidSample(args, false, pair), /Too few requests remain/);
  assert.equal(seller.requests.length, 1);
});

for (const client of ["codex", "claude-code", "cursor"] as const) {
  test(client + " protocol checks an inert two-turn tool round trip with signed receipts", async (t) => {
    const { key, issue, seller, proxy } = await developer(t, client);
    await issue();
    const args = flags({ client });
    const preview = await paidSample(args, false, key);
    assert.ok("requests" in preview && preview.requests);
    assert.equal(preview.requests.length, 2);
    assert.ok(preview.endpoint.startsWith(proxy.baseUrl));
    assert.equal(seller.requests.length, 0);
    const result = await paidSample(args, true, key);
    assert.ok("turns" in result && result.turns);
    assert.equal(result.turns.length, 2);
    if (client === "codex") {
      const scoped = JSON.parse((await run(...result.inspect.split(" ").slice(1))).stdout);
      assert.equal(scoped.receipts.length, 2, "the approved time window includes both turns");
    }
    assert.equal(result.external_client_certified, false);
    assert.deepEqual(seller.receipts.map((r) => r.finish_reason), ["tool_calls", "stop"]);
    assert.ok(seller.receipts.every((r) => verifyReceipt(r)));
    assert.equal(seller.requests[1].messages.at(-1)?.content[0].type, "tool_result");
    assert.ok(seller.receipts.every((r) => r.request_id.length <= 64));
    const diagnostic = await diagnose(flags({ client }));
    assert.equal(diagnostic.last_verified?.request_id, result.turns[1].request_id);
  });
}
