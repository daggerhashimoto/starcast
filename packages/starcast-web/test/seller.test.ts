import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DEFAULT_SCENARIO, economics, fixed, rateFlags } from "../src/components/sellerEconomics.js";
import { DEFAULT_DRAFT, discovery, localOffer, localReport, publicId } from "../src/components/sellerDraft.js";
import { sellerAttribution } from "../src/components/sellerAttribution.js";

test("a partial voucher rounds once across models and a later refund pays neither model", () => {
  const receipts = [
    { service_id: "a", seq: "1", turn_nusd: "40", turn_stroops: "1", covered: true },
    { service_id: "b", seq: "2", turn_nusd: "50", turn_stroops: "0", covered: true },
    { service_id: "b", seq: "3", turn_nusd: "15", turn_stroops: "1", covered: false },
  ];
  const a = { service_id: "a", receipt_count: 1, issued_nusd: "40", issued_stroops: "1",
    voucher_stroops: "1", gross_settled_stroops: "1", uncollected_stroops: "0" };
  const b = { service_id: "b", receipt_count: 2, issued_nusd: "65", issued_stroops: "1",
    voucher_stroops: "0", gross_settled_stroops: "0", uncollected_stroops: "1" };
  const settled = { status: "settled", attribution_complete: true, services: [b, a], issued_stroops: "2",
    voucher_seq: "2", voucher_stroops: "1", unvouchered_stroops: "1", gross_settled_stroops: "1", uncollected_stroops: "1" };
  assert.deepEqual(sellerAttribution(settled, receipts), [
    { model: "a", count: 1, billed: 40n, issued: 1n, covered: 1n, gross: 1n },
    { model: "b", count: 2, billed: 65n, issued: 1n, covered: 0n, gross: 0n },
  ]);
  const refunded = { ...settled, status: "refunded", gross_settled_stroops: "0", uncollected_stroops: "2",
    services: [{ ...a, gross_settled_stroops: "0", uncollected_stroops: "1" }, b] };
  assert.deepEqual(sellerAttribution(refunded, receipts)?.map(x => x.gross), [0n, 0n]);
  for (const change of [{ services: [a, a] }, { attribution_complete: false }, { voucher_seq: "1" },
    { unvouchered_stroops: "0" }, { services: [a, { ...b, issued_nusd: "64" }] }]) {
    assert.equal(sellerAttribution({ ...settled, ...change }, receipts), null);
  }
  assert.equal(sellerAttribution(settled, receipts.toReversed()), null);
  assert.equal(sellerAttribution(settled, receipts.map((r, i) => ({ ...r, covered: i !== 1 }))), null);
});

const matrix = JSON.parse(readFileSync("../../testdata/market/acceptance.json", "utf8"));
for (const sample of matrix.seller_scenarios) {
  test(`${sample.id} · capacity at a recorded rate is bounded by throughput and hours`, () => {
    const result = economics({
      ...DEFAULT_SCENARIO,
      priceOut: fixed(BigInt(sample.output_nusd_per_token), 1000n, 3),
      hours: String(sample.daily_hours), utilization: String(sample.utilization_pct), tps: String(sample.sampled_tokens_per_s),
    });
    assert.equal(result.gross, BigInt(sample.gross_nusd));
    assert.equal(result.generated, BigInt(sample.output_tokens_per_day));
    assert.equal(result.net, sample.net_daily_test_usdc_display);
    assert.equal(result.sensitivity[1]!.net, result.net);
  });
}

test("demand, incidentals, cache and long prices are separate inputs into a single projection", () => {
  const scenario = {
    ...DEFAULT_SCENARIO, watts: "300", idle: "100", electricity: "0.15", rent: "0.2",
    network: "0.13", provider: "2", probes: "0.24",
  };
  const base = economics(scenario);
  assert.equal(fixed(base.power), "0.720000");
  assert.equal(fixed(base.daily), "7.650000");
  assert.equal(base.net, economics(DEFAULT_SCENARIO).net);
  assert.equal(economics({ ...scenario, volume: "0.1" }).generated, 100_000n);
  assert.equal(economics({ ...scenario, volume: "12" }).generated, base.generated);
  assert.equal(economics({ ...scenario, utilization: "0" }).gross, 0n);
  const cached = { ...scenario, input: "100", read: "160", write: "40", threshold: "300" };
  assert.equal(economics(cached).long, false);
  assert.equal(economics(cached).turn, 80n * 140n + 16n * 160n + 240n * 128n);
  const next = economics({ ...cached, read: "161" });
  assert.equal(next.long, true);
  assert.equal(next.turn, 160n * 140n + 32n * 161n + 480n * 128n);
  assert.match(rateFlags(next.pricing), /--long-threshold 300 --long-in 160 --long-out 480 --long-read 32 --long-write 160/);
  for (const invalid of [{ hours: "25" }, { utilization: "200" }, { priceIn: "0.0009" }, { tps: "1e6" }]) {
    assert.throws(() => economics({ ...scenario, ...invalid }));
  }
});

test("local reports are bound to the exact model and terms, with no arbitrary shell interpolation", () => {
  const draft = { ...DEFAULT_DRAFT, model: "Qwen/Model-A:rev1" };
  const offer = localOffer(draft, DEFAULT_SCENARIO);
  assert.match(offer.command, /--source local --backend ollama --model Qwen\/Model-A:rev1/);
  assert.match(offer.command, /--min-reserve 100000 --price-in 80 --price-out 240/);
  assert.doesNotMatch(offer.command, /publish|test-local|approve|api-key/);
  for (const invalid of ["-arg", "bad service", "unsafe;extra", "model\ncmd", "https://example.org", "S".repeat(56)]) {
    assert.equal(publicId(invalid), false);
    assert.throws(() => localOffer({ ...draft, model: invalid }, DEFAULT_SCENARIO));
  }
  const report = {
    version: 1, kind: "seller_plan", chain: "stellar-testnet", backend: "ollama", endpoint_mode: "tunnel",
    source: "local", published: false, paid_probe: false, tests: [],
    offer: { service_id: draft.model, supports_tools: false, processor: "seller",
      context_length: 4096, max_output_tokens: 512, pricing_nusd: offer.estimate.pricing },
    policy: { max_concurrent_turns: 1, max_open_channels: 12, min_reserve_stroops: "100000" },
  };
  assert.equal(localReport(report, draft, offer).model, draft.model);
  assert.throws(() => localOffer(draft, DEFAULT_SCENARIO, 2048), /reported 2,048/);
  assert.equal(localOffer(draft, DEFAULT_SCENARIO, 4096).command, offer.command);
  for (const wrong of [
    { reported_context: 2048 },
    { paid_probe: true }, { source: "hosted" }, { chain: "stellar-mainnet" },
    { offer: { ...report.offer, service_id: draft.model.toLowerCase() } },
    { offer: { ...report.offer, pricing_nusd: { ...offer.estimate.pricing, output: 1000 } } },
  ]) assert.throws(() => localReport({ ...report, ...wrong }, draft, offer));
  const tests = [{
    source: "local_test", service_id: draft.model, checked_at: "2026-12-28T00:00:00Z",
    encrypted: true, streaming: true, meter: false, repository: true, repeated: true, cancelled: true,
    simulated_stroops: "1000", measured_requests: 2, tools: "not_requested", passed: true,
  }];
  assert.equal(localReport({ ...report, tests }, draft, offer).test?.passed, false);
  tests[0]!.meter = true;
  assert.equal(localReport({ ...report, tests }, draft, offer).test?.passed, false);
  tests[0]!.measured_requests = 3;
  assert.equal(localReport({ ...report, tests }, draft, offer).test?.passed, true);
  tests[0]!.tools = "passed";
  assert.throws(() => localReport({ ...report, tests }, draft, offer));
  const inventory = { version: 1, kind: "seller_discovery", servers: [{ backend: "vllm",
    models: [{ service_id: "public", exact: false, reported_context: null, endpoint: "private" }] }] };
  assert.deepEqual(discovery(inventory), [{ backend: "vllm", id: "public", exact: false, context: null }]);
});
