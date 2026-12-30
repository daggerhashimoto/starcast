/** Exercise paid approval, real signed receipts and offline comparison against a loopback
 * synthetic seller and an in-memory ledger. No user state or provider is used. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { clientKeyPath } from "../v2_account.js";
import { type Flags, cmdV2Vault, openV2Proxy } from "../v2_cli.js";
import { compare } from "../v2_compare.js";
import { marketCommand } from "../v2_market_cli.js";
import { MarketStore, writePrivateFile } from "../v2_market_store.js";
import { DirectoryDiscoveryAdapter } from "../v2_router.js";
import { DEPOSITS, fakeContracts } from "./fake_contracts.js";
import { Market, MockSeller, PRICING, say } from "./market.js";
import { syntheticSelection } from "./strict_market.js";

const options = (values: Record<string, string | boolean>): Flags => new Map(Object.entries(values));

test("an approved rerun supersedes only its side, even after interruption or a truncated signed turn", async t => {
  const root = mkdtempSync(join(tmpdir(), "starcast-compare-"));
  const previous = Object.entries(process.env).filter(([k]) => k.startsWith("STARCAST_"));
  for (const [key] of previous) delete process.env[key];
  process.env.STARCAST_STATE_DIR = root;
  const ready = () => ({ deltas: say("ready") });
  const market = await Market.open(0n, [{ e2ee: true,
    offering: { service_id: "main", aliases: ["starcast/local/main"] }, script: ready }]);
  const restore = fakeContracts(market.ledger);
  let shutdown = async () => {};
  t.after(async () => {
    try { await shutdown(); }
    finally {
      restore();
      await market.close();
      delete process.env.STARCAST_STATE_DIR;
      for (const [key, value] of previous) if (value !== undefined) process.env[key] = value;
      rmSync(root, { recursive: true, force: true });
    }
  });
  writePrivateFile(clientKeyPath(), Keypair.random().secret());
  const network = { "channels-contract": market.ledger.domain.channelsContractId, "deposits-contract": DEPOSITS };
  assert.equal(await cmdV2Vault(options(network), ["deposit", "1"], () => {}), 0);

  const seller = market.sellers[0];
  class OtherListing extends MockSeller {
    override get id() { return seller.id; }
    override manifest() { return seller.manifest({ offerings: [this.offering] }); }
  }
  const other = new OtherListing(market.ledger, { offering: {
    ...seller.offering, service_id: "other", aliases: ["starcast/local/other"],
    pricing_nusd: { ...PRICING, input: 100, output: 500 },
  } });
  market.directory.sellers.push(other);
  const discovery = new DirectoryDiscoveryAdapter(market.directory.url, { allowLocalEndpoints: true });
  const save = async (model: string) => {
    const path = join(root, model + ".json");
    writeFileSync(path, JSON.stringify(syntheticSelection(await discovery.query({ model }))));
    return path;
  };
  const profile = await save(seller.offering.service_id);
  const alternative = await save(other.offering.service_id);
  let key: string;
  const start = async (file: string) => {
    const listener = await openV2Proxy(options({ ...network, profile: file, directory: market.directory.url,
      "allow-local-sellers": true }), { host: "127.0.0.1", port: 0 }, () => {});
    shutdown = listener.shutdown;
    key = file + ".key";
    await marketCommand("tools", options({ profile: file, client: "curl", out: key }), ["issue"]);
  };
  const run = async (flags = {}) => {
    const db = new MarketStore();
    try { return await compare(db, options({ profile, alternative, client: "curl", "key-file": key, ...flags })); }
    finally { db.close(); }
  };
  const report = async () => {
    const result = await run({ report: true });
    assert.ok("complete" in result);
    return result;
  };
  const approve = () => run({ approve: true });
  await start(profile);
  const limited = join(root, "limited.key");
  await marketCommand("tools", options({ profile, client: "curl", rpm: "2", out: limited }), ["issue"]);
  await assert.rejects(run({ "key-file": limited }), /all three trials/);
  assert.equal(seller.requests.length, 0);
  await run();
  await approve();
  assert.equal((await report()).alternative.status, "not_run");
  await shutdown();
  [seller.offering, other.offering] = [other.offering, seller.offering];
  await start(alternative);
  await run();
  await approve();
  const original = await report();
  assert.ok(original.complete);
  assert.equal(original.alternative.completed_trials, 3);
  await assert.rejects(approve(), /Review the three/);
  await run();
  assert.deepEqual(await report(), original, "a rejected approval or preview cannot invalidate a prior result");

  let calls = 0;
  seller.script = () => ++calls === 2 ? { deltas: say("wrong answer") } : ready();
  await assert.rejects(approve(), /Test incomplete/);
  const partial = await report();
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.baseline, original.baseline);
  assert.notEqual(partial.alternative.run_id, original.alternative.run_id);
  assert.equal(partial.alternative.status, "incomplete");
  assert.equal(partial.alternative.completed_trials, 1);
  assert.equal(partial.alternative.measured_nusd, null);
  assert.equal(partial.lower_in_all_trials, null);

  seller.script = () => ({ ...ready(), finish: "length" });
  await run();
  const truncated = await approve();
  assert.ok("complete" in truncated && !truncated.complete);
  assert.equal(truncated.alternative.status, "truncated");
  assert.equal(truncated.alternative.completed_trials, 0);
  assert.equal(truncated.lower_after_estimated_cache_loss, null);
  assert.equal(truncated.outcome, "insufficient_measurements");
  assert.equal(seller.requests.length, 9, "stop charging after the first truncated reply");
  assert.deepEqual(await report(), truncated);

  seller.script = ready;
  await run();
  await approve();
  const current = await report();
  assert.ok(current.complete);
  assert.deepEqual(current.baseline, original.baseline);
  assert.notDeepEqual(current.alternative.trials, original.alternative.trials);
  assert.equal(current.alternative.measured_nusd, original.alternative.measured_nusd);
});
