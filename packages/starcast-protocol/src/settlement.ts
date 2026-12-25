/** What a seller needs from a chain. Nothing above this interface knows about Stellar transactions. */

import type { SettlementChain } from "./manifest.js";
import type { SignedReserveAuth, SignedSpendingAuth, SignedTopUpAuth, WireDomain } from "./wire.js";

export type ChannelStatus = "active" | "close_requested" | "closed";

export interface BuyerAccount {
  buyer: string;
  /** The buyer's current key. It signs each ReserveAuth and TopUpAuth. */
  buyerPkHex: string;
  availableStroops: bigint;
  lockedStroops: bigint;
  activeChannels: number;
  reserveNonceFloor: bigint;
}

export interface ChannelRecord {
  channelIdHex: string;
  buyer: string;
  /** The buyer's key when the channel opened. It signs the channel's vouchers even after a rotation. */
  buyerPkHex: string;
  seller: string;
  reservedStroops: bigint;
  status: ChannelStatus;
  openedLedger: number;
  /** From the next ledger on, anyone may refund the whole reserve to the buyer. */
  expiryLedger: number;
  /** Number of the voucher that was paid out. 0 until then, and for good after a refund. */
  highestSeq: bigint;
  /** When the buyer asked to close. The refund unlocks one close timeout later. */
  closeRequestedLedger: number | null;
}

/** `refunded`: the channel closed before this voucher was paid, so it is worth nothing any more. */
export type CloseOutcome = "settled" | "refunded";

/** What became of a voucher whose channel is closed. */
export function closeOutcome(closed: ChannelRecord, voucherSeq: bigint): CloseOutcome {
  return closed.highestSeq >= voucherSeq ? "settled" : "refunded";
}

export type SettlementErrorCode =
  | "bad_signature"
  | "buyer_not_found"
  | "channel_exists"
  | "channel_expired"
  | "channel_not_found"
  | "channel_not_active"
  | "deadline_passed"
  | "insufficient_available"
  | "invalid_amount"
  | "invalid_ttl"
  | "nonce_too_low"
  | "not_authorized"
  /** The token would not pay the seller, for example without a trustline. Fix that and try again. */
  | "payout_refused"
  | "self_channel"
  /** The chain refused for a reason without its own code. */
  | "rejected"
  /**
   * The chain could not be reached, a transaction's fate is not known, or the contracts are not
   * activated yet. Safe to try again.
   */
  | "unavailable";

export class SettlementError extends Error {
  constructor(
    readonly code: SettlementErrorCode,
    message: string,
    readonly txHash: string | null = null,
  ) {
    super(message);
    this.name = "SettlementError";
  }

  get retryable(): boolean {
    return this.code === "unavailable";
  }
}

export interface Settled<T> {
  value: T;
  /** Null when the ledger already held the result, so nothing was sent. */
  txHash: string | null;
}

/**
 * One seller's view of `starcast-channels`. `openChannel`, `topUpChannel` and `closeChannel` are
 * safe to repeat after an error: each one succeeds if the ledger already shows its result. A channel
 * that was refunded in the meantime is no error for `closeChannel` either, but it says so.
 */
export interface SettlementAdapter {
  readonly chain: SettlementChain;
  readonly domain: WireDomain;
  readonly sellerAddress: string;
  getLedger(): Promise<number>;
  getBuyer(buyer: string): Promise<BuyerAccount | null>;
  getChannel(channelIdHex: string): Promise<ChannelRecord | null>;
  openChannel(reserve: SignedReserveAuth): Promise<Settled<ChannelRecord>>;
  topUpChannel(topUp: SignedTopUpAuth): Promise<Settled<ChannelRecord>>;
  /** Pays the seller the voucher's amount, less the protocol fee, and frees the rest for the buyer. */
  closeChannel(spending: SignedSpendingAuth): Promise<Settled<CloseOutcome>>;
  /** Closes without payment and frees the whole reserve. */
  cancelChannel(channelIdHex: string): Promise<Settled<void>>;
}
