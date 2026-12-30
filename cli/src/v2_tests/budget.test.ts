import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { BudgetJournal, requestId } from "../v2_journal.js";
import { decisionTrace, evaluate } from "../v2_market.js";
import { MarketError, MarketStore } from "../v2_market_store.js";
import { signReceipt } from "../v2_protocol.js";
import { ZERO_USAGE } from "../v2_wire.js";
import { localOperator } from "../v2_workspace.js";
import { REQUEST, say, until } from "./market.js";
import { SAMPLE, strictMarket, tempRoot } from "./strict_market.js";

const pricing_nusd = { input: 0, cache_read: 0, cache_write: 0, output: 1000, long_context_threshold: 0 };
const selection = { max_output_tokens: 6000, max_turn_stroops: "60000", daily_budget_stroops: "100000" };
const fails = (code: string) => (e: unknown) => e instanceof MarketError && e.code === code;

test("U09 two concurrent 60,000 holds race for 100,000. A checked 20,000 restores 80,000", async (t) => {
  let resolve!: () => void;
  const hold = new Promise<void>((release) => { resolve = release; });
  const { market, post, journal, principal, activity, root } = await strictMarket(t, [
    { offering: { pricing_nusd }, script: () => ({ hold, deltas: say("x".repeat(2000)), usage: { output_tokens: 2000 } }) },
  ], selection);
  const secondView = new MarketStore({ root });
  t.after(() => secondView.close());
  const other = new BudgetJournal(secondView, null);
  const first = post({ ...SAMPLE, max_tokens: 6000 }, { "idempotency-key": "first" });
  try {
    await until(() => market.sellers[0].requests.length === 1, "first seller execution");
    const denied = await post({ ...SAMPLE, max_tokens: 6000 }, { "idempotency-key": "second" });
    assert.equal(denied.status, 429, await denied.text());
    assert.equal(market.sellers[0].requests.length, 1);
    assert.equal(activity().length, 1);
    for (const scope of Object.values(other.balances(principal.tool))) {
      assert.deepEqual(scope, { limit: 100000n, checked: 0n, held: 60000n, remaining: 40000n });
    }
  } finally { resolve(); }
  const ok = await first;
  assert.equal(ok.status, 200, await ok.text());
  other.checked(market.sellers[0].receipts[0]);
  for (const scope of Object.values(journal.balances(principal.tool))) {
    assert.deepEqual(scope, { limit: 100000n, checked: 20000n, held: 0n, remaining: 80000n });
  }
  assert.equal(activity()[0].incremental_lock_stroops, "5000000");
  assert.equal(activity()[0].maximum_stroops, "60000");
  assert.equal(activity()[0].actual_stroops, "20000");
});

test("restart, lost meter, midnight and duplicate evidence preserve the original UTC window", async (t) => {
  const { candidates, market, profile } = await strictMarket(t, [{ offering: { pricing_nusd } }], {
    ...selection, expires_at_unix: Math.floor(Date.now() / 1000) + 2 * 86400,
  });
  const root = tempRoot(t);
  let now = Date.parse(new Date().toISOString().slice(0, 10) + "T23:59:59Z");
  const seller = market.sellers[0];
  const candidate = { ...candidates[0], manifest: seller.manifest({ issued_at_unix: Math.floor(now / 1000) }) };
  const database = new MarketStore({ root, initializeFor: "synthetic", now });
  const ledger = new BudgetJournal(database, profile, () => now, false);
  const owner = localOperator();
  const { secret } = ledger.workspace.issue(owner, { client: "curl", profile });
  const principal = ledger.workspace.authenticate(secret);
  const request = ledger.identity(principal, SAMPLE, "order");
  const id = requestId(request);
  const canonical = { request_id: id, service_id: profile.service_id, ...REQUEST.prompt, max_output_tokens: 6000 };
  const decision = evaluate(candidate, profile, canonical, now / 1000);
  assert.deepEqual(decision.excluded, []);
  const trace = decisionTrace([decision]);
  ledger.reserve(request, canonical, decision, trace);
  ledger.dispatch(principal, id, "cd".repeat(32), 5000000n, 5000000n);
  ledger.delta(id);
  database.close();
  now += 2000;
  const db = new MarketStore({ root });
  t.after(() => db.close());
  const resumed = new BudgetJournal(db, profile, () => now);
  resumed.recover();
  assert.equal(resumed.activity(owner)[0].delivery, "interrupted");
  assert.equal(resumed.balances(principal.tool).tool.remaining, 40000n);
  const retry = (body: unknown, key?: string) => {
    const attempt = resumed.identity(principal, body, key);
    resumed.reserve(attempt, { ...canonical, request_id: requestId(attempt) }, decision, trace);
  };
  assert.throws(() => retry(SAMPLE, "order"), fails("repeated_request"));
  assert.throws(() => retry({}, "order"), fails("parameters_changed"));
  assert.throws(() => retry(SAMPLE), fails("interrupted"));
  assert.throws(() => retry({}), fails("daily_budget"));
  const receipt = signReceipt(seller.signer, {
    receipt_version: 1, request_id: id, channel_id: "cd".repeat(32), seller_ed25519_pk: seller.id,
    service_id: profile.service_id, seq: "1", usage: { ...ZERO_USAGE, output_tokens: 2000 }, pricing_nusd,
    turn_nusd: "2000000", cumulative_nusd: "2000000", cumulative_amount_stroops: "20000",
    request_hash: "aa".repeat(32), response_hash: "bb".repeat(32), finish_reason: "stop",
    issued_at_unix: Math.floor(now / 1000),
  });
  assert.throws(() => resumed.checked({ ...receipt, turn_nusd: "0" }));
  resumed.checked(receipt);
  resumed.checked(receipt);
  assert.equal(resumed.proofs(owner).receipts.length, 0, "late checks respect the original metadata-only decision");
  assert.equal(resumed.forgetEvidence(owner, now + 1), 1);
  assert.equal(resumed.activity(owner)[0].usage, null);
  assert.equal(resumed.forgetEvidence(owner, now + 1), 0);
  assert.equal(resumed.balances(principal.tool).tool.remaining, 100000n);
  assert.equal(resumed.balances(principal.tool, now - 2000).tool.remaining, 80000n);
  assert.equal(resumed.activity(owner)[0].delivery, "interrupted");
  retry({}, "fresh");
  now -= 2000;
  assert.throws(() => retry({}, "regression"), fails("clock_regressed"));
  now += 2000;
  resumed.recover();
  assert.equal(resumed.balances(principal.tool).tool.held, 60000n);
});

test("missing state, wrong authority and damaged database fail closed during and after restart", (t) => {
  const root = tempRoot(t);
  const db = new MarketStore({ root, initializeFor: "one" });
  assert.throws(() => new MarketStore({ root, initializeFor: "two" }), fails("wrong_authority"));
  assert.throws(() => new MarketStore({ root, gateway: true }), fails("wrong_authority"));
  const file = path.join(root, "market-v1.key");
  const key = fs.readFileSync(file);
  fs.unlinkSync(file);
  assert.throws(() => db.transaction(() => 1), fails("state_unavailable"));
  assert.throws(() => new MarketStore({ root, initializeFor: "one" }), fails("state_unavailable"));
  db.close();
  fs.writeFileSync(file, key, { mode: 0o600 });
  fs.writeFileSync(path.join(root, "market-v1", "authority.sqlite"), "damaged");
  assert.throws(() => new MarketStore({ root, initializeFor: "one" }), fails("state_unavailable"));
});

test("a failed private key write rolls back issuance and rotation, and expiry invalidates a queued key", async (t) => {
  const { profile, db, principal, owner, issued } = await strictMarket(t);
  let now = Date.now();
  const { workspace } = new BudgetJournal(db, profile, () => now);
  const unwritable = () => { throw new Error("write refused"); };
  assert.throws(() => workspace.issue(owner, { client: "curl", profile }, unwritable), /write refused/);
  assert.throws(() => workspace.changeKey(owner, issued.id, true, unwritable), /write refused/);
  workspace.recheck(principal);
  assert.equal(workspace.list(owner).length, 1);
  now = profile.expires_at_unix * 1000;
  assert.throws(() => workspace.recheck(principal), fails("invalid_tool_key"));
  assert.throws(() => workspace.authenticate(issued.secret), fails("invalid_tool_key"));
});
