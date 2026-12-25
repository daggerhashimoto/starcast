/**
 * Points for one epoch. They follow the protocol fees that were really paid, never the volume.
 *
 *   seller  capped fees x quality x diversity x tier
 *   buyer   fees x (1.5 with two or more sellers, else 1)
 *
 * Everything but the events comes from the audit report, so whoever has the events and a report that
 * matches its hash can work out the same points.
 *
 * Every multiplier is an integer in millionths, and a score is rounded down once, at the end. So
 * the same input gives the same points on every machine.
 */

import { compareText } from "./json.js";
import {
  type BuyerScore,
  type EpochAuditReport,
  type EpochScores,
  ONE_PPM,
  type SellerQualityEntry,
  type SellerScore,
  type SettledChannelEvent,
} from "./types.js";

/** One USD of fees is 10_000 points before multipliers, and 10_000_000 stroops. */
export const FEE_STROOPS_PER_POINT = 1_000n;
export const PAIR_CAP_PERCENT = 15n;
/** The fewest buyers whose capped shares can add up to 100%. */
export const MIN_BUYERS_FOR_FINAL_CAP = 7;
export const TEE_BONUS_PPM = 1_250_000;
export const MULTI_SELLER_BONUS_PPM = 1_500_000;

const ONE = BigInt(ONE_PPM);
const sum = (values: Iterable<bigint>) => [...values].reduce((total, value) => total + value, 0n);

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

/**
 * The most that one buyer can add to a seller's credit.
 *
 * With seven or more paying buyers this is the largest `c` for which c = 15% of sum(min(fee, c)), so
 * nobody makes up more than 15% of what is credited in the end. Rounding `c` down keeps that true.
 *
 * With fewer buyers only c = 0 solves that, as 6 x 15% < 100%. Then the cap is 15% of all fees before
 * the cap, and one buyer can still be most of what is left.
 */
export function pairFeeCap(pairFees: readonly bigint[]): bigint {
  const fees = pairFees.filter((fee) => fee > 0n).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
  let rest = sum(fees);
  if (fees.length < MIN_BUYERS_FOR_FINAL_CAP) return (rest * PAIR_CAP_PERCENT) / 100n;
  // If the cap cuts the k largest fees, then c = 15% x (k x c + rest), so c = 15 x rest / (100 - 15k).
  // It is the right k once the next fee fits under c. The seventh always does.
  for (let k = 0; ; k++) {
    const divisor = 100n - PAIR_CAP_PERCENT * BigInt(k);
    const largest = fees[k]!;
    if (largest * divisor <= PAIR_CAP_PERCENT * rest) return (PAIR_CAP_PERCENT * rest) / divisor;
    rest -= largest;
  }
}

export function creditPairFees(pairFees: readonly bigint[]): bigint {
  const cap = pairFeeCap(pairFees);
  return sum(pairFees.map((fee) => (fee < cap ? fee : cap)));
}

/**
 * How many buyers who all pay the same would be as spread out as these: (sum of fees)^2 / sum of
 * fees^2, in millionths. Ten equal buyers are 10. One large buyer and any number of tiny ones are 1.
 */
export function effectiveBuyersPpm(pairFees: readonly bigint[]): number {
  const squares = sum(pairFees.map((fee) => fee * fee));
  return squares === 0n ? 0 : Number((sum(pairFees) ** 2n * ONE) / squares);
}

/** 0.2 for one effective buyer, 1.0 for ten and 1.5 for fifty or more, logarithmic in between. */
export function diversityMultiplierPpm(buyers: number): number {
  if (buyers <= 0) return 0;
  if (buyers <= 1) return 200_000;
  if (buyers >= 50) return 1_500_000;
  if (buyers >= 10) return ONE_PPM + Math.round((500_000 * Math.log(buyers / 10)) / Math.log(5));
  return 200_000 + Math.round(800_000 * Math.log10(buyers));
}

/** Multiplies first and rounds down once. */
function toPoints(feeStroops: bigint, multipliersPpm: readonly number[]): number {
  const scaled = multipliersPpm.reduce((product, ppm) => product * BigInt(ppm), feeStroops);
  const points = Number(scaled / (FEE_STROOPS_PER_POINT * ONE ** BigInt(multipliersPpm.length)));
  if (!Number.isSafeInteger(points)) throw new RangeError("The fees are too large to score");
  return points;
}

// ---------------------------------------------------------------------------
// Scores
// ---------------------------------------------------------------------------

export interface ScoringInput {
  events: readonly SettledChannelEvent[];
  audit: EpochAuditReport;
}

export function scoreEpoch({ events, audit }: ScoringInput): EpochScores {
  // Two versions of the channels contract can use the same channel ID, but not in one transaction.
  const excluded = new Set(audit.excluded_channels.map((channel) => `${channel.tx_hash}:${channel.channel_id}`));
  const qualifies = (event: SettledChannelEvent) => !excluded.has(`${event.txHash}:${event.channelIdHex}`);
  const quality = new Map(audit.seller_quality.map((entry) => [entry.seller, entry]));

  const sellers = [...groupBy(events, (event) => event.seller)].map(([seller, own]) =>
    scoreSeller(
      seller,
      own.filter(qualifies),
      quality.get(seller)!,
      audit.forfeited_sellers.filter((entry) => entry.seller === seller).map((entry) => entry.reason),
    ),
  );
  const buyers = [...groupBy(events, (event) => event.buyer)].map(([buyer, own]) =>
    scoreBuyer(buyer, own.filter(qualifies)),
  );
  return { sellers: sellers.sort(bestFirst), buyers: buyers.sort(bestFirst) };
}

function scoreSeller(
  address: string,
  events: readonly SettledChannelEvent[],
  quality: SellerQualityEntry,
  forfeitReasons: SellerScore["forfeit_reasons"],
): SellerScore {
  const pairFees = [...groupBy(events, (event) => event.buyer).values()].map(totalFees);
  const credited = creditPairFees(pairFees);
  const isTee =
    events.length > 0 &&
    events.every((event) => (event.verificationTier ?? quality.verification_tier) === "tee_e2ee");
  const qualityPpm = quality.multiplier_ppm;
  const effectivePpm = effectiveBuyersPpm(pairFees);
  const diversityPpm = diversityMultiplierPpm(effectivePpm / ONE_PPM);
  const tierPpm = isTee ? TEE_BONUS_PPM : ONE_PPM;
  const forfeited = forfeitReasons.length > 0;
  return {
    address,
    points: forfeited ? 0 : toPoints(credited, [qualityPpm, diversityPpm, tierPpm]),
    channels: events.length,
    distinct_buyers: pairFees.length,
    effective_buyers_ppm: effectivePpm,
    protocol_fee_stroops: sum(pairFees).toString(),
    credited_fee_stroops: credited.toString(),
    quality_multiplier_ppm: qualityPpm,
    diversity_multiplier_ppm: diversityPpm,
    tier_bonus_ppm: tierPpm,
    forfeited,
    forfeit_reasons: forfeitReasons,
  };
}

function scoreBuyer(address: string, events: readonly SettledChannelEvent[]): BuyerScore {
  const fees = totalFees(events);
  const sellers = new Set(events.map((event) => event.seller)).size;
  const multiplier = sellers >= 2 ? MULTI_SELLER_BONUS_PPM : ONE_PPM;
  return {
    address,
    points: toPoints(fees, [multiplier]),
    channels: events.length,
    distinct_sellers: sellers,
    protocol_fee_stroops: fees.toString(),
    multiplier_ppm: multiplier,
  };
}

function totalFees(events: readonly SettledChannelEvent[]): bigint {
  return sum(events.map((event) => event.protocolFeeStroops));
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

type Ranked = { address: string; points: number; protocol_fee_stroops: string };

function bestFirst(a: Ranked, b: Ranked): number {
  if (a.points !== b.points) return b.points - a.points;
  const difference = BigInt(b.protocol_fee_stroops) - BigInt(a.protocol_fee_stroops);
  return difference === 0n ? compareText(a.address, b.address) : difference > 0n ? 1 : -1;
}
