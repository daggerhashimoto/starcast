import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type SellerQuality,
  creditPairFees,
  diversityMultiplierPpm,
  effectiveBuyersPpm,
  pairFeeCap,
  qualityMultiplierPpm,
  summarizeQuality,
} from "../src/index.js";
import { USD, buyers, channel, evaluate, sample, transfer, wallet } from "./helpers.js";

const SELLER = wallet("seller");
const sellTo = (names: string[], seller = SELLER) => names.map((buyer) => channel(buyer, seller));
const fees = (...usd: number[]) => usd.map((amount) => BigInt(amount) * USD);

test("an honest seller with ten buyers gets full points", async () => {
  const { seller, buyer } = await evaluate({ events: sellTo(buyers(10)), samples: [sample(SELLER)] });
  assert.deepEqual(seller(SELLER), {
    address: SELLER,
    // $10 of fees at 10_000 points each.
    points: 100_000,
    channels: 10,
    distinct_buyers: 10,
    effective_buyers_ppm: 10_000_000,
    protocol_fee_stroops: "100000000",
    credited_fee_stroops: "100000000",
    quality_multiplier_ppm: 1_000_000,
    diversity_multiplier_ppm: 1_000_000,
    tier_bonus_ppm: 1_000_000,
    forfeited: false,
    forfeit_reasons: [],
  });
  assert.equal(buyer(buyers(1)[0]!).points, 10_000);
});

test("points follow the fee that was paid, not the volume", async () => {
  const points = async (spentStroops: bigint) =>
    (
      await evaluate({
        events: buyers(10).map((buyer) => channel(buyer, SELLER, { protocolFeeStroops: USD, spentStroops })),
      })
    ).seller(SELLER).points;
  assert.equal(await points(20n * USD), await points(1_000_000n * USD));
});

test("tee_e2ee sellers get 1.25x, if everything they offer is tee_e2ee", async () => {
  const events = sellTo(buyers(10));
  const tee = sample(SELLER, { verificationTier: "tee_e2ee" });
  assert.equal((await evaluate({ events, samples: [tee] })).seller(SELLER).points, 125_000);
  assert.equal((await evaluate({ events, samples: [tee, sample(SELLER)] })).seller(SELLER).points, 100_000);
  // The tier of the channel itself, where it is known, is what counts.
  const known = events.map((event) => ({ ...event, verificationTier: "tee_e2ee" as const }));
  assert.equal((await evaluate({ events: known })).seller(SELLER).points, 125_000);
  assert.equal((await evaluate({ events: [...known.slice(1), events[0]!] })).seller(SELLER).points, 100_000);
});

test("a buyer of two sellers gets 1.5x, and linked sellers do not count", async () => {
  const [alice, second] = [wallet("alice"), wallet("second seller")];
  const events = [channel(alice, SELLER), channel(alice, second)];
  const honest = await evaluate({ events });
  assert.equal(honest.buyer(alice).points, 30_000);
  assert.equal(honest.buyer(alice).distinct_sellers, 2);
  assert.equal((await evaluate({ events: events.slice(1) })).buyer(alice).points, 10_000);
  // Many channels with one seller are still one seller.
  const loyal = [channel(alice, SELLER, { n: 1 }), channel(alice, SELLER, { n: 2 })];
  assert.equal((await evaluate({ events: loyal })).buyer(alice).points, 20_000);

  const linked = await evaluate({ events, transfers: [transfer(alice, second)] });
  assert.equal(linked.buyer(alice).points, 10_000);
  assert.equal(linked.buyer(alice).multiplier_ppm, 1_000_000);
});

test("a seller with a single buyer keeps 3% of the points", async () => {
  const { seller } = await evaluate({
    events: [channel(wallet("mallory"), SELLER, { protocolFeeStroops: 100n * USD })],
  });
  // 15% cap x 0.2 diversity of 1_000_000 points.
  assert.equal(seller(SELLER).credited_fee_stroops, String(15n * USD));
  assert.equal(seller(SELLER).diversity_multiplier_ppm, 200_000);
  assert.equal(seller(SELLER).points, 30_000);
});

test("splitting one buyer's fees over many channels does not get around the cap", async () => {
  const mallory = wallet("mallory");
  const once = await evaluate({ events: [channel(mallory, SELLER, { protocolFeeStroops: 50n * USD })] });
  const split = await evaluate({
    events: Array.from({ length: 50 }, (_, n) => channel(mallory, SELLER, { n })),
  });
  assert.equal(split.seller(SELLER).points, once.seller(SELLER).points);
});

test("one large buyer among ten is at most 15% of what the seller is credited", async () => {
  const whale = channel(wallet("whale"), SELLER, { protocolFeeStroops: 1_000n * USD });
  const { seller } = await evaluate({ events: [...sellTo(buyers(10)), whale] });
  const score = seller(SELLER);
  assert.equal(score.protocol_fee_stroops, String(1_010n * USD));
  // $10 from the honest ten, and c = 15% x ($10 + c), which is $1.7647058, from the large one.
  assert.equal(score.credited_fee_stroops, "117647058");
  const ofWhale = BigInt(score.credited_fee_stroops) - 10n * USD;
  assert.ok(ofWhale * 100n <= 15n * BigInt(score.credited_fee_stroops));
  // One stroop more would be too much.
  assert.ok((ofWhale + 1n) * 100n > 15n * (BigInt(score.credited_fee_stroops) + 1n));
  // (1_010^2) / (1_000^2 + 10): the ten hardly count as buyers next to it.
  assert.equal(score.effective_buyers_ppm, 1_020_089);
  assert.ok(score.points < 100_000, `${score.points}`);
});

test("49 tiny buyers do not make one large buyer look like fifty", async () => {
  const whale = channel(wallet("whale"), SELLER, { protocolFeeStroops: 1_000n * USD });
  // The smallest channels that count: $0.005 spent.
  const dust = buyers(49).map((buyer) => channel(buyer, SELLER, { spentStroops: 50_000n, protocolFeeStroops: 1_250n }));
  const alone = (await evaluate({ events: [whale] })).seller(SELLER);
  const padded = (await evaluate({ events: [whale, ...dust] })).seller(SELLER);
  assert.equal(padded.distinct_buyers, 50);
  assert.equal(padded.effective_buyers_ppm, 1_000_012);
  assert.ok(padded.diversity_multiplier_ppm < 200_100, `${padded.diversity_multiplier_ppm}`);
  assert.ok(padded.points < alone.points);
});

test("the cap per buyer", () => {
  const credited = (...usd: number[]) => creditPairFees(fees(...usd));
  assert.equal(credited(), 0n);
  assert.equal(credited(100), 15n * USD);
  assert.equal(credited(50, 50), 30n * USD);
  assert.equal(credited(...Array<number>(6).fill(10)), 54n * USD);
  assert.equal(credited(...Array<number>(7).fill(10)), 70n * USD);
  assert.equal(creditPairFees([1n]), 0n);
  // Buyers who paid nothing do not lift a seller over the seven.
  assert.equal(credited(100, 0, 0, 0, 0, 0, 0), 15n * USD);
});

test("with seven buyers or more, nobody is more than 15% of the credit, and it is the most that allows", () => {
  let seed = 1n;
  const random = (max: bigint) => {
    seed = (seed * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n) % (1n << 64n);
    return (seed >> 11n) % max;
  };
  for (let round = 0; round < 2_000; round++) {
    // From even fees to ones that differ by a factor of 10^15.
    const pairFees = Array.from({ length: 7 + Number(random(20n)) }, () => 1n + random(10n ** (1n + random(15n))));
    const cap = pairFeeCap(pairFees);
    const credit = creditPairFees(pairFees);
    const creditAt = (c: bigint) => pairFees.reduce((total, fee) => total + (fee < c ? fee : c), 0n);
    assert.ok(cap * 100n <= 15n * credit || pairFees.every((fee) => fee <= cap), `${pairFees}`);
    assert.ok(pairFees.every((fee) => (fee < cap ? fee : cap) * 100n <= 15n * credit), `${pairFees}`);
    if (credit < creditAt(cap + 1n)) assert.ok((cap + 1n) * 100n > 15n * creditAt(cap + 1n), `${pairFees}`);
    assert.equal(pairFeeCap([...pairFees].reverse()), cap);
  }
});

test("another buyer never lowers the credit, except the seventh", () => {
  const grows = (before: number[]) => {
    for (const amount of [0, 1, 1_000]) {
      assert.ok(creditPairFees(fees(...before, amount)) >= creditPairFees(fees(...before)), `${before} + ${amount}`);
    }
  };
  for (let count = 0; count < 6; count++) grows([900, 1, 2, 3, 5].slice(0, count));
  for (let extra = 1; extra < 40; extra++) grows([900, 1, 2, 3, 5, 8, ...Array<number>(extra).fill(1)]);
  // From there on nobody may be more than 15%, which six buyers cannot be without a seventh like them.
  assert.equal(creditPairFees(fees(10, 10, 10, 10, 10, 10)), 54n * USD);
  assert.equal(creditPairFees(fees(10, 10, 10, 10, 10, 10, 1)), 10n * USD);
});

test("effective buyers are as many as would be as spread out if all paid the same", () => {
  assert.equal(effectiveBuyersPpm([]), 0);
  assert.equal(effectiveBuyersPpm([0n, 0n]), 0);
  assert.equal(effectiveBuyersPpm([5n]), 1_000_000);
  for (const count of [2, 7, 10, 50]) {
    assert.equal(effectiveBuyersPpm(Array<bigint>(count).fill(9_007_199_254_740_993n)), count * 1_000_000);
  }
  assert.equal(effectiveBuyersPpm(fees(3, 1)), 1_600_000);
});

test("fees far beyond 2^53 stroops stay exact", () => {
  const huge = 9_007_199_254_740_993n;
  assert.equal(creditPairFees(Array<bigint>(10).fill(huge)), huge * 10n);
});

test("diversity grows from 0.2 to 1.0 at ten buyers and 1.5 at fifty", () => {
  assert.deepEqual([0, 1, 10, 50, 5_000].map(diversityMultiplierPpm), [0, 200_000, 1_000_000, 1_500_000, 1_500_000]);
  assert.equal(diversityMultiplierPpm(2), 440_824);
  assert.equal(diversityMultiplierPpm(25), 1_284_662);
  assert.equal(diversityMultiplierPpm(1.000012), 200_004);
  for (let n = 0; n < 50; n++) {
    assert.ok(Number.isInteger(diversityMultiplierPpm(n)));
    assert.ok(diversityMultiplierPpm(n + 1) > diversityMultiplierPpm(n), `${n}`);
  }
});

test("quality multiplier", () => {
  const measured = (passRatePpm: number, extra: Partial<SellerQuality> = {}) =>
    qualityMultiplierPpm({
      samples: 1,
      passRatePpm,
      qualityScorePpm: 1_000_000,
      uptimePpm: null,
      fingerprintFailed: false,
      verificationTier: "community",
      ...extra,
    });
  assert.equal(measured(0), 0);
  assert.equal(measured(799_999), 0);
  assert.equal(measured(800_000), 200_000);
  assert.equal(measured(875_000), 500_000);
  assert.equal(measured(949_999), 799_996);
  assert.equal(measured(950_000), 1_000_000);
  assert.equal(measured(1_000_000), 1_000_000);
  assert.equal(measured(1_000_000, { fingerprintFailed: true }), 0);
  assert.equal(measured(950_000, { uptimePpm: 1_000_000 }), 1_200_000);
  assert.equal(measured(950_000, { uptimePpm: 500_000 }), 1_000_000);
  assert.equal(measured(950_000, { uptimePpm: 500_000, qualityScorePpm: 500_000 }), 900_000);
  assert.equal(measured(950_000, { uptimePpm: 0 }), 800_000);
});

test("a pass rate below 80% or a wrong model costs the seller the epoch, not the buyers", async () => {
  const events = sellTo(buyers(10));
  for (const [bad, reason] of [
    [sample(SELLER, { passRate: 0.79 }), "quality_below_minimum"],
    [sample(SELLER, { fingerprintFailed: true }), "fingerprint_failed"],
  ] as const) {
    const { seller, buyer } = await evaluate({ events, samples: [bad] });
    assert.equal(seller(SELLER).points, 0);
    assert.deepEqual(seller(SELLER).forfeit_reasons, [reason]);
    assert.equal(buyer(buyers(1)[0]!).points, 10_000);
  }
  const { seller } = await evaluate({ events, samples: [sample(SELLER, { passRate: 0.8 })] });
  assert.equal(seller(SELLER).points, 20_000);
  assert.equal(seller(SELLER).forfeited, false);
});

test("quality is the mean of the epoch, but one wrong model is enough", () => {
  const rates = [1, 1, 1, 1, 0.5].map((passRate) => sample(SELLER, { passRate }));
  assert.equal(summarizeQuality(rates).get(SELLER)!.passRatePpm, 900_000);
  const caught = [sample(SELLER), sample(SELLER, { fingerprintFailed: true }), sample(SELLER)];
  assert.equal(summarizeQuality(caught).get(SELLER)!.fingerprintFailed, true);
  const uptimes = [sample(SELLER, { uptimeRatio: 0.5 }), sample(SELLER), sample(SELLER, { uptimeRatio: 1 })];
  assert.equal(summarizeQuality(uptimes).get(SELLER)!.uptimePpm, 750_000);
});

test("staying out of the directory pays less than being measured in it", async () => {
  const hidden = wallet("hidden seller");
  const events = [...sellTo(buyers(10)), ...sellTo(buyers(10), hidden)];
  const { seller } = await evaluate({ events, samples: [sample(SELLER)] });
  assert.equal(seller(SELLER).points, 100_000);
  assert.equal(seller(hidden).points, 20_000);
  // If the directory measured nobody, that says nothing about anybody.
  assert.equal((await evaluate({ events })).seller(hidden).points, 100_000);
});

test("a channel ID that two versions of the contract share is judged once for each", async () => {
  const buyer = buyers(1)[0]!;
  const old = channel(buyer, SELLER, { spentStroops: 100n, protocolFeeStroops: 2n });
  const current = channel(buyer, SELLER, { n: 1, channelIdHex: old.channelIdHex });
  const { report, buyer: buyerScore } = await evaluate({ events: [old, current] });
  assert.equal(report.excluded_channels.length, 1);
  assert.equal(buyerScore(buyer).points, 10_000);
});

test("scores are ranked by points, then fees, then address", async () => {
  const [low, high] = [wallet("low"), wallet("high")];
  const events = [
    channel(wallet("x"), low),
    channel(wallet("x"), high, { protocolFeeStroops: 2n * USD }),
    channel(wallet("y"), low),
    channel(wallet("z"), low),
  ];
  const { scores } = await evaluate({ events });
  assert.deepEqual(
    scores.buyers.map((score) => score.address),
    [wallet("x"), ...[wallet("y"), wallet("z")].sort()],
  );
  assert.deepEqual(scores.sellers.map((score) => score.address), [low, high]);
});
