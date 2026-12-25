/**
 * Data that the indexer, the audit, the scoring and the API share.
 *
 * Types with camelCase fields live in memory and hold stroops as `bigint`. Types with snake_case
 * fields are JSON as it is stored, hashed and served, with stroops as decimal strings. Shares and
 * multipliers in JSON are integers in millionths (`_ppm`), so 1_000_000 is 1.0x or 100%.
 */

import {
  MAX_I128,
  MAX_U64,
  readAddress,
  readDecimal,
  readHex32,
  readInteger,
  readOneOf,
  readRatio,
  readRecord,
  readString,
} from "./json.js";

/** 1.0 in millionths. */
export const ONE_PPM = 1_000_000;

export const VERIFICATION_TIERS = ["community", "tee_e2ee"] as const;
export type VerificationTier = (typeof VERIFICATION_TIERS)[number];

export const OFFERING_STATUSES = ["listed", "pending", "suspended"] as const;
/** `missing` is not a directory's word: a seller that it measured before was no longer on its list. */
export const SAMPLE_STATUSES = [...OFFERING_STATUSES, "missing"] as const;
export type SampleStatus = (typeof SAMPLE_STATUSES)[number];

/** One `ChannelSettled` event of `contracts/starcast-channels`. */
export interface SettledChannelEvent {
  ledger: number;
  ledgerClosedAtUnix: number;
  txHash: string;
  channelIdHex: string;
  buyer: string;
  seller: string;
  seq: bigint;
  spentStroops: bigint;
  sellerPayoutStroops: bigint;
  protocolFeeStroops: bigint;
  usageHashHex: string;
  receiptHashHex: string;
  /** The chain does not say. Set it only from a source that knows which offering was used. */
  verificationTier?: VerificationTier;
}

/** What a directory measured about one offering of a seller. */
export interface SellerQualitySample {
  seller: string;
  /** Null for a sample about the seller as a whole, or from before this was kept. */
  serviceId: string | null;
  timestampUnix: number;
  status: SampleStatus | null;
  /** The probes that the shares below are taken from. Null if the directory does not count them. */
  probesTotal: number | null;
  probesPassed: number | null;
  /** 0 to 1. */
  qualityScore: number;
  /** Share of probes that passed, 0 to 1. */
  passRate: number;
  /** 0 to 1, or null if the directory does not measure it. */
  uptimeRatio: number | null;
  /** A recent probe got an answer that the model on offer would not give, or a forged receipt. */
  fingerprintFailed: boolean;
  verificationTier: VerificationTier;
}

/** A seller's samples of one epoch, taken together. */
export interface SellerQuality {
  samples: number;
  passRatePpm: number;
  qualityScorePpm: number;
  uptimePpm: number | null;
  fingerprintFailed: boolean;
  verificationTier: VerificationTier;
}

export interface UsdcTransfer {
  from: string;
  to: string;
  amountStroops: bigint;
  timestampUnix: number;
  txHash: string;
  /** Horizon's ID of the operation. A transaction has up to 100 of them. */
  operationId: string;
  /** Which balance change of the operation this is. A contract call can make many. */
  changeIndex: number;
}

/** Why a channel earns nothing, for its seller and its buyer alike. */
export type ExclusionReason =
  | "micro_channel_spam"
  | "circular_wash_loop"
  | "direct_transfer_link"
  | "common_funder_link"
  | "transfer_history_too_busy"
  | "unreadable_transfer_history";

/** Why a seller loses the whole epoch. */
export type ForfeitReason = "circular_wash_loop" | "fingerprint_failed" | "quality_below_minimum";

export interface TransferEvidence {
  from: string;
  to: string;
  /** The first transfer from one to the other within the epoch. */
  tx_hash: string;
  /** All that moved from one to the other within the epoch. */
  total_stroops: string;
}

export interface ExcludedChannel {
  channel_id: string;
  tx_hash: string;
  buyer: string;
  seller: string;
  spent_stroops: string;
  protocol_fee_stroops: string;
  reason: ExclusionReason;
}

export interface ExcludedPair {
  buyer: string;
  seller: string;
  reason: Exclude<ExclusionReason, "micro_channel_spam">;
  /** The wallet that funded both. Only for `common_funder_link`. */
  common_funder: string | null;
  evidence: TransferEvidence[];
}

export interface ForfeitedSeller {
  seller: string;
  reason: ForfeitReason;
  /** The buyers at the other end of a wash loop. */
  buyers: string[];
  pass_rate_ppm: number | null;
}

/** What the directory measured about a seller of the epoch, and what that does to its points. */
export interface SellerQualityEntry {
  seller: string;
  /** 0 if the directory never measured this seller. The rest is then null. */
  samples: number;
  pass_rate_ppm: number | null;
  quality_score_ppm: number | null;
  uptime_ppm: number | null;
  fingerprint_failed: boolean;
  verification_tier: VerificationTier | null;
  multiplier_ppm: number;
}

export interface EpochAuditReport {
  report_version: 2;
  epoch_id: string;
  start_unix: number;
  end_unix: number;
  rules: {
    min_channel_stroops: string;
    /** On every hop, a link needs at least this much and at least that share of the pair's volume. */
    min_link_stroops: string;
    min_link_share_bps: number;
    /** The share of the pair's volume from which money sent straight back is a loop and no refund. */
    wash_loop_share_bps: number;
    min_pass_rate_ppm: number;
    exchange_allowlist: string[];
    protocol_addresses: string[];
  };
  /** SHA-256 of the canonical JSON of the epoch's events, in ledger order. */
  events_hash: string;
  /** SHA-256 of the canonical JSON of the transfers that were looked at. */
  transfers_hash: string;
  /** SHA-256 of the canonical JSON of the epoch's quality samples. */
  quality_hash: string;
  /** Contract wallets whose own transfer history could not be read. */
  unreadable_addresses: string[];
  /** Wallets with too many payments to read. Only what others report about them was looked at. */
  too_busy_addresses: string[];
  /** Every seller of the epoch, by address. */
  seller_quality: SellerQualityEntry[];
  forfeited_sellers: ForfeitedSeller[];
  excluded_pairs: ExcludedPair[];
  excluded_channels: ExcludedChannel[];
  summary: AuditSummary;
}

export interface AuditSummary {
  channels: number;
  buyers: number;
  sellers: number;
  spent_stroops: string;
  protocol_fee_stroops: string;
  excluded_channels: number;
  excluded_pairs: number;
  forfeited_sellers: number;
  /** Fees of the channels that were not excluded. */
  qualifying_protocol_fee_stroops: string;
}

export interface EpochAudit {
  report: EpochAuditReport;
  /** SHA-256 of the canonical JSON of `report`. */
  auditHashHex: string;
}

export interface SellerScore {
  address: string;
  points: number;
  /** Counts and fees leave out excluded channels. */
  channels: number;
  distinct_buyers: number;
  /** As many buyers paying the same would be as spread out as these are. In millionths. */
  effective_buyers_ppm: number;
  protocol_fee_stroops: string;
  /** What is left of the fees after the cap per buyer. */
  credited_fee_stroops: string;
  quality_multiplier_ppm: number;
  diversity_multiplier_ppm: number;
  tier_bonus_ppm: number;
  forfeited: boolean;
  forfeit_reasons: ForfeitReason[];
}

export interface BuyerScore {
  address: string;
  points: number;
  channels: number;
  distinct_sellers: number;
  protocol_fee_stroops: string;
  multiplier_ppm: number;
}

export interface EpochScores {
  /** Best first. */
  sellers: SellerScore[];
  buyers: BuyerScore[];
}

/** What keeps an epoch that is over from being finalized. */
export type FinalizationBlockedReason =
  /** Settlements may be missing. Only an operator can let it pass. */
  | "history_incomplete"
  /** The directory is configured but measured nothing. Only an operator can let it pass. */
  | "no_quality_samples"
  | "horizon_unavailable"
  | "horizon_wrong_network"
  /** Horizon has not seen the whole epoch yet. */
  | "horizon_behind"
  | "audit_failed";

export interface EpochSummary {
  epoch_id: string;
  start_unix: number;
  end_unix: number;
  /**
   * `active` until the epoch is over and settled, and `provisional` while something still keeps it
   * from being finalized. Both can change. `finalized` never does.
   */
  status: "active" | "provisional" | "finalized";
  /** Set while the status is `provisional`. */
  finalization_blocked_reason: FinalizationBlockedReason | null;
  /** False if the indexer started after the epoch did, so that early channels may be missing. */
  history_complete: boolean;
  computed_at_unix: number;
  audit_hash: string;
  summary: AuditSummary & { seller_points: number; buyer_points: number };
}

export type EpochRecord = EpochSummary & EpochScores;

// ---------------------------------------------------------------------------
// JSON forms of the in-memory types
// ---------------------------------------------------------------------------

export function settledEventToJson(event: SettledChannelEvent) {
  return {
    ledger: event.ledger,
    ledger_closed_at_unix: event.ledgerClosedAtUnix,
    tx_hash: event.txHash,
    channel_id: event.channelIdHex,
    buyer: event.buyer,
    seller: event.seller,
    seq: event.seq.toString(),
    spent_stroops: event.spentStroops.toString(),
    seller_payout_stroops: event.sellerPayoutStroops.toString(),
    protocol_fee_stroops: event.protocolFeeStroops.toString(),
    usage_hash: event.usageHashHex,
    receipt_hash: event.receiptHashHex,
    ...(event.verificationTier ? { verification_tier: event.verificationTier } : {}),
  };
}

export function settledEventFromJson(value: unknown): SettledChannelEvent {
  const raw = readRecord(value, "event");
  const stroops = (name: string) => readDecimal(raw[name], `event.${name}`, MAX_I128);
  return {
    ledger: readInteger(raw.ledger, "event.ledger"),
    ledgerClosedAtUnix: readInteger(raw.ledger_closed_at_unix, "event.ledger_closed_at_unix"),
    txHash: readHex32(raw.tx_hash, "event.tx_hash"),
    channelIdHex: readHex32(raw.channel_id, "event.channel_id"),
    buyer: readAddress(raw.buyer, "event.buyer"),
    seller: readAddress(raw.seller, "event.seller"),
    seq: readDecimal(raw.seq, "event.seq", MAX_U64),
    spentStroops: stroops("spent_stroops"),
    sellerPayoutStroops: stroops("seller_payout_stroops"),
    protocolFeeStroops: stroops("protocol_fee_stroops"),
    usageHashHex: readHex32(raw.usage_hash, "event.usage_hash"),
    receiptHashHex: readHex32(raw.receipt_hash, "event.receipt_hash"),
    ...(raw.verification_tier === undefined
      ? {}
      : { verificationTier: readOneOf(raw.verification_tier, "event.verification_tier", VERIFICATION_TIERS) }),
  };
}

export function qualitySampleToJson(sample: SellerQualitySample) {
  return {
    seller: sample.seller,
    service_id: sample.serviceId,
    timestamp_unix: sample.timestampUnix,
    status: sample.status,
    probes_total: sample.probesTotal,
    probes_passed: sample.probesPassed,
    quality_score: sample.qualityScore,
    pass_rate: sample.passRate,
    uptime_ratio: sample.uptimeRatio,
    fingerprint_failed: sample.fingerprintFailed,
    verification_tier: sample.verificationTier,
  };
}

export function qualitySampleFromJson(value: unknown): SellerQualitySample {
  const raw = readRecord(value, "sample");
  // Files from before these fields were kept do not have them.
  const optional = <T>(name: string, read: (value: unknown, label: string) => T): T | null =>
    raw[name] === undefined || raw[name] === null ? null : read(raw[name], `sample.${name}`);
  return {
    seller: readAddress(raw.seller, "sample.seller"),
    serviceId: optional("service_id", readString),
    timestampUnix: readInteger(raw.timestamp_unix, "sample.timestamp_unix"),
    status: optional("status", (status, label) => readOneOf(status, label, SAMPLE_STATUSES)),
    probesTotal: optional("probes_total", readInteger),
    probesPassed: optional("probes_passed", readInteger),
    qualityScore: readRatio(raw.quality_score, "sample.quality_score"),
    passRate: readRatio(raw.pass_rate, "sample.pass_rate"),
    uptimeRatio: optional("uptime_ratio", readRatio),
    fingerprintFailed: raw.fingerprint_failed === true,
    verificationTier: readOneOf(raw.verification_tier, "sample.verification_tier", VERIFICATION_TIERS),
  };
}
