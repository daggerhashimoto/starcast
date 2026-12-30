/** What a seller can cost a buyer at most: in price, reserves, billed tokens, time and memory. */

import assert from "node:assert/strict";
import { after, test } from "node:test";
import { type BuyerChannel, ChannelBusyError, MemoryChannelStore } from "../v2_channel.js";
import { type DeltaEvent, SellerConnection, type SellerCandidate, readSseData } from "../v2_protocol.js";
import { CircuitBreaker, rankCandidates } from "../v2_router.js";
import { InMemoryV2SettlementAdapter, SettlementError } from "../v2_settlement.js";
import { type PricingNusd, type Usage, ZERO_USAGE } from "../v2_wire.js";
import {
  Market,
  PRICING,
  REQUEST,
  type Script,
  type SellerOptions,
  failsWith,
  read,
  say,
  until,
} from "./market.js";

const markets: Market[] = [];
after(() => Promise.all(markets.map((market) => market.close())));

async function open(sellers?: SellerOptions[]) {
  const market = await Market.open(undefined, sellers);
  markets.push(market);
  return market;
}

/** A dearer second seller, so the first one is asked first. */
const SECOND: SellerOptions = {
  offering: { pricing_nusd: { ...PRICING, input: 400, cache_write: 500, output: 2_000 } },
  script: () => ({ deltas: say("second") }),
};

const never = new Promise<void>(() => {});
const refuseReserve = (reason: string): Script => ({
  refuse: { status: 402, code: "reserve_rejected", details: { reason } },
});

// ---------------------------------------------------------------------------
// Prices
// ---------------------------------------------------------------------------

const priced = (id: string, pricing: Partial<PricingNusd>) =>
  ({
    seller_id: id,
    offering: {
      service_id: "m",
      context_length: 1_000_000,
      verification_tier: "community",
      pricing_nusd: { ...PRICING, ...pricing },
    },
    quality_score: null,
    ttft_ms: null,
    tokens_per_sec: null,
  }) as unknown as SellerCandidate;

const EXPECTED: Usage = { ...ZERO_USAGE, input_tokens: 1_000, output_tokens: 100 };

for (const rate of ["cache_write", "cache_read"] as const) {
  test(`a low input price does not hide an extreme ${rate} price`, () => {
    const all = [priced("sneaky", { input: 1, cache_write: 1, cache_read: 1, [rate]: 1_000_000 }), priced("honest", {})];
    const ids = (options: object) =>
      rankCandidates(all, { mode: "cheapest", expected: EXPECTED, ...options }).map((c) => c.seller_id);
    assert.deepEqual(ids({}), ["honest", "sneaky"]);
    assert.deepEqual(ids({ mode: "balanced" }), ["honest", "sneaky"]);
    assert.deepEqual(ids({ maxPriceInputNusd: 250 }), ["honest"]);
    assert.deepEqual(ids({ maxPriceInputNusd: 249 }), [], "the honest seller's cache writes cost 250");
  });
}

test("a price limit holds on both sides of the long-context threshold", () => {
  const long = { input: 9_000, cache_read: 9_000, cache_write: 9_000, output: 9_000 };
  const ids = (pricing: Partial<PricingNusd>, options: object) =>
    rankCandidates([priced("s", pricing)], { mode: "cheapest", expected: EXPECTED, ...options }).length;
  const dearLong = { long_context_threshold: 4_000, long_context: long };
  // The estimate is 1,000 tokens, but the seller could bill for 5,000.
  assert.equal(ids(dearLong, { maxPriceInputNusd: 250, maxInputTokens: 5_000 }), 0);
  assert.equal(ids(dearLong, { maxPriceOutputNusd: 1_000, maxInputTokens: 5_000 }), 0);
  assert.equal(ids(dearLong, { maxPriceInputNusd: 250, maxInputTokens: 4_000 }), 1);
  // And it could count few enough tokens to stay on the dear side of a threshold that lowers the price.
  const dearShort = { input: 9_000, long_context_threshold: 500, long_context: PRICING };
  assert.equal(ids(dearShort, { maxPriceInputNusd: 250, maxInputTokens: 5_000 }), 0);
});

test("a dear long-context rate counts in the ranking as far as a bill could reach it unnoticed", () => {
  const long_context = { input: 150_000, cache_read: 150_000, cache_write: 150_000, output: 150_000 };
  const cheap = { input: 190, cache_read: 19, cache_write: 237, output: 950 };
  const first = (mode: "cheapest" | "balanced", long_context_threshold: number) => {
    const hidden = priced("a-hidden", { ...cheap, long_context_threshold, long_context });
    return rankCandidates([hidden, priced("honest", {})], { mode, expected: EXPECTED })[0].seller_id;
  };
  for (const mode of ["cheapest", "balanced"] as const) {
    // 1,000 tokens are expected. Up to 2 * 1,000 + 1,024 are billed without a doubt.
    assert.equal(first(mode, 1_000), "honest");
    assert.equal(first(mode, 3_023), "honest");
    assert.equal(first(mode, 3_024), "a-hidden", "out of reach, so its lower prices count");
  }
});

test("without a price limit, a short request does not go to a seller with hidden long-context prices", async () => {
  const long_context = { input: 150_000, cache_read: 150_000, cache_write: 150_000, output: 150_000 };
  const market = await open([
    { offering: { pricing_nusd: { ...PRICING, input: 190, cache_write: 237, output: 950, long_context_threshold: 1_000, long_context } } },
    { script: () => ({ deltas: say("honest") }) },
  ]);
  for (const mode of ["balanced", "cheapest"] as const) {
    assert.equal(await read(await market.router({ mode }).infer(REQUEST)), "honest");
  }
  assert.equal(market.sellers[0].calls.length, 0);
});

test("a seller with a hidden price is never asked under a price limit", async () => {
  const long_context = { input: 200, cache_read: 20, cache_write: 1_000_000, output: 1_000 };
  const market = await open([
    { offering: { pricing_nusd: { ...PRICING, input: 1, cache_write: 1_000_000 } } },
    { offering: { pricing_nusd: { ...PRICING, input: 1, cache_write: 1, long_context_threshold: 3_000, long_context } } },
    SECOND,
  ]);
  const router = market.router({ mode: "cheapest", maxPriceInputNusd: 500 });
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.deepEqual(market.sellers.map((seller) => seller.requests.length), [0, 0, 1]);
  assert.equal(market.sellers[0].calls.length + market.sellers[1].calls.length, 0);
});

// ---------------------------------------------------------------------------
// Reserves
// ---------------------------------------------------------------------------

const LIMITS = { reserveStroops: 1_000_000n, maxReserveStroops: 2_500_000n };

for (const [reason, script] of [
  ["deadline_passed", refuseReserve("deadline_passed")],
  ["nonce_too_low", refuseReserve("nonce_too_low")],
  ["channel_exists", refuseReserve("channel_exists")],
  ["channel_closed", { refuse: { status: 409, code: "channel_closed" } }],
] as const) {
  test(`a seller that always answers ${reason} gets two reserves a request, and never more than the limit`, async () => {
    const market = await open([{ script: () => script as Script }]);
    const [seller] = market.sellers;
    const router = market.router({ channels: market.buyerChannels(LIMITS) });
    await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
    assert.equal(seller.reserves.size, 2, "the first one and one retry");
    await assert.rejects(router.infer(REQUEST), (err) => err instanceof Error);
    for (let i = 0; i < 4; i += 1) {
      await assert.rejects(router.infer(REQUEST), failsWith("insufficient_funds", 402));
    }
    assert.equal(seller.offeredStroops, 2_500_000n);
  });
}

test("one retry is enough for a reserve that came too late", async () => {
  const market = await open([{ script: (_, n) => (n === 1 ? refuseReserve("deadline_passed") : { deltas: say("ok") }) }]);
  assert.equal(await read(await market.router().infer(REQUEST)), "ok");
  assert.equal(market.sellers[0].reserves.size, 2);
});

test("lapsed reserves make room again, but only if the ledger has not seen them", async (t) => {
  // Only the clock, for the cached ledger number. The connections need real timers.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const lapse = (market: Market) => {
    market.ledger.sequence += 200;
    t.mock.timers.tick(60_000);
  };
  const market = await open([{ script: () => refuseReserve("deadline_passed") }]);
  const [seller] = market.sellers;
  const channels = market.buyerChannels(LIMITS);
  const router = market.router({ channels });
  const exhaust = async () => {
    for (let i = 0; i < 3; i += 1) await assert.rejects(router.infer(REQUEST));
  };
  await exhaust();
  assert.equal(seller.offeredStroops, 2_500_000n);
  lapse(market);
  await exhaust();
  assert.equal(seller.offeredStroops, 5_000_000n, "the first ones are worthless now");

  // The seller opens what it called too late, and hopes that the buyer signs for more.
  const adapter = new InMemoryV2SettlementAdapter(market.ledger, seller.signer);
  const live = [...seller.reserves.values()].filter((r) => r.deadlineLedger >= market.ledger.sequence);
  for (const reserve of live) await adapter.openChannel(reserve);
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 2_500_000n);
  lapse(market);
  await exhaust();
  assert.equal(seller.offeredStroops, 5_000_000n, "not a stroop more while those are locked");
  assert.ok(channels.all.every(({ state }) => state.opened), "and the buyer knows that they are open");
});

test("a top-up counts what other channels to the seller hold", async () => {
  const market = await open([
    {
      offering: { max_output_tokens: 200_000 },
      script: (_, n) => (n === 1 ? refuseReserve("deadline_passed") : { deltas: say("ok") }),
    },
  ]);
  const [seller] = market.sellers;
  const router = market.router({ channels: market.buyerChannels({ ...LIMITS, maxReserveStroops: 2_000_000n }) });
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  assert.equal(seller.offeredStroops, 2_000_000n);
  await assert.rejects(router.infer({ ...REQUEST, maxOutputTokens: 150_000 }), failsWith("insufficient_funds", 402));
  assert.equal(seller.topUps.length, 0);
});

test("a top-up and a new channel at the same moment share one limit", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const channels = market.buyerChannels(LIMITS);
  const ref = { sellerId: seller.id, sellerAddress: seller.signer.stellarAddress, baseUrl: seller.url };
  const channel = await channels.acquire(ref, 1n, 0n);
  // A request on the channel needs more, while another one has just heard that the channel is closed.
  const topUp = channels.topUpToFit(channel, 2_000_000n);
  channel.retire("retired");
  const next = channels.acquire(ref, 1_000_000n, 0n);
  const results = await Promise.allSettled([topUp, next]);
  assert.deepEqual(results.map((result) => result.status), ["fulfilled", "rejected"]);
  assert.deepEqual(channels.all.map(({ state }) => state.signed_stroops), ["2500000"], "all of it is in the top-up");
});

test("what an old channel needed does not inflate the reserve of the next one", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const answers: Script[] = [
    { deltas: say("ok") },
    {
      refuse: {
        status: 402,
        code: "top_up_required",
        details: { reserved_stroops: "1000000", required_reserved_stroops: "2400000" },
      },
    },
    { refuse: { status: 409, code: "channel_closed" } },
  ];
  seller.script = (_, n) => answers[n - 1] ?? { deltas: say("ok") };
  const router = market.router({ channels: market.buyerChannels({ ...LIMITS, maxReserveStroops: 5_000_000n }) });
  await read(await router.infer(REQUEST));
  await read(await router.infer(REQUEST));
  const current = router.channels.all.find(({ state }) => state.use === "open")!;
  assert.equal(current.reservedStroops, 1_000_000n);
  assert.equal(current.state.signed_stroops, "1000000", "no top-up was signed for it");
  assert.deepEqual(seller.topUps, []);
});

test("a full channel that expires is settled to make room for the next one", async () => {
  const market = await open();
  const store = new MemoryChannelStore();
  const limits = { store, reserveStroops: 1_000_000n, maxReserveStroops: 1_000_000n };
  await read(await market.router({ channels: market.buyerChannels(limits) }).infer(REQUEST));
  await until(() => market.sellers[0].paidStroops === 70n, "the reply is paid");
  market.ledger.sequence += 17_100;
  const channels = market.buyerChannels(limits);
  await channels.load();
  assert.equal(await read(await market.router({ channels }).infer(REQUEST)), "Hello there");
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 1_000_000n);
});

test("a replaced channel whose seller cannot be reached is kept, and blocks nothing", async () => {
  const market = await open();
  const store = new MemoryChannelStore();
  await read(await market.router({ channels: market.buyerChannels({ store }) }).infer(REQUEST));
  market.ledger.sequence += 17_100;
  const channels = market.buyerChannels({ store, connect: () => new SellerConnection("http://127.0.0.1:1") });
  await channels.load();
  assert.equal(await read(await market.router({ channels }).infer(REQUEST)), "Hello there");
  await channels.closings();
  assert.deepEqual(channels.all.map(({ state }) => state.use), ["retired", "open"]);
  assert.ok(market.logs.some((line) => line.includes("did not settle it yet")));
});

test("a seller that only says it closed a channel frees no room for another one", async () => {
  // It calls each channel closed at its second request, and acknowledges the close.
  const market = await open([
    {
      fakesClose: true,
      script: (_, n) => (n % 2 === 0 ? { refuse: { status: 409, code: "channel_closed" } } : { deltas: say("ok") }),
    },
  ]);
  const [seller] = market.sellers;
  const limits = { reserveStroops: 1_000_000n, maxReserveStroops: 1_000_000n, closeConfirmMs: 0 };
  const router = market.router({ channels: market.buyerChannels(limits) });
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  for (let i = 0; i < 5; i += 1) await assert.rejects(router.infer(REQUEST), failsWith("insufficient_funds", 402));
  await router.channels.closings();
  assert.ok(seller.calls.includes("close 200"));
  const account = await market.buyer.getBuyerAccount();
  assert.deepEqual([account?.activeChannels, account?.lockedStroops], [1, 1_000_000n]);
  assert.equal(seller.offeredStroops, 1_000_000n, "nothing more was signed for");
  const [channel, ...others] = router.channels.all;
  assert.deepEqual([channel.state.use, others.length], ["retired", 0], "the channel is not forgotten");
  assert.ok(market.logs.some((line) => /did not settle it yet: .*settled.*ledger/.test(line)));

  // It counts until the ledger has released it.
  await market.buyer.requestClose(channel.id);
  market.ledger.sequence += market.ledger.config.closeTimeoutLedgers;
  await market.buyer.finalizeTimeoutClose(channel.id);
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  assert.deepEqual(router.channels.all.map(({ state }) => state.use), ["open"]);
});

test("a seller that only says it cancelled an unused channel does not get it forgotten", async () => {
  const market = await open([{ fakesClose: true, script: () => ({ deltas: say("x"), errorAfter: 0 }) }]);
  const [seller] = market.sellers;
  const limits = { reserveStroops: 1_000_000n, maxReserveStroops: 1_000_000n, closeConfirmMs: 0 };
  const router = market.router({ channels: market.buyerChannels(limits) });
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
  const [channel] = router.channels.all;
  const closed = await router.channels.close(channel, router.connect(channel.state.base_url));
  assert.equal(closed.outcome, "unreachable");
  assert.match(closed.detail ?? "", /it says cancelled, but the ledger/);
  assert.deepEqual(router.channels.all.map(({ id, state }) => [id, state.use]), [[channel.id, "retired"]]);
  await assert.rejects(router.infer(REQUEST), failsWith("insufficient_funds", 402));
  assert.equal(seller.offeredStroops, 1_000_000n, "its reserve still takes up the limit");
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 1_000_000n);
});

test("a channel that its seller never opened is kept for as long as it still could", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const market = await open();
  const [seller] = market.sellers;
  const channels = market.buyerChannels({ closeConfirmMs: 0 });
  const ref = { sellerId: seller.id, sellerAddress: seller.signer.stellarAddress, baseUrl: seller.url };
  const channel = await channels.acquire(ref, 1n, 0n);
  channel.markOpened();
  const connection = new SellerConnection(seller.url);
  t.mock.method(connection, "close", async () => ({ status: "cancelled", spentStroops: 0n, txHash: null }));
  assert.equal((await channels.close(channel, connection)).outcome, "unreachable");
  assert.equal(channels.all.length, 1);
  market.ledger.sequence += 200;
  t.mock.timers.tick(60_000);
  assert.equal((await channels.close(channel, connection)).outcome, "cancelled");
  assert.equal(channels.all.length, 0);
});

test("a close is looked up again if the ledger could not be read", async (t) => {
  const market = await open();
  const router = market.router();
  await read(await router.infer(REQUEST));
  const fail = async () => {
    throw new SettlementError("unavailable", "The RPC server is down");
  };
  const reads = t.mock.method(market.buyer, "getChannel", fail, { times: 1 });
  const results = await router.channels.closeAll((url) => router.connect(url));
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(results.map(({ outcome }) => outcome), ["settled"]);
  assert.equal(router.channels.all.length, 0);
});

test("a replaced channel is closed only after its running reply", async () => {
  const market = await open();
  const [seller] = market.sellers;
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  seller.script = (_, n) =>
    n === 1
      ? { deltas: say("a", "b"), hold, holdBefore: 1 }
      : n === 2
        ? { refuse: { status: 409, code: "channel_closed" } }
        : { deltas: say("ok") };
  const router = market.router();
  const slow = await router.infer(REQUEST);
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  assert.ok(!seller.calls.some((call) => call.startsWith("close")));
  release();
  assert.equal(await read(slow), "ab");
  await router.channels.closings();
  assert.ok(seller.calls.includes("close 200"));
  assert.deepEqual(router.channels.all.map(({ state }) => state.use), ["open"]);
  assert.equal(market.ledger.payouts.get(seller.signer.stellarAddress), 69n, "the slow reply was paid first");
});

test("a reserve that an older version signed without a salt is not offered again", async () => {
  const market = await open([{ script: (_, n) => (n === 1 ? { refuse: { status: 500, code: "internal_error" } } : { deltas: say("ok") }) }]);
  const store = new MemoryChannelStore();
  await assert.rejects(market.router({ channels: market.buyerChannels({ store }) }).infer(REQUEST));
  const [state] = store.load();
  const { channel_salt: _salt, ...reserve } = state.reserve;
  store.save([{ ...state, reserve: reserve as typeof state.reserve }]);
  const channels = market.buyerChannels({ store });
  await channels.load();
  assert.equal(await read(await market.router({ channels }).infer(REQUEST)), "ok");
  assert.equal(channels.all.find(({ state: s }) => s.use === "open")?.id === state.channel_id, false);
});

test("a missing approval is the buyer's to fix, but a seller's word for it is checked", async () => {
  const market = await open([{}, SECOND]);
  const router = market.router({ mode: "cheapest" });
  await market.buyer.revokeModuleApproval();
  await assert.rejects(router.infer(REQUEST), (err) => {
    assert.match(String(err), /wallet operator must review and approve the channels contract/);
    assert.doesNotMatch(String(err), /starcast vault/);
    return failsWith("module_not_approved", 402)(err);
  });
  assert.equal(market.sellers[1].calls.length, 0, "every seller would say the same");
  await market.buyer.approveModule();
  market.sellers[0].script = () => refuseReserve("module_not_approved");
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.equal(router.breaker.stateOf(market.sellers[0].id), "open");
});

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

const call = (name: string, args: string, index = 0): DeltaEvent => ({
  type: "delta",
  tool_call: { index, id: `c${index}`, name, arguments: args },
});
const thought = (text: string): DeltaEvent => ({ type: "delta", reasoning: text });

for (const [name, deltas, usage, isPaid] of [
  ["one character and 65 tokens", say("x"), { output_tokens: 65 }, true],
  ["one character and 66 tokens", say("x"), { output_tokens: 66 }, false],
  ["characters of several bytes", say("漢".repeat(12)), { output_tokens: 100 }, true],
  ["a tool call", [call("f", "{}")], { output_tokens: 99 }, true],
  ["a tool call with too much output", [call("f", "{}")], { output_tokens: 100 }, false],
  ["two tool calls", [call("f", "{}"), call("f", "{}", 1)], { output_tokens: 134 }, true],
  ["a tool call that repeats its name", [call("f", "{}"), call("f", "")], { output_tokens: 101 }, false],
  ["reasoning that was sent, but billed as output", [thought("y".repeat(60)), ...say("x")], { output_tokens: 100 }, true],
  ["reasoning billed twice", [thought("y".repeat(60)), ...say("x")], { output_tokens: 70, reasoning_tokens: 60 }, false],
  ["reasoning that was not sent", say("x"), { output_tokens: 1, reasoning_tokens: 90 }, true],
] as [string, DeltaEvent[], Partial<Usage>, boolean][]) {
  test(`a bill for ${name} is ${isPaid ? "paid" : "refused, and nothing is signed"}`, async () => {
    const market = await open([{ script: () => ({ deltas, usage }) }]);
    const router = market.router();
    const request = { ...REQUEST, maxOutputTokens: 200 };
    const reply = router.infer(request).then(read);
    if (isPaid) await reply;
    else await assert.rejects(reply, /output tokens for a reply of/);
    const [{ state }] = router.channels.all;
    assert.equal(state.voucher !== null, isPaid);
    assert.equal(state.use, isPaid ? "open" : "disputed");
    assert.equal(router.breaker.stateOf(market.sellers[0].id), isPaid ? "closed" : "banned");
  });
}

test("too much output is refused too if the bill comes with the next request", async () => {
  const market = await open([
    { script: () => ({ deltas: say("x"), usage: { output_tokens: 100 }, loseReceipt: true }) },
  ]);
  const [seller] = market.sellers;
  const router = market.router();
  await assert.rejects(read(await router.infer(REQUEST)), /without a receipt/);
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
  assert.ok(seller.calls.includes("infer 402 voucher_required"));
  const [channel] = router.channels.all;
  assert.equal(channel.state.voucher, null);
  // Nor is it signed for when the channel closes, which the seller refuses without it.
  const closed = await router.channels.close(channel, router.connect(channel.state.base_url));
  assert.equal(closed.outcome, "unreachable");
  assert.equal(channel.state.voucher, null);
  assert.equal(seller.paidStroops, 0n);
});

test("an unlikely bill is paid, but ranks its seller lower for an hour", async () => {
  const dearer = { offering: { pricing_nusd: { ...PRICING, output: 1_100 } } };
  const market = await open([{ script: () => ({ deltas: say("ok"), usage: { input_tokens: 3_000 } }) }, dearer]);
  const [first, second] = market.sellers;
  let now = 0;
  const router = market.router({ mode: "cheapest", breaker: new CircuitBreaker(() => now) });
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  await until(() => first.paidStroops > 0n, "the bill is paid");
  assert.ok(market.logs.some((line) => /ranked lower after an unlikely bill: 3000 input tokens for a request of \d+ bytes/.test(line)));
  assert.equal(await read(await router.infer(REQUEST)), "Hello there", "the next one goes to the other seller");
  assert.equal(second.requests.length, 1);
  assert.equal(router.breaker.trustIn(second.id), 1);
  now += 60 * 60_000 + 1;
  assert.equal(await read(await router.infer(REQUEST)), "ok");
});

test("long reasoning that was not sent counts against a seller, but not if it was", async () => {
  const usage = { output_tokens: 1, reasoning_tokens: 3_000 };
  for (const [deltas, trust] of [
    [say("42"), 0.8],
    [[thought("y".repeat(6_000)), ...say("42")], 1],
    [say("z".repeat(500)), 1],
  ] as const) {
    const market = await open([{ script: () => ({ deltas: [...deltas], usage }) }]);
    const router = market.router();
    await read(await router.infer({ ...REQUEST, maxOutputTokens: 8_000 }));
    assert.equal(router.breaker.trustIn(market.sellers[0].id), trust);
  }
});

test("suspicions add up to a limit, and success does not wipe them out", () => {
  let now = 0;
  const breaker = new CircuitBreaker(() => now);
  for (let i = 0; i < 20; i += 1) breaker.recordSuspicion("s");
  breaker.recordSuccess("s");
  assert.ok(Math.abs(breaker.trustIn("s") - 0.8 ** 5) < 1e-9);
  assert.equal(breaker.stateOf("s"), "closed");
  now += 60 * 60_000 + 1;
  assert.equal(breaker.trustIn("s"), 1);
});

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

test("keep-alives alone do not hold a request: the next seller takes over", async () => {
  const stalled: Script = { deltas: say("late"), hold: never, keepAliveMs: 10 };
  const market = await open([{ script: () => stalled }, SECOND]);
  const [first] = market.sellers;
  const router = market.router({ mode: "cheapest", firstTokenTimeoutMs: 150 });
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.ok(market.logs.some((line) => line.includes("(first_token_timeout)")));
  const held = router.channels.all.find(({ state }) => state.seller_id === first.id)!;
  assert.equal(held.runningTurns, 0, "its place is free again");
  await held.idle();
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.equal(router.breaker.stateOf(first.id), "open", "each time counted as a failure");
});

test("a seller that was too slow is still paid for what it did", async () => {
  // It worked for 80 tokens that never left it, so there are no bytes to hold against the bill.
  const slow: Script = { deltas: say("late"), hold: never, usage: { output_tokens: 80 } };
  const market = await open([{ script: (_, n) => (n === 1 ? slow : { deltas: say("ok") }) }]);
  const [seller] = market.sellers;
  const router = market.router({ firstTokenTimeoutMs: 100 });
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
  await until(() => [...seller.channels.values()].some((c) => c.receipts.length === 1), "the turn is billed");
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  await until(() => seller.paidStroops === 820n + 70n, "both turns are paid");
  assert.equal(router.channels.all[0].state.use, "open");
});

test("a reply that stops halfway ends, whatever comments follow", async () => {
  const market = await open([
    { script: () => ({ deltas: say("a", "b"), hold: never, holdBefore: 1, keepAliveMs: 10 }) },
  ]);
  const router = market.router({ connection: { idleTimeoutMs: 150 } });
  await assert.rejects(read(await router.infer(REQUEST)), /stopped sending/);
  assert.equal(router.channels.all[0].runningTurns, 0);
});

test("a slow reply goes on for longer than the longest silence", async () => {
  const market = await open([{ script: () => ({ deltas: say(..."abcdefgh"), pauseMs: 50 }) }]);
  const router = market.router({ connection: { idleTimeoutMs: 250 }, firstTokenTimeoutMs: 250 });
  assert.equal(await read(await router.infer(REQUEST)), "abcdefgh");
});

test("a request does not queue behind busy ones while another seller is free", async () => {
  const market = await open([{}, SECOND]);
  const [first] = market.sellers;
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  first.script = () => ({ deltas: say("first"), hold });
  const router = market.router({ mode: "cheapest", queueTimeoutMs: 50 });
  const busy = Array.from({ length: 4 }, () => router.infer(REQUEST).then(read));
  await until(() => first.requests.length === 4, "the first seller's places are taken");
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.equal(router.breaker.stateOf(first.id), "closed", "our own requests kept it busy");
  release();
  assert.deepEqual(await Promise.all(busy), Array(4).fill("first"));
});

test("with nobody else to ask, a request waits for its turn", async () => {
  const market = await open();
  const [seller] = market.sellers;
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  seller.script = () => ({ deltas: say("ok"), hold });
  const router = market.router({ queueTimeoutMs: 20 });
  const replies = Array.from({ length: 5 }, () => router.infer(REQUEST).then(read));
  await until(() => seller.requests.length === 4, "four turns run");
  setTimeout(release, 100);
  assert.deepEqual(await Promise.all(replies), Array(5).fill("ok"));
});

test("giving up a place in the queue leaves the others in order", async () => {
  const market = await open();
  const channels = market.buyerChannels();
  const [seller] = market.sellers;
  const ref = { sellerId: seller.id, sellerAddress: seller.signer.stellarAddress, baseUrl: seller.url };
  const channel: BuyerChannel = await channels.acquire(ref, 1n, 0n);
  for (let i = 0; i < 4; i += 1) await channel.enter();
  const impatient = channel.enter(undefined, 20);
  let entered = false;
  const patient = channel.enter().then(() => (entered = true));
  await assert.rejects(impatient, ChannelBusyError);
  assert.equal(entered, false);
  channel.leave();
  await patient;
  let isIdle = false;
  const idle = channel.idle().then(() => (isIdle = true));
  for (let i = 0; i < 3; i += 1) channel.leave();
  await Promise.resolve();
  assert.equal(isIdle, false);
  channel.leave();
  await idle;
});

// ---------------------------------------------------------------------------
// Memory
// ---------------------------------------------------------------------------

test("a reply cannot be much longer than what was asked for", async () => {
  const kilobyte = "x".repeat(1_024);
  const market = await open([{ script: () => ({ deltas: say(...Array<string>(400).fill(kilobyte)) }) }]);
  const router = market.router();
  let got = 0;
  const reply = await router.infer({ ...REQUEST, maxOutputTokens: 1 });
  await assert.rejects(async () => {
    for await (const event of reply.events) if (event.type === "delta" && "text" in event) got += event.text.length;
  }, /far more than was asked for/);
  assert.ok(got > 200 * 1_024 && got <= 256 * 1_024, String(got));
  // With 8,192 tokens, the same reply is within bounds.
  const long = await market.router().infer({ ...REQUEST, maxOutputTokens: 8_192 });
  assert.equal((await read(long)).length, 400 * 1_024);
});

test("events without content are limited too", async () => {
  const market = await open([{ script: () => ({ deltas: say(...Array<string>(20_000).fill("")) }) }]);
  await assert.rejects(market.router().infer(REQUEST), (err) => {
    assert.match(String(err), /far more than was asked for/);
    return failsWith("all_sellers_failed")(err);
  });
});

test("tool calls are limited by all that they hold", async () => {
  const deltas = Array.from({ length: 1_200 }, (_, index): DeltaEvent => ({
    type: "delta",
    tool_call: { index, id: "i".repeat(256) },
  }));
  const market = await open([{ script: () => ({ deltas }) }]);
  await assert.rejects(read(await market.router().infer(REQUEST)), /far more than was asked for/);
});

test("an event of empty lines has an end", async () => {
  async function* lines(): AsyncGenerator<Uint8Array> {
    yield Buffer.from("data:\n".repeat(20_000));
  }
  await assert.rejects(readSseData(lines()).next(), /too long/);
});
