/** Finding, ranking, paying and replacing sellers, over HTTP against mock sellers. */

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { after, test } from "node:test";
import { BuyerChannels, FileChannelStore, MemoryChannelStore } from "../v2_channel.js";
import {
  type CanonicalInferRequest,
  type SellerCandidate,
  type SignedReceipt,
  signReceipt,
} from "../v2_protocol.js";
import { CircuitBreaker, type RouteRequest, rankCandidates } from "../v2_router.js";
import { Ed25519Signer, ZERO_USAGE, nanodollarsToStroopsCeil } from "../v2_wire.js";
import {
  Market,
  type MockSeller,
  PRICING,
  REQUEST,
  type SellerOptions,
  failsWith,
  read,
  say,
  sleep,
  until,
} from "./market.js";

const markets: Market[] = [];
after(() => Promise.all(markets.map((market) => market.close())));

async function open(deposit?: bigint, sellers?: SellerOptions[]) {
  const market = await Market.open(deposit, sellers);
  markets.push(market);
  return market;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

function candidate(id: string, changes: Partial<SellerCandidate> & { price?: number; tee?: boolean }): SellerCandidate {
  const { price = 1, tee = false, ...rest } = changes;
  return {
    seller_id: id,
    offering: {
      service_id: "m",
      context_length: 1_000,
      verification_tier: tee ? "tee_e2ee" : "community",
      pricing_nusd: { ...PRICING, input: 100 * price, output: 1_000 * price },
    },
    quality_score: null,
    ttft_ms: null,
    tokens_per_sec: null,
    ...rest,
  } as SellerCandidate;
}

test("each mode ranks sellers by what it is named for", () => {
  const cheap = candidate("cheap", { price: 1, ttft_ms: 4_000, tokens_per_sec: 10, quality_score: 0.5 });
  const fast = candidate("fast", { price: 5, ttft_ms: 100, tokens_per_sec: 200, quality_score: 0.9 });
  const middle = candidate("middle", { price: 1.2, ttft_ms: 150, tokens_per_sec: 150, quality_score: 0.95 });
  const tee = candidate("tee", { price: 9, tee: true });
  const all = [tee, fast, middle, cheap];
  const expected = { ...ZERO_USAGE, input_tokens: 100, output_tokens: 500 };
  const ids = (mode: "cheapest" | "fastest" | "balanced" | "tee_only", changes = {}) =>
    rankCandidates(all, { mode, expected, ...changes }).map((c) => c.seller_id);
  assert.deepEqual(ids("cheapest"), ["cheap", "middle", "fast", "tee"]);
  assert.equal(ids("fastest")[0], "fast");
  assert.equal(ids("balanced")[0], "middle");
  assert.deepEqual(ids("tee_only"), ["tee"]);
  assert.deepEqual(ids("cheapest", { maxPriceOutputNusd: 1_200 }), ["cheap", "middle"]);
  assert.deepEqual(ids("cheapest", { maxPriceInputNusd: 99 }), []);
  assert.deepEqual(rankCandidates(all, { mode: "cheapest", expected: { ...expected, input_tokens: 1_001 } }), []);
});

test("an open channel decides between sellers that are equally good", () => {
  const all = [candidate("a", {}), candidate("b", {})];
  const options = { mode: "cheapest" as const, expected: { ...ZERO_USAGE, output_tokens: 10 } };
  assert.equal(rankCandidates(all, options)[0].seller_id, "a");
  assert.equal(rankCandidates(all, { ...options, hasChannel: (id) => id === "b" })[0].seller_id, "b");
});

test("the breaker pauses a seller after two failures, longer each time, and forgets on success", () => {
  let now = 0;
  const breaker = new CircuitBreaker(() => now);
  breaker.recordFailure("s");
  assert.equal(breaker.stateOf("s"), "closed");
  breaker.recordFailure("s");
  assert.equal(breaker.stateOf("s"), "open");
  now = 30_001;
  assert.equal(breaker.stateOf("s"), "closed");
  breaker.recordFailure("s");
  now += 30_001;
  assert.equal(breaker.stateOf("s"), "open", "the third pause lasts a minute");
  breaker.recordSuccess("s");
  assert.equal(breaker.stateOf("s"), "closed");
  breaker.ban("s");
  now += 1e9;
  assert.equal(breaker.stateOf("s"), "banned");
});

// ---------------------------------------------------------------------------
// Paying one seller
// ---------------------------------------------------------------------------

test("the first request opens a channel, and each reply is paid exactly", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
  assert.equal(await read(await router.infer({ ...REQUEST, model: "QWEN" })), "Hello there");
  // 10 in at 200 and 5 out at 1,000 nanodollars: 7,000 a turn.
  await until(() => seller.paidStroops === 140n, "both turns are paid");
  assert.equal(seller.channels.size, 1);
  const [channel] = router.channels.all;
  assert.equal(channel.spentStroops, 140n);
  assert.equal(channel.runningTurns, 0);
  assert.deepEqual(channel.state.turns, []);
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 5_000_000n);
});

test("a direct seller is called at its own address", async () => {
  const market = await open(undefined, [{ mode: "direct" }]);
  assert.equal(await read(await market.router().infer(REQUEST)), "Hello there");
  assert.equal(market.sellers[0].channels.size, 1);
});

test("closing settles for what was signed and frees the rest of the reserve", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  await read(await router.infer(REQUEST));
  const results = await router.channels.closeAll((url) => router.connect(url));
  assert.deepEqual(results.map(({ outcome, spentStroops }) => [outcome, spentStroops]), [["settled", 70n]]);
  assert.equal(router.channels.all.length, 0);
  assert.equal((await market.buyer.getBuyerAccount())?.availableStroops, 100_000_000n - 70n);
  assert.equal(market.ledger.payouts.get(seller.signer.stellarAddress), 69n);
  // The next request starts over with a new channel.
  await read(await router.infer(REQUEST));
  assert.equal(seller.channels.size, 1);
});

test("closing a channel on which nothing was spent frees all of its reserve", async () => {
  const market = await open(undefined, [{ script: () => ({ deltas: say("x"), errorAfter: 0 }) }]);
  const router = market.router();
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 5_000_000n);
  const results = await router.channels.closeAll((url) => router.connect(url));
  assert.deepEqual(results.map(({ outcome, spentStroops }) => [outcome, spentStroops]), [["cancelled", 0n]]);
  assert.equal(router.channels.all.length, 0);
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 0n);
});

test("requests that start together share one channel, four at a time", async () => {
  const market = await open();
  const [seller] = market.sellers;
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  seller.script = () => ({ deltas: say("ok"), hold });
  const router = market.router();
  const replies = Array.from({ length: 6 }, () => router.infer(REQUEST).then(read));
  await until(() => seller.requests.length === 4, "four turns run");
  await sleep(30);
  assert.equal(seller.requests.length, 4);
  release();
  assert.deepEqual(await Promise.all(replies), Array(6).fill("ok"));
  assert.equal(router.channels.all.length, 1);
  await until(() => seller.paidStroops === 420n, "all six are paid");
});

test("the reserve is raised once 80% of it is used, before a request needs it", async () => {
  const market = await open();
  const [seller] = market.sellers;
  // 100 output tokens cost 1,000 stroops, plus 20 for the input.
  seller.script = () => ({ deltas: say("x".repeat(100)), usage: { output_tokens: 100 } });
  const router = market.router({ channels: market.buyerChannels({ reserveStroops: 100_000n }) });
  let turns = 0;
  while (seller.topUps.length === 0) {
    await read(await router.infer(REQUEST));
    turns += 1;
    await Promise.all(router.channels.all.map((c) => c.payments));
    assert.ok(turns < 90, "the top-up came too late");
  }
  assert.equal(turns, Math.ceil(80_000 / 1_020));
  assert.deepEqual(seller.topUps, [200_000n]);
  assert.ok(!seller.calls.some((call) => call.includes("top_up_required")), "no request had to wait for it");
  assert.equal(router.channels.all[0].reservedStroops, 200_000n);
});

test("a request larger than what is left tops up first", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router({ channels: market.buyerChannels({ reserveStroops: 100_000n }) });
  await read(await router.infer(REQUEST));
  await read(await router.infer({ ...REQUEST, maxOutputTokens: 8_192 }));
  assert.equal(seller.topUps.length, 0, "81,920 stroops still fit");
  seller.offering = { ...seller.offering, max_output_tokens: 50_000 };
  await sleep(0);
  const fresh = market.router({ channels: router.channels });
  await read(await fresh.infer({ ...REQUEST, maxOutputTokens: 30_000 }));
  assert.equal(seller.topUps.length, 1);
  assert.ok(seller.topUps[0] >= 300_000n);
});

/** Dear, long replies, so that a few of them use up a reserve. Each costs 900,020 stroops. */
const DEAR: SellerOptions = {
  offering: { pricing_nusd: { ...PRICING, output: 15_000 } },
  script: () => ({ deltas: say("x".repeat(6_000)), usage: { output_tokens: 6_000 } }),
  topUpTakes: () => sleep(60),
};
const LONG: RouteRequest = { ...REQUEST, maxOutputTokens: 8_192 };

test("a conversation outgrows its reserve without two top-ups at once", async () => {
  const market = await open(undefined, [DEAR]);
  const [seller] = market.sellers;
  const router = market.router();
  for (let turn = 1; turn <= 9; turn += 1) {
    assert.equal((await read(await router.infer(LONG))).length, 6_000, `turn ${turn}`);
  }
  await until(() => seller.paidStroops === 9n * 900_020n, "all nine are paid");
  assert.ok(seller.topUps.length > 0);
  assert.deepEqual(seller.calls.filter((call) => !call.endsWith(" 200")), []);
  assert.equal(router.breaker.stateOf(seller.id), "closed");
  assert.equal(router.channels.all.length, 1);
});

for (const [name, reserveStroops] of [
  ["share", 5_000_000n],
  ["each need", 1_300_000n],
] as const) {
  test(`parallel requests that ${name} a top-up wait for the one on its way`, async () => {
    const market = await open(undefined, [DEAR]);
    const [seller] = market.sellers;
    const router = market.router({ channels: market.buyerChannels({ reserveStroops }) });
    await read(await router.infer(LONG));
    const replies = await Promise.all(Array.from({ length: 4 }, () => router.infer(LONG).then(read)));
    assert.deepEqual(replies.map((text) => text.length), Array(4).fill(6_000));
    await until(() => seller.paidStroops === 5n * 900_020n, "all five are paid");
    assert.ok(seller.topUps.length > 0);
    assert.ok(!seller.calls.some((call) => call.includes("overloaded")), seller.calls.join(", "));
    assert.equal(router.breaker.stateOf(seller.id), "closed");
    assert.equal(router.channels.all.length, 1);
  });
}

test("a client that leaves during a top-up blocks nobody, whether it waited or sent it", async () => {
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  const market = await open(undefined, [{ ...DEAR, topUpTakes: () => hold }]);
  const [seller] = market.sellers;
  const router = market.router({ channels: market.buyerChannels({ reserveStroops: 1_300_000n }) });
  await read(await router.infer(LONG));
  const [sold] = seller.channels.values();
  const [first, second] = [new AbortController(), new AbortController()];
  const sending = assert.rejects(router.infer(LONG, first.signal), /first left/);
  await until(() => sold.isToppingUp, "the first request's top-up is on its way");
  const waiting = assert.rejects(router.infer(LONG, second.signal), /second left/);
  await sleep(20);
  second.abort(new Error("second left"));
  await waiting;
  assert.ok(!seller.calls.some((call) => call.includes("overloaded")));
  first.abort(new Error("first left"));
  await sending;
  assert.ok(sold.isToppingUp, "neither had to wait for the seller");
  release();
  await until(() => !sold.isToppingUp, "the seller is done");
  assert.equal((await read(await router.infer(LONG))).length, 6_000);
  assert.equal(router.breaker.stateOf(seller.id), "closed");
});

test("a top-up that could not be signed makes way for the next one", async (t) => {
  const market = await open();
  const [seller] = market.sellers;
  const channels = market.buyerChannels();
  const ref = { sellerId: seller.id, sellerAddress: seller.signer.stellarAddress, baseUrl: seller.url };
  const channel = await channels.acquire(ref, 1n, 0n);
  const fail = async () => {
    throw new Error("no ledger");
  };
  t.mock.method(market.buyer, "signTopUp", fail, { times: 1 });
  const [failed, signed] = await Promise.allSettled([1, 2].map(() => channels.topUpToFit(channel, 6_000_000n)));
  assert.equal(failed.status, "rejected");
  assert.ok(signed.status === "fulfilled" && signed.value && signed.value.newReservedStroops >= 6_000_000n);
  channel.endTopUp(signed.value);
  assert.equal(channel.reservedStroops, signed.value.newReservedStroops);
  assert.equal(channel.toppingUp, null);
});

test("a seller that is busy with a top-up still gets its voucher", async () => {
  const market = await open();
  const [seller] = market.sellers;
  // 45,020 stroops each: the second one takes the channel above 80% of its reserve.
  seller.script = () => ({ deltas: say("x".repeat(4_500)), usage: { output_tokens: 4_500 } });
  const router = market.router({ channels: market.buyerChannels({ reserveStroops: 100_000n }) });
  const request = { ...REQUEST, maxOutputTokens: 4_500 };
  await read(await router.infer(request));
  const [sold] = seller.channels.values();
  sold.isToppingUp = true;
  await read(await router.infer(request));
  await until(() => seller.paidStroops === 90_040n, "both are paid, without another request");
  assert.ok(seller.calls.includes("voucher 429 overloaded"));
  assert.deepEqual(seller.topUps, []);
  sold.isToppingUp = false;
  await read(await router.infer(request));
  assert.equal(seller.topUps.length, 1, "the next request raises the reserve");
});

test("a seller's own minimum is met with a larger reserve", async () => {
  const market = await open(undefined, [{ minReserve: 700_000n }]);
  const router = market.router({ channels: market.buyerChannels({ reserveStroops: 200_000n }) });
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
  assert.equal(router.channels.all.find((c) => c.state.use === "open")?.reservedStroops, 700_000n);
});

test("a deposit that is too small says so and blames no seller", async () => {
  const market = await open(1_000n);
  const router = market.router();
  await assert.rejects(router.infer({ ...REQUEST, maxOutputTokens: 8_000 }), failsWith("insufficient_funds", 402));
  assert.equal(router.breaker.stateOf(market.sellers[0].id), "closed");
  assert.equal(market.sellers[0].calls.length, 0);
  const empty = await open(0n);
  await assert.rejects(empty.router().infer(REQUEST), failsWith("buyer_not_found", 402));
});

test("a bill that never arrived is paid with the next request", async () => {
  const market = await open();
  const [seller] = market.sellers;
  seller.script = (_, n) => (n === 1 ? { deltas: say("a", "b", "c"), dropAfter: 2 } : { deltas: say("fine") });
  const router = market.router();
  await assert.rejects(read(await router.infer(REQUEST)));
  assert.equal(router.channels.all[0].state.turns.length, 1, "the turn is remembered, since it may be billed");
  assert.equal(await read(await router.infer(REQUEST)), "fine");
  assert.ok(seller.calls.includes("infer 402 voucher_required"));
  await until(() => seller.paidStroops === 40n + 70n, "both are paid");
});

test("a client that leaves frees its place, and what it got is still paid", async () => {
  const market = await open();
  const [seller] = market.sellers;
  seller.script = (_, n) => (n === 1 ? { deltas: say(...Array(500).fill("x")), pauseMs: 5 } : { deltas: say("ok") });
  const router = market.router();
  const abort = new AbortController();
  const reply = await router.infer(REQUEST, abort.signal);
  await reply.events.next();
  abort.abort();
  await reply.cancel();
  assert.equal(router.channels.all[0].runningTurns, 0);
  const unread = await router.infer(REQUEST);
  await unread.cancel();
  assert.equal(router.channels.all[0].runningTurns, 0, "a reply that nobody read is let go too");
  assert.equal(router.breaker.stateOf(seller.id), "closed");
});

// ---------------------------------------------------------------------------
// Failover
// ---------------------------------------------------------------------------

/** The first seller is cheaper, so it is asked first. */
async function openPair(first: MockSeller["script"], count = 1) {
  const market = await open(undefined, [
    { script: first },
    ...Array.from({ length: count }, () => ({
      offering: { pricing_nusd: { ...PRICING, input: 400, output: 2_000 } },
      script: () => ({ deltas: say("second") }),
    })),
  ]);
  return { market, router: market.router({ mode: "cheapest" }), first: market.sellers[0], second: market.sellers[1] };
}

for (const [name, script] of [
  ["refuses for overload", { refuse: { status: 429, code: "overloaded" } }],
  ["has an internal error", { refuse: { status: 500, code: "internal_error" } }],
  ["fails before its first token", { deltas: say("x"), errorAfter: 0 }],
  ["drops the connection before its first token", { deltas: say("x"), dropAfter: 0 }],
] as const) {
  test(`the next seller takes over when one ${name}`, async () => {
    const { router, first, second } = await openPair(() => script as ReturnType<MockSeller["script"]>);
    const reply = await router.infer(REQUEST);
    assert.equal(reply.sellerId, second.id);
    assert.equal(await read(reply), "second");
    await read(await router.infer(REQUEST));
    assert.equal(router.breaker.stateOf(first.id), "open");
    const calls = first.calls.length;
    await read(await router.infer(REQUEST));
    assert.equal(first.calls.length, calls, "a paused seller is not asked");
  });
}

test("a seller that is offline is passed over, and is the last resort once paused", async () => {
  const { market, router, first, second } = await openPair(() => ({ deltas: say("first") }));
  await first.close();
  assert.equal(await read(await router.infer(REQUEST)), "second");
  assert.equal(await read(await router.infer(REQUEST)), "second");
  await second.close();
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed", 503));
  assert.equal(market.logs.filter((line) => line.includes("seller_offline")).length >= 3, true);
});

test("a reply that breaks off after its first token is an error, not a second reply", async () => {
  const { router, second } = await openPair(() => ({ deltas: say("a", "b"), errorAfter: 1 }));
  const reply = await router.infer(REQUEST);
  const got: string[] = [];
  await assert.rejects(async () => {
    for await (const event of reply.events) if (event.type === "delta" && "text" in event) got.push(event.text);
  }, /model failed/);
  assert.deepEqual(got, ["a"]);
  assert.equal(second.calls.length, 0);
});

test("a request that two sellers call wrong is not sent to a third", async () => {
  const refuse = () => ({ refuse: { status: 400, code: "invalid_request" } });
  const { market, router, first, second } = await openPair(refuse, 2);
  second.script = refuse;
  const third = market.sellers[2];
  third.script = refuse;
  await assert.rejects(router.infer(REQUEST), failsWith("invalid_request", 400));
  const asked = [first, second, third].map((seller) => seller.calls.length);
  assert.deepEqual(asked.sort(), [0, 1, 1]);
  for (const { id } of market.sellers) assert.equal(router.breaker.stateOf(id), "closed");
});

for (const status of [400, 413]) {
  test(`a seller that answers ${status} to what another one takes is passed over, and it counts against it`, async () => {
    const { router, first, second } = await openPair(() => ({ refuse: { status, code: "invalid_request" } }));
    assert.equal(await read(await router.infer(REQUEST)), "second");
    assert.equal(first.calls.length, 1);
    assert.equal(await read(await router.infer(REQUEST)), "second");
    assert.equal(router.breaker.stateOf(first.id), "open", "two failures pause it");
    assert.equal(router.breaker.stateOf(second.id), "closed");
  });
}

test("a refused request keeps its own error when nobody else can take it", async () => {
  const market = await open(undefined, [{ script: () => ({ refuse: { status: 413, code: "too_long" } }) }]);
  const router = market.router();
  await assert.rejects(router.infer(REQUEST), failsWith("too_long", 413));
  assert.equal(market.sellers[0].calls.length, 1, "a lone seller is not asked twice");
  assert.equal(router.breaker.stateOf(market.sellers[0].id), "closed");
  const pair = await openPair(() => ({ refuse: { status: 400, code: "invalid_request" } }));
  pair.second.script = () => ({ refuse: { status: 500, code: "internal_error" } });
  await assert.rejects(pair.router.infer(REQUEST), failsWith("invalid_request", 400));
});

test("a price that changed is looked up again and paid if it is still the best", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  await read(await router.infer(REQUEST));
  seller.offering = { ...seller.offering, pricing_nusd: { ...PRICING, output: 1_500 } };
  assert.equal(await read(await router.infer(REQUEST)), "Hello there");
  assert.ok(seller.calls.includes("infer 409 price_changed"));
  await until(() => seller.paidStroops === 70n + 95n, "the second turn is paid at the new price");
  assert.equal(router.breaker.stateOf(seller.id), "closed");
});

// ---------------------------------------------------------------------------
// Dishonest sellers and directories
// ---------------------------------------------------------------------------

for (const [name, script, message] of [
  [
    "changes its reply",
    { deltas: say("safe"), tamper: () => say("evil")[0] },
    /changed on its way/,
  ],
  [
    "bills more tokens than were asked for",
    { deltas: say("x".repeat(80)), usage: { output_tokens: 101 } },
    /more output than was asked for/,
  ],
  [
    "bills 100 tokens for one character",
    { deltas: say("x"), usage: { output_tokens: 100 } },
    /bills 100 output tokens for a reply of 1 bytes/,
  ],
  [
    "bills more input than was sent",
    { deltas: say("x"), usage: { input_tokens: 50_000 } },
    /more input than was sent/,
  ],
  [
    "adds to the cost of a turn",
    { deltas: say("x"), bill: (r) => ({ ...r, turn_nusd: "9999", cumulative_nusd: "9999", cumulative_amount_stroops: "100" }) },
    /does not match its token counts/,
  ],
  [
    "adds to the running total",
    { deltas: say("x"), bill: (r) => ({ ...r, cumulative_nusd: "900000", cumulative_amount_stroops: "9000" }) },
    /running total/,
  ],
  [
    "uses another price",
    {
      deltas: say("x"),
      bill: (r) => ({
        ...r,
        pricing_nusd: { ...r.pricing_nusd, output: 5_000 },
        turn_nusd: "27000",
        cumulative_nusd: "27000",
        cumulative_amount_stroops: "270",
      }),
    },
    /other prices/,
  ],
] as [string, ReturnType<MockSeller["script"]>, RegExp][]) {
  test(`nothing is signed for a seller that ${name}`, async () => {
    const market = await open();
    const [seller] = market.sellers;
    seller.script = () => script;
    const router = market.router();
    await assert.rejects(read(await router.infer(REQUEST)), message);
    assert.equal(router.channels.all[0].state.voucher, null);
    assert.equal(router.channels.all[0].state.use, "disputed");
    assert.equal(seller.paidStroops, 0n);
    await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
  });
}

/** A channel with two turns that ran together and broke off, so both bills are still open. */
async function openUnpaidPair() {
  const market = await open();
  const [seller] = market.sellers;
  let release = () => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  seller.script = () => ({ deltas: say("a", "b"), dropAfter: 1, hold });
  const router = market.router();
  const replies = [1, 2].map(() => router.infer(REQUEST).then(read));
  await until(() => seller.requests.length === 2, "both turns run");
  release();
  for (const { status } of await Promise.allSettled(replies)) assert.equal(status, "rejected");
  const [{ receipts }] = seller.channels.values();
  const [channel] = router.channels.all;
  assert.equal(receipts.length, 2);
  assert.equal(channel.state.turns.length, 2);
  /** Has the seller answer the next request with these bills, and the ones after it as usual. */
  const listOnce = (listed: SignedReceipt[]) => {
    let asked = false;
    seller.script = () => {
      if (asked) return { deltas: say("ok") };
      asked = true;
      return { refuse: { status: 402, code: "voucher_required", details: { receipts: listed } } };
    };
  };
  return { market, seller, router, channel, receipts, listOnce };
}

test("a seller that numbers one turn twice, highest first, is not paid for it at all", async () => {
  const { market, seller, router, channel, receipts, listOnce } = await openUnpaidPair();
  const [first, second] = receipts;
  // The same turn once more, with a running total that would fit after the real one.
  const total = BigInt(second.turn_nusd) * 3n;
  const again = signReceipt(seller.signer, {
    ...second,
    seq: "3",
    cumulative_nusd: total.toString(),
    cumulative_amount_stroops: nanodollarsToStroopsCeil(total).toString(),
  });
  listOnce([again, second, first]);
  await assert.rejects(router.infer(REQUEST), failsWith("all_sellers_failed"));
  assert.equal(channel.state.voucher, null);
  assert.equal(channel.spentStroops, 0n);
  assert.ok(market.logs.some((line) => line.includes("(wrong_receipt): The seller sent two receipts for one request")));
  assert.equal(channel.state.use, "disputed");
  assert.equal(router.breaker.stateOf(seller.id), "banned");
});

test("bills of different turns are taken in any order, and a repeated one counts once", async () => {
  const { seller, router, channel, receipts, listOnce } = await openUnpaidPair();
  const [first, second] = receipts;
  listOnce([second, second, first, first]);
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  assert.equal(channel.state.use, "open");
  // Two turns of 10 in and 1 out, and one of 10 in and 5 out.
  await until(() => seller.paidStroops === 30n + 30n + 70n, "each turn is paid once");
});

const UNSIGNED = "00".repeat(64);
for (const [name, forge, message] of [
  ["number zero and no signature", (r) => ({ ...r, seq: "0", sig: UNSIGNED }), /not signed by this seller/],
  ["a paid number and no signature", (r) => ({ ...r, seq: "1", sig: UNSIGNED }), /not signed by this seller/],
  ["a paid number and a good signature", (r, seller) => signReceipt(seller.signer, { ...r, seq: "1" }), /changed on its way/],
  [
    "a paid number and another request's hash",
    (r, seller) => signReceipt(seller.signer, { ...r, seq: "1", request_hash: "ab".repeat(32) }),
    /another request body/,
  ],
] as [string, (receipt: SignedReceipt, seller: MockSeller) => SignedReceipt, RegExp][]) {
  test(`a changed reply is caught when its bill has ${name}`, async () => {
    const market = await open();
    const [seller] = market.sellers;
    const router = market.router();
    await read(await router.infer(REQUEST));
    const [channel] = router.channels.all;
    assert.equal(channel.state.seq, "1");

    seller.script = () => ({
      deltas: say("safe"),
      tamper: () => say("evil")[0],
      forge: (receipt) => forge(receipt, seller),
    });
    const seen: string[] = [];
    const reply = await router.infer(REQUEST);
    await assert.rejects(async () => {
      for await (const event of reply.events) seen.push(event.type);
    }, message);
    assert.ok(!seen.includes("done"), "the reply must not end as if it had been checked");
    assert.equal(channel.state.seq, "1", "nothing more is signed");
    assert.equal(channel.state.use, "disputed");
    assert.equal(router.breaker.stateOf(seller.id), "banned");
  });
}

test("a changed reply is caught even if another request has paid its bill already", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const router = market.router();
  seller.script = (_, n) =>
    n === 1 ? { deltas: say("safe", " reply"), tamper: () => say("evil")[0] } : { deltas: say("ok") };
  const changed = await router.infer(REQUEST);
  await until(() => [...seller.channels.values()].some((c) => c.receipts.length === 1), "the first turn is billed");
  // The seller wants the first bill paid before it takes the second request. Until the first reply
  // has been read to its end, nobody can tell that it was changed.
  assert.equal(await read(await router.infer(REQUEST)), "ok");
  assert.ok(seller.calls.includes("infer 402 voucher_required"));
  const [channel] = router.channels.all;
  assert.equal(channel.state.seq, "2");

  await assert.rejects(read(changed), /changed on its way/);
  assert.equal(channel.state.use, "disputed");
  assert.equal(router.breaker.stateOf(seller.id), "banned");
});

test("a directory cannot change a price, a seller or where the money goes", async () => {
  const market = await open();
  const changes: ((entry: Record<string, any>) => Record<string, unknown>)[] = [
    (e) => ({ ...e, seller_id: "ab".repeat(32) }),
    (e) => ({ ...e, manifest: { ...e.manifest, seller_address: Ed25519Signer.random().stellarAddress } }),
    (e) => ({ ...e, manifest: { ...e.manifest, offerings: [{ ...e.offering, pricing_nusd: { ...PRICING, output: 1 } }] } }),
    (e) => ({ ...e, manifest: { ...e.manifest, issued_at_unix: e.manifest.issued_at_unix + 1 } }),
  ];
  for (const change of changes) {
    market.directory.tamper = change;
    await assert.rejects(market.router().infer(REQUEST), failsWith("model_not_found", 404));
  }
  // The price beside the manifest is only the directory's word, so the signed one counts.
  market.directory.tamper = (e: Record<string, any>) => ({ ...e, offering: { ...e.offering, pricing_nusd: { ...PRICING, output: 1 } } });
  const [found] = await market.router().offerings();
  assert.equal(found.offering.pricing_nusd.output, PRICING.output);
});

test("sellers on local addresses and other chains are left out unless allowed", async () => {
  const market = await open(undefined, [{ mode: "direct" }]);
  const { DirectoryDiscoveryAdapter } = await import("../v2_router.js");
  const strict = market.router({ discovery: new DirectoryDiscoveryAdapter(market.directory.url) });
  assert.deepEqual(await strict.offerings(), []);
  const elsewhere = market.router({ chain: "stellar-mainnet" });
  await assert.rejects(elsewhere.infer(REQUEST), failsWith("model_not_found"));
});

// ---------------------------------------------------------------------------
// Choosing
// ---------------------------------------------------------------------------

test("price limits, tools and tee_only narrow the choice before anything is sent", async () => {
  const market = await open(undefined, [{ offering: { supports_tools: false } }]);
  const router = market.router();
  const tools = [{ name: "f", parameters: {} }];
  await assert.rejects(
    router.infer({ ...REQUEST, prompt: { ...REQUEST.prompt, tools } }),
    failsWith("no_eligible_seller", 503),
  );
  await assert.rejects(router.infer({ ...REQUEST, maxPriceOutputNusd: 999 }), failsWith("no_eligible_seller"));
  await assert.rejects(router.infer({ ...REQUEST, mode: "tee_only" }), failsWith("attestation_unavailable"));
  assert.equal(market.sellers[0].calls.length, 0);
});

test("tee_only uses only sellers whose attestation was checked", async () => {
  const tee = { offering: { verification_tier: "tee_e2ee" as const, tee_attestation_url: "https://tee.example.com" } };
  const market = await open(undefined, [{}, tee, tee]);
  const router = market.router({
    mode: "tee_only",
    verifyAttestation: async (c) => c.seller_id === market.sellers[2].id,
  });
  const reply = await router.infer(REQUEST);
  assert.equal(reply.sellerId, market.sellers[2].id);
  await read(reply);
});

test("a model nobody sells goes to the default model, if there is one", async () => {
  const market = await open();
  const request = { ...REQUEST, model: "claude-opus" };
  await assert.rejects(market.router().infer(request), failsWith("model_not_found", 404));
  const reply = await market.router({ defaultModel: "qwen" }).infer(request);
  assert.equal(reply.serviceId, "qwen3-32b");
  await read(reply);
});

test("known offers outlive a directory that is down", async () => {
  const market = await open(undefined, [{ mode: "direct" }]);
  const router = market.router();
  await read(await router.infer(REQUEST));
  market.directory.isDown = true;
  assert.equal((await router.infer(REQUEST)).serviceId, "qwen3-32b");
  await assert.rejects(market.router().infer(REQUEST), failsWith("directory_unavailable", 503));
});

test("output is limited to what the seller allows", async () => {
  const market = await open();
  await read(await market.router().infer({ ...REQUEST, maxOutputTokens: 1_000_000 }));
  assert.equal(market.sellers[0].requests[0].max_output_tokens, 8_192);
});

// ---------------------------------------------------------------------------
// Restart
// ---------------------------------------------------------------------------

test("a restart goes on with the same channel and pays what was still open", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const store = new MemoryChannelStore();
  const before = market.router({ channels: market.buyerChannels({ store }) });
  await read(await before.infer(REQUEST));
  seller.script = () => ({ deltas: say("a", "b"), dropAfter: 1 });
  await assert.rejects(read(await before.infer(REQUEST)));

  seller.script = () => ({ deltas: say("again") });
  const channels = market.buyerChannels({ store });
  await channels.load();
  assert.equal(channels.all.length, 1);
  assert.equal(await read(await market.router({ channels }).infer(REQUEST)), "again");
  assert.equal(seller.channels.size, 1);
  await until(() => seller.paidStroops === 70n + 30n + 70n, "all three are paid");
});

test("channels that the ledger closed or never saw are dropped on loading", async () => {
  const market = await open();
  const [seller] = market.sellers;
  const store = new MemoryChannelStore();
  const router = market.router({ channels: market.buyerChannels({ store }) });
  await read(await router.infer(REQUEST));
  seller.script = () => ({ refuse: { status: 500, code: "internal_error" } });
  const other = market.buyerChannels({ store: new MemoryChannelStore() });
  await assert.rejects(market.router({ channels: other }).infer(REQUEST));
  assert.equal(other.all.length, 1, "a signed reserve is kept while it could still be used");

  market.ledger.sequence += 17_281;
  await market.buyer.finalizeTimeoutClose(router.channels.all[0].id);
  const reloaded = market.buyerChannels({ store });
  await reloaded.load();
  assert.equal(reloaded.all.length, 0);
});

test("a channel that is about to expire is replaced", async () => {
  const market = await open();
  const store = new MemoryChannelStore();
  const router = market.router({ channels: market.buyerChannels({ store }) });
  await read(await router.infer(REQUEST));
  await Promise.all(router.channels.all.map((c) => c.payments));
  market.ledger.sequence += 17_100;
  const channels = market.buyerChannels({ store });
  await channels.load();
  const [expiring] = channels.all;
  await read(await market.router({ channels }).infer(REQUEST));
  await channels.closings();
  assert.deepEqual(channels.all.map((c) => c.state.use), ["open"]);
  assert.notEqual(channels.all[0], expiring);
  assert.equal(market.ledger.getChannel(expiring.id)?.status, "closed", "settled without a restart");
  assert.equal(market.ledger.payouts.get(market.sellers[0].signer.stellarAddress), 69n);
  assert.equal((await market.buyer.getBuyerAccount())?.lockedStroops, 5_000_000n, "only the new reserve");
  assert.ok(market.logs.some((line) => line.includes(`${expiring.id} was replaced and is settled`)));
});

test("saved channels are private, hold no prompt, and are not ignored when unreadable", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-v2-"));
  const previous = process.env.STARCAST_STATE_DIR;
  process.env.STARCAST_STATE_DIR = dir;
  try {
    const market = await open();
    const store = new FileChannelStore(market.buyer);
    const channels = market.buyerChannels({ store });
    const request = (text: string): RouteRequest => ({
      ...REQUEST,
      prompt: { messages: [{ role: "user", content: [{ type: "text", text }] }] },
    });
    await read(await market.router({ channels }).infer(request("a very private question")));
    await Promise.all(channels.all.map((c) => c.payments));
    const saved = fs.readFileSync(store.filePath, "utf8");
    assert.equal(fs.statSync(store.filePath).mode & 0o777, 0o600);
    assert.ok(!saved.includes("private question"));
    assert.equal(new FileChannelStore(market.buyer).load()[0].acked_seq, "1");
    fs.writeFileSync(store.filePath, "{");
    await assert.rejects(new BuyerChannels({ settlement: market.buyer, store }).load(), /cannot be read/);
  } finally {
    if (previous === undefined) delete process.env.STARCAST_STATE_DIR;
    else process.env.STARCAST_STATE_DIR = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a request is known on disk before it is sent", async () => {
  const market = await open();
  const store = new MemoryChannelStore();
  const [seller] = market.sellers;
  let savedAtArrival: string[] = [];
  seller.script = (request: CanonicalInferRequest) => {
    savedAtArrival = store.load()[0].turns.map((turn) => turn.request_id);
    assert.deepEqual(savedAtArrival, [request.request_id]);
    return { deltas: say("ok") };
  };
  await read(await market.router({ channels: market.buyerChannels({ store }) }).infer(REQUEST));
  assert.equal(savedAtArrival.length, 1);
});
