import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MemoryTransferGraphSource,
  type TransferGraphSource,
  type UsdcTransfer,
  canonicalHashHex,
  canonicalJson,
} from "../src/index.js";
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
/** Half of what a buyer spends with the seller below. */
const HALF = 20n * USD;
/** Ten honest buyers and Mallory, who each spent $40 with the seller, of which $1 was the fee. */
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
      evidence: [{ from: MALLORY, to: SELLER, tx_hash: link.txHash, total_stroops: String(5n * USD) }],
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
    direct: [transfer(SELLER, MALLORY, { amountStroops: HALF })],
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
  const { seller } = await evaluate({ events, transfers: [transfer(SELLER, MALLORY, { amountStroops: HALF })] });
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

// --- What counts as a link ------------------------------------------------------

/** Lets any amount link two wallets. */
const NO_MINIMUM = { minLinkStroops: 1n, minLinkShareBps: 0 };

test("dust from a stranger links nobody and costs nobody anything", async () => {
  const stranger = wallet("stranger");
  const vendor = wallet("vendor");
  const attacks = {
    "to the seller and every buyer": [SELLER, ...HONEST].map((to) => transfer(stranger, to, { amountStroops: 1n })),
    "from a wallet that the seller paid": [
      transfer(SELLER, vendor, { amountStroops: 500n * USD }),
      transfer(vendor, HONEST[0]!, { amountStroops: 1n }),
    ],
    "from the seller to a buyer": [transfer(SELLER, HONEST[0]!, { amountStroops: 1n })],
    "from a buyer to the seller": [transfer(HONEST[0]!, SELLER, { amountStroops: 1n })],
  };
  const honest = await evaluate({ events: EVENTS });
  for (const [name, transfers] of Object.entries(attacks)) {
    const { report, scores } = await evaluate({ events: EVENTS, transfers });
    assert.deepEqual(report.excluded_pairs, [], name);
    assert.deepEqual(report.forfeited_sellers, [], name);
    assert.deepEqual(scores, honest.scores, name);
    // It is the minimum that makes the difference.
    const strict = await evaluate({ events: EVENTS, transfers, options: NO_MINIMUM });
    assert.ok(strict.report.excluded_pairs.length > 0, name);
  }
});

test("a link needs $1 and 10% of what the pair settled, on every hop", async () => {
  const reasons = async (feeStroops: bigint, amountStroops: bigint, options = {}) =>
    (
      await evaluate({
        // Fees are 1/40 of the spending.
        events: [channel(MALLORY, SELLER, { protocolFeeStroops: feeStroops })],
        transfers: [transfer(MALLORY, SELLER, { amountStroops })],
        options,
      })
    ).pairReasons();
  const link = ["direct_transfer_link"];
  // $4 spent, so 10% is less than $1.
  assert.deepEqual(await reasons(USD / 10n, USD - 1n), []);
  assert.deepEqual(await reasons(USD / 10n, USD), link);
  // $40 spent, so 10% is $4.
  assert.deepEqual(await reasons(USD, 4n * USD - 1n), []);
  assert.deepEqual(await reasons(USD, 4n * USD), link);
  // 10% of 400_000_001 stroops is a little more than 40_000_000, and is rounded up.
  const odd = (spentStroops: bigint, amountStroops: bigint) =>
    evaluate({
      events: [channel(MALLORY, SELLER, { spentStroops })],
      transfers: [transfer(MALLORY, SELLER, { amountStroops })],
    });
  assert.deepEqual((await odd(400_000_001n, 40_000_000n)).pairReasons(), []);
  assert.deepEqual((await odd(400_000_001n, 40_000_001n)).pairReasons(), link);
  // Both can be changed.
  assert.deepEqual(await reasons(USD, 2n * USD, { minLinkShareBps: 500 }), link);
  assert.deepEqual(await reasons(USD, 2n * USD, { minLinkStroops: 3n * USD, minLinkShareBps: 500 }), []);

  const middle = wallet("middle");
  const chain = async (first: bigint, second: bigint) =>
    (
      await evaluate({
        events: EVENTS,
        transfers: [
          transfer(SELLER, middle, { amountStroops: first }),
          transfer(middle, MALLORY, { amountStroops: second }),
        ],
      })
    ).pairReasons();
  assert.deepEqual(await chain(4n * USD, 4n * USD), ["circular_wash_loop"]);
  assert.deepEqual(await chain(4n * USD, 4n * USD - 1n), []);
  assert.deepEqual(await chain(4n * USD - 1n, 400n * USD), []);
});

test("the share is of everything that the pair settled in the epoch", async () => {
  const events = Array.from({ length: 10 }, (_, n) => channel(MALLORY, SELLER, { n }));
  // $5 is 12.5% of one channel, but 1.25% of the ten.
  assert.deepEqual((await evaluate({ events: events.slice(0, 1), transfers: [transfer(MALLORY, SELLER)] })).pairReasons(), [
    "direct_transfer_link",
  ]);
  assert.deepEqual((await evaluate({ events, transfers: [transfer(MALLORY, SELLER)] })).pairReasons(), []);
});

test("a common funder is found on the path that most money took", async () => {
  const [funder, a] = [wallet("funder"), wallet("a")];
  const dust = transfer(funder, MALLORY, { amountStroops: 1n });
  const detour = [transfer(funder, a), transfer(a, MALLORY)];
  const { report } = await evaluate({ events: EVENTS, transfers: [dust, ...detour, transfer(funder, SELLER)] });
  assert.equal(report.excluded_pairs[0]?.common_funder, funder);
  assert.deepEqual(
    report.excluded_pairs[0]?.evidence.map(({ from, to }) => [from, to]),
    [[funder, a], [a, MALLORY], [funder, SELLER]],
  );
});

test("many small payments add up, also within one transaction", async () => {
  const parts = (extra: (n: number) => object) =>
    Array.from({ length: 100 }, (_, n) =>
      transfer(MALLORY, SELLER, { amountStroops: (9n * USD) / 10n, ...extra(n) }),
    );
  const ways = {
    "a transaction each": parts((n) => ({ txHash: hash(`payment ${n}`) })),
    "an operation each": parts((n) => ({ operationId: String(n) })),
    "one contract call": parts((changeIndex) => ({ changeIndex })),
  };
  for (const [name, transfers] of Object.entries(ways)) {
    // Both ends report each of them, which must not count twice.
    const { report } = await evaluate({ events: EVENTS, transfers: [...transfers, ...transfers] });
    assert.equal(report.excluded_pairs[0]?.reason, "direct_transfer_link", name);
    assert.equal(report.excluded_pairs[0]?.evidence[0]?.total_stroops, String(90n * USD), name);
  }
});

test("a refund costs the pair its points, and not the seller the epoch", async () => {
  const back = (amountStroops: bigint) => transfer(SELLER, MALLORY, { amountStroops });
  const refund = await evaluate({ events: EVENTS, transfers: [back(HALF - 1n)] });
  assert.deepEqual(refund.pairReasons(), ["direct_transfer_link"]);
  assert.deepEqual(refund.report.forfeited_sellers, []);
  assert.equal(refund.buyer(MALLORY).points, 0);
  assert.equal(refund.seller(SELLER).points, 100_000);

  const loop = await evaluate({ events: EVENTS, transfers: [back(HALF)] });
  assert.deepEqual(loop.pairReasons(), ["circular_wash_loop"]);
  assert.equal(loop.seller(SELLER).points, 0);
  // In parts it is still the same money.
  const parts = [back(HALF / 2n), { ...back(HALF / 2n), operationId: "2" }];
  assert.equal((await evaluate({ events: EVENTS, transfers: parts })).seller(SELLER).points, 0);
});

test("a refund does not hide a loop through another wallet", async () => {
  const middle = wallet("middle");
  const { report } = await evaluate({
    events: EVENTS,
    transfers: [transfer(SELLER, MALLORY), transfer(SELLER, middle), transfer(middle, MALLORY)],
  });
  assert.equal(report.excluded_pairs[0]?.reason, "circular_wash_loop");
  assert.equal(report.excluded_pairs[0]?.evidence.length, 2);
  assert.equal(report.forfeited_sellers.length, 1);
});

// --- What cannot be seen ----------------------------------------------------------

/** Like Horizon: it has no list for contract wallets, and gives up on those in `busy`. */
function partialSource(transfers: UsdcTransfer[], busy: string[] = []): TransferGraphSource {
  const memory = new MemoryTransferGraphSource(transfers);
  return {
    getNetworkHealth: () => memory.getNetworkHealth(),
    async getRecentUsdcTransfers(addresses, start, end) {
      const isReadable = (address: string) => address.startsWith("G") && !busy.includes(address);
      const { transfers: found } = await memory.getRecentUsdcTransfers(addresses.filter(isReadable), start, end);
      return {
        transfers: found,
        unreadable: addresses.filter((address) => address.startsWith("C")),
        tooBusy: addresses.filter((address) => busy.includes(address)),
      };
    },
  };
}

test("a pair with a contract wallet earns nothing, as its transfers cannot be read", async () => {
  const smartWallet = contract("smart wallet");
  const events = [...EVENTS, channel(smartWallet, SELLER)];
  const { report, buyer, seller } = await evaluate({ events, source: partialSource([]) });
  const nothing = { common_funder: null, evidence: [] };
  assert.deepEqual(report.excluded_pairs, [
    { buyer: smartWallet, seller: SELLER, reason: "unreadable_transfer_history", ...nothing },
  ]);
  assert.deepEqual(report.unreadable_addresses, [smartWallet]);
  assert.equal(buyer(smartWallet).points, 0);
  // Nobody else pays for it.
  assert.equal(seller(SELLER).distinct_buyers, 11);
  assert.equal(seller(SELLER).forfeited, false);
  assert.equal(buyer(MALLORY).points, 10_000);
  // The same for a seller.
  const shop = contract("shop");
  const sold = await evaluate({ events: [channel(MALLORY, shop)], source: partialSource([]) });
  assert.deepEqual(sold.pairReasons(), ["unreadable_transfer_history"]);
  assert.equal(sold.seller(shop).points, 0);
});

test("a pair that a contract wallet funded earns nothing, unless the contract is known", async () => {
  const vault = contract("private vault");
  const [funder, helper] = [wallet("funder"), wallet("helper")];
  // One wallet is behind both, but only the vault itself could say who filled it.
  const toBuyer = [
    ...[transfer(funder, vault), transfer(vault, MALLORY)],
    ...[transfer(funder, helper), transfer(helper, SELLER)],
  ];
  const hidden = await evaluate({ events: EVENTS, source: partialSource(toBuyer) });
  assert.deepEqual(hidden.pairReasons(), ["unreadable_transfer_history"]);
  assert.deepEqual(hidden.report.excluded_pairs[0]?.evidence.map(({ from, to }) => [from, to]), [[vault, MALLORY]]);
  assert.equal(hidden.buyer(MALLORY).points, 0);
  assert.equal(hidden.seller(SELLER).points, 100_000);

  // Had the funder paid the seller itself, its own history would have been read and named the vault.
  const careless = [transfer(funder, vault), transfer(vault, MALLORY), transfer(funder, SELLER)];
  const found = await evaluate({ events: EVENTS, source: partialSource(careless) });
  assert.deepEqual(found.pairReasons(), ["common_funder_link"]);

  // A seller funded by it is behind the same wall with every buyer.
  const toSeller = await evaluate({ events: EVENTS, source: partialSource([transfer(vault, SELLER)]) });
  assert.equal(toSeller.report.excluded_pairs.length, EVENTS.length);

  const known = [
    { options: { exchangeAllowlist: new Set([vault]) }, transfers: toBuyer },
    { options: {}, transfers: [transfer(DEPOSITS, MALLORY), transfer(DEPOSITS, SELLER)] },
  ];
  for (const { options, transfers } of known) {
    const { report, buyer } = await evaluate({ events: EVENTS, options, source: partialSource(transfers) });
    assert.deepEqual(report.excluded_pairs, []);
    assert.deepEqual(report.unreadable_addresses, []);
    assert.equal(buyer(MALLORY).points, 10_000);
  }
});

test("a contract cannot frame anybody with dust, or by being paid", async () => {
  const stranger = contract("stranger");
  const dust = [SELLER, ...HONEST].map((to) => transfer(stranger, to, { amountStroops: 1n }));
  assert.deepEqual((await evaluate({ events: EVENTS, source: partialSource(dust) })).pairReasons(), []);
  // If any of this went on to a buyer, the buyer's own history would show it.
  const paid = [transfer(SELLER, stranger, { amountStroops: 500n * USD })];
  assert.deepEqual((await evaluate({ events: EVENTS, source: partialSource(paid) })).pairReasons(), []);
});

test("a link that can be seen counts more than what cannot", async () => {
  const [smartWallet, middle] = [contract("smart wallet"), wallet("middle")];
  const transfers = [transfer(SELLER, middle), transfer(middle, smartWallet)];
  const events = [channel(smartWallet, SELLER)];
  const { report } = await evaluate({ events, source: partialSource(transfers) });
  assert.equal(report.excluded_pairs[0]?.reason, "circular_wash_loop");
  assert.equal(report.forfeited_sellers[0]?.reason, "circular_wash_loop");
});

test("a busy wallet next to a pair is noted, and only what it hides is lost", async () => {
  const market = wallet("market maker");
  const one = await evaluate({ events: EVENTS, source: partialSource([transfer(market, MALLORY)], [market]) });
  assert.deepEqual(one.report.excluded_pairs, []);
  assert.deepEqual(one.report.too_busy_addresses, [market]);
  assert.equal(one.buyer(MALLORY).points, 10_000);
  // What the buyer and the seller see themselves still links them.
  const both = [transfer(market, MALLORY), transfer(market, SELLER)];
  const linked = await evaluate({ events: EVENTS, source: partialSource(both, [market]) });
  assert.deepEqual(linked.pairReasons(), ["common_funder_link"]);
});

test("a buyer or seller that is too busy to read loses its own pairs only", async () => {
  const other = wallet("other seller");
  const events = [...EVENTS, channel(MALLORY, other), ...HONEST.map((buyer) => channel(buyer, other))];
  const busyBuyer = await evaluate({ events, source: partialSource([], [MALLORY]) });
  assert.deepEqual(
    busyBuyer.report.excluded_pairs.map(({ buyer, seller, reason }) => ({ buyer, seller, reason })),
    [SELLER, other].sort().map((seller) => ({ buyer: MALLORY, seller, reason: "transfer_history_too_busy" })),
  );
  assert.deepEqual(busyBuyer.report.too_busy_addresses, [MALLORY]);
  assert.equal(busyBuyer.buyer(MALLORY).points, 0);
  assert.equal(busyBuyer.seller(SELLER).points, 100_000);
  assert.equal(busyBuyer.seller(other).points, 100_000);

  const busySeller = await evaluate({ events, source: partialSource([], [other]) });
  assert.equal(busySeller.seller(other).points, 0);
  assert.equal(busySeller.seller(other).forfeited, false);
  assert.equal(busySeller.seller(SELLER).distinct_buyers, 11);
  // They still earned the points for the other seller.
  assert.equal(busySeller.buyer(HONEST[0]!).points, 10_000);
});

// --- Channels, quality and the hash -------------------------------------------------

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
    evaluate({ events: EVENTS, transfers, samples: samples.slice(1) }),
    evaluate({ events: EVENTS, transfers, samples: [...samples, sample(wallet("sold nothing"))] }),
    evaluate({ events: EVENTS, transfers, samples: [{ ...samples[0]!, status: "suspended" }, ...samples.slice(1)] }),
    evaluate({ events: EVENTS.slice(1), transfers, samples }),
    evaluate({ events: EVENTS, transfers: transfers.slice(1), samples }),
    evaluate({ events: EVENTS, transfers, samples, options: { exchangeAllowlist: new Set([funder]) } }),
    evaluate({ events: [{ ...EVENTS[0]!, spentStroops: 1n + EVENTS[0]!.spentStroops }, ...EVENTS.slice(1)], transfers, samples }),
  ];
  for (const other of await Promise.all(changed)) assert.notEqual(other.auditHashHex, first.auditHashHex);
});

test("the report says what the directory measured of every seller, and what it did to the points", async () => {
  const [good, poor, unknown] = [wallet("good"), wallet("poor"), wallet("unknown")];
  const events = [good, poor, unknown].map((seller) => channel(MALLORY, seller));
  const samples = [
    sample(good, { passRate: 0.95, uptimeRatio: 0.5, qualityScore: 0.8 }),
    sample(poor, { passRate: 0.5 }),
    // Sold nothing in this epoch.
    sample(wallet("idle")),
  ];
  const { report, seller } = await evaluate({ events, samples });
  assert.match(report.quality_hash, /^[0-9a-f]{64}$/);
  const entry = { samples: 1, quality_score_ppm: 1_000_000, uptime_ppm: null, fingerprint_failed: false, verification_tier: "community" };
  assert.deepEqual(
    report.seller_quality,
    [
      { ...entry, seller: good, pass_rate_ppm: 950_000, quality_score_ppm: 800_000, uptime_ppm: 500_000, multiplier_ppm: 960_000 },
      { ...entry, seller: poor, pass_rate_ppm: 500_000, multiplier_ppm: 0 },
      { ...entry, seller: unknown, samples: 0, pass_rate_ppm: null, quality_score_ppm: null, verification_tier: null, multiplier_ppm: 200_000 },
    ].sort((a, b) => (a.seller < b.seller ? -1 : 1)),
  );
  for (const { seller: address, multiplier_ppm } of report.seller_quality) {
    assert.equal(seller(address).quality_multiplier_ppm, multiplier_ppm);
  }
  // The hash covers it: other multipliers, another hash.
  assert.notEqual((await evaluate({ events })).auditHashHex, canonicalHashHex(report));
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
