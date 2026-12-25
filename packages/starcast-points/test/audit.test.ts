import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalHashHex, canonicalJson } from "../src/index.js";
import {
  DEPOSITS,
  EPOCH,
  TREASURY,
  USD,
  buyers,
  channel,
  contract,
  evaluate,
  hash,
  sample,
  transfer,
  wallet,
} from "./helpers.js";

const SELLER = wallet("seller");
const MALLORY = wallet("mallory");
const HONEST = buyers(10);
/** Ten honest buyers and Mallory, who each paid the seller $1 in fees. */
const EVENTS = [...HONEST, MALLORY].map((buyer) => channel(buyer, SELLER));

test("wallets without transfers between them are not linked", async () => {
  const { report, seller, buyer } = await evaluate({ events: EVENTS });
  assert.deepEqual(report.excluded_pairs, []);
  assert.deepEqual(report.excluded_channels, []);
  assert.deepEqual(report.forfeited_sellers, []);
  assert.equal(seller(SELLER).distinct_buyers, 11);
  assert.equal(buyer(MALLORY).points, 10_000);
});

test("a buyer who pays the seller directly earns neither of them anything", async () => {
  const link = transfer(MALLORY, SELLER);
  const { report, seller, buyer } = await evaluate({ events: EVENTS, transfers: [link] });
  assert.deepEqual(report.excluded_pairs, [
    {
      buyer: MALLORY,
      seller: SELLER,
      reason: "direct_transfer_link",
      common_funder: null,
      evidence: [{ from: MALLORY, to: SELLER, tx_hash: link.txHash }],
    },
  ]);
  assert.equal(buyer(MALLORY).points, 0);
  // The rest of the seller's customers still count, exactly as if Mallory had never come.
  assert.equal(seller(SELLER).forfeited, false);
  assert.equal(seller(SELLER).points, 100_000);
  assert.equal(buyer(HONEST[0]!).points, 10_000);
});

test("a wallet that funded both excludes the pair, one or two transfers away", async () => {
  const [funder, a, b] = [wallet("funder"), wallet("a"), wallet("b")];
  const paths = {
    "1 and 1": [transfer(funder, MALLORY), transfer(funder, SELLER)],
    "2 and 1": [transfer(funder, a), transfer(a, MALLORY), transfer(funder, SELLER)],
    "1 and 2": [transfer(funder, MALLORY), transfer(funder, b), transfer(b, SELLER)],
    "2 and 2": [transfer(funder, a), transfer(a, MALLORY), transfer(funder, b), transfer(b, SELLER)],
  };
  for (const [name, transfers] of Object.entries(paths)) {
    const { report, seller, buyer } = await evaluate({ events: EVENTS, transfers });
    assert.equal(report.excluded_pairs.length, 1, name);
    const [pair] = report.excluded_pairs;
    assert.equal(pair!.reason, "common_funder_link", name);
    assert.equal(pair!.common_funder, funder, name);
    assert.deepEqual(
      pair!.evidence.map((step) => step.tx_hash).sort(),
      transfers.map((step) => step.txHash).sort(),
      name,
    );
    assert.equal(buyer(MALLORY).points, 0, name);
    assert.equal(seller(SELLER).points, 100_000, name);
    assert.equal(seller(SELLER).forfeited, false, name);
  }
});

test("a funder three transfers away is out of reach", async () => {
  const [funder, a, b] = [wallet("funder"), wallet("a"), wallet("b")];
  const transfers = [transfer(funder, a), transfer(a, b), transfer(b, MALLORY), transfer(funder, SELLER)];
  assert.deepEqual((await evaluate({ events: EVENTS, transfers })).pairReasons(), []);
});

test("a seller whose money comes back through a buyer loses the whole epoch", async () => {
  const middle = wallet("middle");
  const loops = {
    direct: [transfer(SELLER, MALLORY)],
    "through one wallet": [transfer(SELLER, middle), transfer(middle, MALLORY)],
    "paid back later": [
      transfer(middle, MALLORY),
      transfer(SELLER, middle, { timestampUnix: EPOCH.endUnix }),
    ],
  };
  for (const [name, transfers] of Object.entries(loops)) {
    const { report, seller, buyer, pairReasons } = await evaluate({ events: EVENTS, transfers });
    assert.deepEqual(pairReasons(), ["circular_wash_loop"], name);
    assert.deepEqual(
      report.forfeited_sellers,
      [{ seller: SELLER, reason: "circular_wash_loop", buyers: [MALLORY], pass_rate_ppm: null }],
      name,
    );
    assert.equal(seller(SELLER).points, 0, name);
    assert.equal(seller(SELLER).forfeited, true, name);
    assert.deepEqual(seller(SELLER).forfeit_reasons, ["circular_wash_loop"], name);
    assert.equal(buyer(MALLORY).points, 0, name);
    // Ten strangers paid real fees and had no part in it.
    assert.equal(buyer(HONEST[0]!).points, 10_000, name);
  }
});

test("a loop needs a settled channel to close it, and at most one wallet in between", async () => {
  const [a, b, stranger] = [wallet("a"), wallet("b"), wallet("stranger")];
  const { pairReasons, seller } = await evaluate({
    events: EVENTS,
    transfers: [
      transfer(SELLER, a),
      transfer(a, b),
      transfer(b, MALLORY),
      // The stranger never bought anything.
      transfer(SELLER, stranger),
    ],
  });
  assert.deepEqual(pairReasons(), []);
  assert.equal(seller(SELLER).forfeited, false);
});

test("a loop costs only its own seller the epoch", async () => {
  const other = wallet("other seller");
  const events = [...EVENTS, ...HONEST.map((buyer) => channel(buyer, other))];
  const { seller } = await evaluate({ events, transfers: [transfer(SELLER, MALLORY)] });
  assert.equal(seller(SELLER).points, 0);
  assert.equal(seller(other).points, 100_000);
});

test("an exchange on the allowlist links nobody", async () => {
  const [exchange, a, b] = [wallet("exchange"), wallet("a"), wallet("b")];
  const options = { exchangeAllowlist: new Set([exchange]) };
  const cases = {
    "withdrawals by both": [transfer(exchange, MALLORY), transfer(exchange, SELLER)],
    "withdrawals through wallets of their own": [
      transfer(exchange, a),
      transfer(a, MALLORY),
      transfer(exchange, b),
      transfer(b, SELLER),
    ],
    "the seller deposits and the buyer withdraws": [transfer(SELLER, exchange), transfer(exchange, MALLORY)],
    "somebody else funds the exchange": [
      transfer(wallet("market maker"), exchange),
      transfer(exchange, MALLORY),
      transfer(exchange, SELLER),
    ],
  };
  for (const [name, transfers] of Object.entries(cases)) {
    const honest = await evaluate({ events: EVENTS, transfers, options });
    assert.deepEqual(honest.pairReasons(), [], name);
    assert.deepEqual(honest.report.forfeited_sellers, [], name);
    // The same transfers do link the two if the wallet in the middle is not a known exchange.
    assert.equal((await evaluate({ events: EVENTS, transfers })).pairReasons().length, 1, name);
  }
});

test("an exchange on the allowlist does not hide a private wallet", async () => {
  const [exchange, funder] = [wallet("exchange"), wallet("funder")];
  const { report } = await evaluate({
    events: EVENTS,
    transfers: [
      transfer(exchange, MALLORY),
      transfer(exchange, SELLER),
      transfer(exchange, funder),
      transfer(funder, MALLORY),
      transfer(funder, SELLER),
    ],
    options: { exchangeAllowlist: new Set([exchange]) },
  });
  assert.equal(report.excluded_pairs[0]?.common_funder, funder);
});

test("payments by the protocol itself link nobody", async () => {
  const { pairReasons, seller } = await evaluate({
    events: EVENTS,
    transfers: [
      transfer(MALLORY, DEPOSITS),
      transfer(DEPOSITS, SELLER),
      transfer(DEPOSITS, MALLORY),
      transfer(DEPOSITS, TREASURY),
      transfer(TREASURY, SELLER),
      transfer(TREASURY, MALLORY),
      transfer(SELLER, TREASURY),
    ],
  });
  assert.deepEqual(pairReasons(), []);
  assert.equal(seller(SELLER).forfeited, false);
});

test("only transfers of the same epoch count, to the second", async () => {
  const at = async (timestampUnix: number) =>
    (await evaluate({ events: EVENTS, transfers: [transfer(MALLORY, SELLER, { timestampUnix })] })).pairReasons();
  assert.deepEqual(await at(EPOCH.startUnix - 1), []);
  assert.deepEqual(await at(EPOCH.startUnix), ["direct_transfer_link"]);
  assert.deepEqual(await at(EPOCH.endUnix), ["direct_transfer_link"]);
  assert.deepEqual(await at(EPOCH.endUnix + 1), []);
});

test("a minimum for links ignores dust, but not dust that adds up", async () => {
  const dust = (n: number) => transfer(MALLORY, SELLER, { amountStroops: 20_000n, txHash: hash(`dust ${n}`) });
  const options = { minLinkStroops: 50_000n };
  const reasons = async (transfers: ReturnType<typeof dust>[], extra = {}) =>
    (await evaluate({ events: EVENTS, transfers, options: extra })).pairReasons();
  assert.deepEqual(await reasons([dust(1)]), ["direct_transfer_link"]);
  assert.deepEqual(await reasons([dust(1), dust(2)], options), []);
  assert.deepEqual(await reasons([dust(1), dust(2), dust(3)], options), ["direct_transfer_link"]);
});

test("a channel below $0.005 scores nothing and adds no buyer", async () => {
  const [small, enough] = [wallet("small"), wallet("enough")];
  const { report, seller, buyer } = await evaluate({
    events: [
      channel(small, SELLER, { spentStroops: 49_999n, protocolFeeStroops: 1_249n }),
      channel(enough, SELLER, { spentStroops: 50_000n, protocolFeeStroops: 1_250n }),
    ],
  });
  assert.deepEqual(
    report.excluded_channels.map(({ buyer: who, reason }) => ({ who, reason })),
    [{ who: small, reason: "micro_channel_spam" }],
  );
  assert.equal(buyer(small).points, 0);
  assert.equal(buyer(enough).points, 1);
  assert.equal(seller(SELLER).distinct_buyers, 1);
  assert.equal(seller(SELLER).protocol_fee_stroops, "1250");
});

test("a thousand micro channels do not add up to anything", async () => {
  const events = buyers(100).flatMap((buyer) =>
    Array.from({ length: 10 }, (_, n) => channel(buyer, SELLER, { n, spentStroops: 49_999n, protocolFeeStroops: 1_249n })),
  );
  const { report, scores } = await evaluate({ events });
  assert.equal(report.summary.excluded_channels, 1_000);
  assert.equal(report.summary.qualifying_protocol_fee_stroops, "0");
  assert.ok([...scores.sellers, ...scores.buyers].every((score) => score.points === 0));
});

test("quality forfeits are part of the report", async () => {
  const [poor, fake] = [wallet("poor"), wallet("fake")];
  const { report } = await evaluate({
    events: [channel(MALLORY, poor), channel(MALLORY, fake)],
    samples: [
      sample(poor, { passRate: 0.79 }),
      sample(fake, { fingerprintFailed: true }),
      // Sold nothing in this epoch.
      sample(wallet("idle"), { passRate: 0 }),
    ],
  });
  const byReason = Object.fromEntries(report.forfeited_sellers.map((entry) => [entry.reason, entry]));
  assert.deepEqual(byReason, {
    quality_below_minimum: { seller: poor, reason: "quality_below_minimum", buyers: [], pass_rate_ppm: 790_000 },
    fingerprint_failed: { seller: fake, reason: "fingerprint_failed", buyers: [], pass_rate_ppm: 1_000_000 },
  });
});

test("the hash depends on the facts and not on their order", async () => {
  const funder = wallet("funder");
  const transfers = [
    transfer(funder, SELLER),
    transfer(funder, MALLORY),
    transfer(HONEST[0]!, SELLER),
    // The same funder again, and a second wallet that would do as evidence too.
    transfer(funder, MALLORY, { txHash: hash("again"), timestampUnix: EPOCH.endUnix }),
    transfer(wallet("funder 2"), SELLER),
    transfer(wallet("funder 2"), MALLORY),
  ];
  const samples = [sample(SELLER, { passRate: 0.97 }), sample(SELLER, { passRate: 0.91 }), sample(SELLER, { passRate: 0.33 })];
  const first = await evaluate({ events: EVENTS, transfers, samples });
  const second = await evaluate({
    events: [...EVENTS].reverse(),
    // Both ends report a transfer, so it can come in twice.
    transfers: [...[...transfers].reverse(), ...transfers],
    samples: [...samples].reverse(),
  });
  assert.deepEqual(second.report, first.report);
  assert.equal(second.auditHashHex, first.auditHashHex);
  assert.deepEqual(second.scores, first.scores);

  assert.match(first.auditHashHex, /^[0-9a-f]{64}$/);
  assert.equal(first.auditHashHex, hash(canonicalJson(JSON.parse(JSON.stringify(first.report)))));
  assert.equal(first.auditHashHex, canonicalHashHex(first.report));

  const changed = [
    evaluate({ events: EVENTS.slice(1), transfers, samples }),
    evaluate({ events: EVENTS, transfers: transfers.slice(1), samples }),
    evaluate({ events: EVENTS, transfers, samples, options: { exchangeAllowlist: new Set([funder]) } }),
    evaluate({ events: [{ ...EVENTS[0]!, spentStroops: 1n + EVENTS[0]!.spentStroops }, ...EVENTS.slice(1)], transfers, samples }),
  ];
  for (const other of await Promise.all(changed)) assert.notEqual(other.auditHashHex, first.auditHashHex);
});

test("canonical JSON sorts keys and refuses what languages print differently", () => {
  assert.equal(canonicalJson({ b: [1, "x", null], a: { d: true, c: undefined } }), '{"a":{"d":true},"b":[1,"x",null]}');
  assert.throws(() => canonicalJson({ a: 0.5 }), TypeError);
  assert.throws(() => canonicalJson({ a: 1n }), TypeError);
});

test("a contract wallet is linked through the accounts around it", async () => {
  const smartWallet = contract("smart wallet");
  const middle = wallet("middle");
  const { report } = await evaluate({
    events: [channel(smartWallet, SELLER, { protocolFeeStroops: USD })],
    transfers: [transfer(SELLER, middle), transfer(middle, smartWallet)],
  });
  assert.equal(report.forfeited_sellers[0]?.reason, "circular_wash_loop");
});
