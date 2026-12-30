#!/usr/bin/env node
// Offline rehearsal. Two local vLLM fixtures, one synthetic ledger. No operator or hardware claims.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { TESTNET } from "../packages/starcast-node/dist/sell.js";
import { readSelection, sellerTerms } from "../cli/dist/v2_market.js";
import { randomHex } from "../cli/dist/v2_market_store.js";
import { until, withMarket } from "./market_fixture.mjs";

await withMarket(async (market) => {
  const { model, pair, directory, offers, candidates, connect, control } = market;
  const { dispatches, refusals } = control;
  const [a, b] = pair;
  const profile = readSelection({
    schema: "starcast-selection-v1", network: TESTNET.chain, policy_version: 1, selection_id: randomHex(),
    service_id: model, protocol: "openai-chat", sellers: candidates.map(sellerTerms),
    required: { tools: true, reasoning: false, encrypted: true, verified_tee: false },
    workload: { total_input: 1000, cached_included: 0, cache_write: 0, output: 32 },
    max_output_tokens: 128, max_input_nusd_per_token: 5000, max_output_nusd_per_token: 5000,
    max_turn_stroops: "50000", daily_budget_stroops: "100000", expires_at_unix: Math.floor(Date.now() / 1000) + 3600,
  });
  assert.throws(() => readSelection({ ...profile, service_id: model + "-other" }), /different model/);
  const changed = structuredClone(profile);
  changed.sellers[1].processors = ["seller", "hosted", "unapproved"];
  assert.throws(() => readSelection(changed), /processor list/);
  const user = await connect(profile);
  await user.post("pinned", { pin: a.id });
  assert.equal(user.activity()[0].billing, "checked");
  assert.equal((await a.run("pause")).applied, false);
  assert.equal((await a.run("status")).desired.mode, "accepting");
  assert.equal((await a.run("pause", "--apply")).applied, true);
  assert.equal((await a.status()).paused, true);
  assert.deepEqual((await offers()).map((c) => c.seller_id), [b.id]);
  const prior = dispatches.length;
  await user.post("pinned-stop", { pin: a.id, status: 422 });
  assert.equal(dispatches.length, prior, "A pin must not follow another seller");
  await a.run("resume", "--apply");
  await directory.runDueProbes();
  assert.equal((await offers()).length, 2);

  // Occupy A's only slot with an independent wallet. A still appears in the
  // signed listing. The encrypted pre-execution refusal can release its hold.
  const load = await connect(profile);
  const occupied = load.post("occupy", { pin: a.id });
  try {
    await Promise.race([occupied, until(() => a.calls.includes("occupy"), "seller A admission")]);
    assert(a.calls.includes("occupy"));
    const initial = dispatches.length;
    await user.post("switch");
    assert.deepEqual(dispatches.slice(initial), [a.id, b.id]);
    assert.deepEqual(refusals, [{ id: a.id, code: "overloaded", encrypted: true }]);
    assert.deepEqual(user.activity().slice(0, 2).map((row) => [row.seller_id, row.billing]),
      [[b.id, "checked"], [a.id, "released"]]);
    await user.post("switch", { status: 422 });
    assert.equal(dispatches.length, initial + 2, "Duplicate idempotency key must not dispatch");
    assert.deepEqual(pair.map((s) => s.calls.filter((prompt) => prompt === "switch").length), [0, 1]);
  } finally {
    a.release();
    await occupied;
  }
  const exits = [await user.close(), await load.close()];
  assert.deepEqual(exits.map((rows) => rows.length), [2, 1]);
  let refunded;
  for (const failure of ["partial", "ambiguous"]) {
    const test = await connect(profile);
    const count = dispatches.length;
    control.fault = failure;
    const reply = await test.post(failure, failure === "partial" ? { stream: true } : { status: 422 });
    if (failure === "partial") assert.match(reply, /delivery_interrupted/);
    assert.equal(control.fault, undefined);
    assert.equal(test.activity()[0].billing, "unresolved");
    await test.post(failure, { status: 422 });
    assert.deepEqual(dispatches.slice(count), [a.id]);
    assert.deepEqual(pair.map((s) => s.calls.filter((prompt) => prompt === failure).length), [1, 0]);
    if (failure === "partial") {
      exits.push(await test.close());
      assert.equal(test.activity()[0].billing, "checked");
    } else {
      await a.lose();
      assert.deepEqual((await offers()).map((c) => c.seller_id), [b.id]);
      refunded = await test.refund();
      await a.recover();
    }
    assert.equal(test.activity()[0].delivery, failure === "partial" ? "interrupted" : "stopped");
  }

  // A different rate (even below the ceiling) changes the signed offer.
  const rates = ["--service", model, "--price-in", "120", "--price-out", "400"];
  assert.equal((await b.run("price", ...rates)).applied, false);
  await b.run("price", ...rates, "--apply");
  await directory.runDueProbes();
  const remaining = await offers();
  assert.deepEqual(remaining.map((c) => c.seller_id), [b.id]);
  assert.equal(remaining[0].offering.pricing_nusd.input, 120);
  const count = dispatches.length;
  assert.match(await user.post("terms", { status: 422 }), /terms_changed/);
  assert.equal(dispatches.length, count);
  await report(market, exits.flat(), refunded);
});

async function report({ model, ledger, funding, config, probes, pair, shoppers, control }, checked, refunded) {
  const { dispatches, refusals } = control;
  const cohort = JSON.parse(await readFile(probes, "utf8")).channels;
  const probeSpend = cohort.reduce((sum, row) => sum + BigInt(row.owed_stroops), 0n);
  assert.equal(shoppers.reduce((sum, signer) => {
    const account = ledger.getBuyer(signer.stellarAddress);
    assert.equal(account.lockedStroops, 0n);
    return sum + funding - account.availableStroops;
  }, 0n), probeSpend);
  const buyerSpend = checked.reduce((sum, row) => sum + BigInt(row.actual_stroops), 0n);
  const gross = buyerSpend + probeSpend;
  assert.equal([...ledger.payouts.values()].reduce((sum, payout) => sum + payout, ledger.treasury), gross);
  const sellers = await Promise.all(pair.map((s) => s.run("earnings", "--probes", probes)));
  for (const seller of sellers) {
    const net = seller.channels.reduce((sum, channel) => {
      const amount = BigInt(channel.gross_settled_stroops);
      const record = ledger.getChannel(channel.channel_id);
      assert.equal(record.status, "closed");
      assert.equal(record.seller, seller.seller);
      assert.equal(record.highestSeq, BigInt(channel.voucher_seq));
      return sum + amount - amount * BigInt(config.protocolFeeBps) / 10_000n;
    }, 0n);
    assert.equal(ledger.payouts.get(seller.seller), net);
  }
  const channels = sellers.flatMap((s) => s.channels);
  const receipts = channels.flatMap((c) => c.receipts);
  assert(channels.every((c) => c.finalized_at && c.attribution_complete));
  assert.equal(channels.reduce((sum, c) => sum + BigInt(c.gross_settled_stroops), 0n), gross);
  for (const row of cohort) {
    const channel = channels.find((c) => c.channel_id === row.channel_id);
    assert.equal(channel.gross_settled_stroops, row.owed_stroops);
    assert.equal(channel.receipts.length, row.successful_requests);
    assert(channel.receipts.every((r) => r.source === "directory_probe" && r.covered));
  }
  for (const row of checked) {
    const channel = channels.find((c) => c.channel_id === row.channel_id);
    const receipt = channel.receipts.find((r) => r.seq === row.seq);
    assert(receipt.covered && receipt.source === "unclassified");
    assert.equal(receipt.turn_nusd, row.turn_nusd);
  }
  const executions = receipts.filter((r) => r.source === "unclassified").length;
  assert.equal(executions, checked.length + 1);
  assert.equal(receipts.filter((r) => !r.covered).length, 1);
  const uncollected = sellers.reduce((sum, s) => sum + BigInt(s.uncollected_stroops), 0n);
  assert(uncollected > 0n);
  assert.equal(dispatches.length, executions + refusals.length);
  console.log(JSON.stringify({
    source: "offline_synthetic_testnet", independent_operators_verified: false, service_id: model, utc: new Date().toISOString(),
    tasks: pair.map(({ result }, i) => ({ seller: i ? "B" : "A", measured: result.measured_requests,
      interrupted: result.cancelled, tools: result.tools })),
    pinned_pause: "stopped", flexible_overload: "B executed once", buyer_dispatches: dispatches.length,
    refused_before_execution: refusals.length, buyer_executions: executions,
    partial: "receipt checked on close", lost_reply: "timeout refund", changed_terms: "blocked",
    checked_buyer_receipts: checked.length, probe_channels: cohort.length, closed_channels: channels.length,
    buyer_stroops: String(buyerSpend), probe_stroops: String(probeSpend), timeout_refund_stroops: String(refunded),
    gross_settled_stroops: String(gross), protocol_fee_stroops: String(ledger.treasury),
    seller_payout_stroops: String(gross - ledger.treasury), uncollected_stroops: String(uncollected),
  }, null, 2));
}
