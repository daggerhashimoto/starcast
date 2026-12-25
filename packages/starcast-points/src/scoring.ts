/**
 * Points for one epoch. They follow the protocol fees that were really paid, never the volume.
 *
 *   seller  capped fees x quality x diversity x tier
 *   buyer   fees x (1.5 with two or more sellers, else 1)
 *
 * Every multiplier is an integer in millionths, and a score is rounded down once, at the end. So
 * the same input gives the same points on every machine.
 */

import { MIN_PASS_RATE_PPM } from "./audit.js";
import { compareText } from "./json.js";
import {
  type BuyerScore,
  type EpochAuditReport,
  type EpochScores,
  ONE_PPM,
  type SellerQuality,
  type SellerQualitySample,
  type SellerScore,
  type SettledChannelEvent,
} from "./types.js";

/** One USD of fees is 10_000 points before multipliers, and 10_000_000 stroops. */
export const FEE_STROOPS_PER_POINT = 1_000n;
export const PAIR_CAP_PERCENT = 15n;
export const TEE_BONUS_PPM = 1_250_000;
export const MULTI_SELLER_BONUS_PPM = 1_500_000;
/** For a seller that the directory never measured, in an epoch in which it measured others. */
export const UNMEASURED_QUALITY_PPM = 200_000;

const ONE = BigInt(ONE_PPM);
const sum = (values: Iterable<bigint>) => [...values].reduce((total, value) => total + value, 0n);
const toPpm = (ratio: number) => Math.round(ratio * ONE_PPM);

// ---------------------------------------------------------------------------
// Quality
// ---------------------------------------------------------------------------

/** Means over the epoch, so that one bad probe does not cost a seller the week. */
export function summarizeQuality(samples: Iterable<SellerQualitySample>): Map<string, SellerQuality> {
  const bySeller = new Map<string, SellerQualitySample[]>();
  for (const sample of samples) {
    const known = bySeller.get(sample.seller);
    if (known) known.push(sample);
    else bySeller.set(sample.seller, [sample]);
  }
  // Summed as integers, so that the order of the samples cannot change the mean.
  const mean = (ratios: number[]) =>
    Math.round(ratios.reduce((total, ratio) => total + toPpm(ratio), 0) / ratios.length);
  return new Map(
    [...bySeller].map(([seller, own]) => {
      const uptimes = own.map((sample) => sample.uptimeRatio).filter((uptime) => uptime !== null);
      return [
        seller,
        {
          samples: own.length,
          passRatePpm: mean(own.map((sample) => sample.passRate)),
          qualityScorePpm: mean(own.map((sample) => sample.qualityScore)),
          uptimePpm: uptimes.length > 0 ? mean(uptimes) : null,
          fingerprintFailed: own.some((sample) => sample.fingerprintFailed),
          // A seller with offerings of both kinds gets no bonus, as the chain does not say which was used.
          verificationTier: own.every((sample) => sample.verificationTier === "tee_e2ee")
            ? "tee_e2ee"
            : "community",
        },
      ];
    }),
  );
}

/**
 *   wrong model, or pass rate below 80%   0
 *   80% to 95%                            0.2 to 0.8, in a straight line
 *   95% and up                            1.0, or 0.8 + 0.4 x quality x uptime once uptime is measured
 */
export function qualityMultiplierPpm(quality: SellerQuality): number {
  const { passRatePpm, qualityScorePpm, uptimePpm, fingerprintFailed } = quality;
  if (fingerprintFailed || passRatePpm < MIN_PASS_RATE_PPM) return 0;
  // 0.6 over a range of 0.15 is a slope of 4.
  if (passRatePpm < 950_000) return 200_000 + (passRatePpm - MIN_PASS_RATE_PPM) * 4;
  if (uptimePpm === null) return ONE_PPM;
  return 800_000 + Math.floor((400_000 * Math.floor((qualityScorePpm * uptimePpm) / ONE_PPM)) / ONE_PPM);
}

/** 0.2 for one buyer, 1.0 for ten and 1.5 for fifty or more, logarithmic in between. */
export function diversityMultiplierPpm(buyers: number): number {
  if (buyers <= 0) return 0;
  if (buyers >= 50) return 1_500_000;
  if (buyers >= 10) return ONE_PPM + Math.round((500_000 * Math.log(buyers / 10)) / Math.log(5));
  return 200_000 + Math.round(800_000 * Math.log10(buyers));
}

// ---------------------------------------------------------------------------
// Fees
// ---------------------------------------------------------------------------

/**
 * Credits each buyer's fees up to 15% of all the seller's qualifying fees, taken before the cap.
 *
 * The other reading, 15% of what is left after the cap, has no solution below seven buyers
 * (6 x 15% < 100%), so small sellers would get nothing at all. This one also means that another
 * buyer never lowers a seller's score.
 *
 * The price is that a buyer who pays most of a seller's fees can still be more than 15% of what
 * remains after the cap, though never more than 15% of the fees.
 */
export function creditPairFees(pairFees: readonly bigint[]): bigint {
  const cap = (sum(pairFees) * PAIR_CAP_PERCENT) / 100n;
  return sum(pairFees.map((fee) => (fee < cap ? fee : cap)));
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
  quality: ReadonlyMap<string, SellerQuality>;
}

export function scoreEpoch({ events, audit, quality }: ScoringInput): EpochScores {
  const excluded = new Set(audit.excluded_channels.map((channel) => channel.channel_id));
  const qualifies = (event: SettledChannelEvent) => !excluded.has(event.channelIdHex);

  const sellers = [...groupBy(events, (event) => event.seller)].map(([seller, own]) =>
    scoreSeller(
      seller,
      own.filter(qualifies),
      quality.get(seller),
      quality.size > 0 ? UNMEASURED_QUALITY_PPM : ONE_PPM,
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
  quality: SellerQuality | undefined,
  unmeasuredPpm: number,
  forfeitReasons: SellerScore["forfeit_reasons"],
): SellerScore {
  const pairFees = [...groupBy(events, (event) => event.buyer).values()].map(totalFees);
  const credited = creditPairFees(pairFees);
  const isTee =
    events.length > 0 &&
    events.every((event) => (event.verificationTier ?? quality?.verificationTier) === "tee_e2ee");
  const qualityPpm = quality ? qualityMultiplierPpm(quality) : unmeasuredPpm;
  const diversityPpm = diversityMultiplierPpm(pairFees.length);
  const tierPpm = isTee ? TEE_BONUS_PPM : ONE_PPM;
  const forfeited = forfeitReasons.length > 0;
  return {
    address,
    points: forfeited ? 0 : toPoints(credited, [qualityPpm, diversityPpm, tierPpm]),
    channels: events.length,
    distinct_buyers: pairFees.length,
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
