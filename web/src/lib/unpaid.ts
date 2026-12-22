/**
 * A reply that broke off and left its final charge unpaid. It is checked only against what this side
 * wrote down before the reply: the host's answers never fill a gap.
 */
import type { MppStreamReceiptEvent, UsageRates } from "../types/soroban";
import {
  declinedReceipt,
  fairCount,
  judgeFinalCharge,
  MISCOUNT,
  type OwnNumbers,
} from "./finalCharge";
import { ContextLengthError, fetchMppReceipt, StreamRejected, ZERO_HASH_32_HEX } from "./mpp";
import { sha256Hex } from "./stellar";
import type { VaultLease } from "./useVault";

/** Written down when a reply agrees to a charge, and dropped once its final voucher is accepted. */
export interface OpenReply {
  /** Empty for a request that got no answer, until a relay names its reply. */
  streamId: string;
  rates: UsageRates;
  price: bigint;
  /** See `sentBytes`. */
  bytes: number;
  maxNewTokens: number;
  /** Signed for before this reply. */
  priorAmount: bigint;
  /** Vault mode only: the contract the lease is on. */
  vaultContractId?: string;
  /** Channel mode only. The index is unknown until the reply starts. */
  priorTokens?: number;
  turnIndex?: number;
  /** The channel deposit or the lease cap. */
  limit: bigint;
  modelSlot: number;
  weightsRoot: string;
  /** The text that has arrived. */
  text: string;
  /** The total of a final voucher signed for it, accepted or not. */
  signed?: bigint;
  /** A later request got no answer either, so the relay may have run that one instead. */
  crowded?: boolean;
}

/** An `OpenReply` as saved outside its tab: numbers only, so any tab of this browser can use them. */
export type LeaseCharge = Omit<OpenReply, "text">;
/** What a lease or a channel may still owe. */
type Charges = Pick<VaultLease, "openCharge" | "asked">;

export const savedCharge = (from: Charges, streamId: string) =>
  [from.openCharge, from.asked].find((c) => c?.streamId === streamId);

/** Changes what is saved about one reply. With no change, drops it. */
export function saveCharge(
  handle: { current(): Charges; save(changes: Charges): unknown },
  streamId: string,
  change?: Partial<LeaseCharge>,
) {
  const { openCharge, asked } = handle.current();
  if (openCharge?.streamId === streamId)
    handle.save({ openCharge: change && { ...openCharge, ...change } });
  if (asked?.streamId === streamId) handle.save({ asked: change && { ...asked, ...change } });
}

/**
 * What stays saved of a request that failed before its reply had an id. `own` says that `saved` is
 * about this request, and not about an earlier one that got no answer either.
 */
export function stillAsked<T extends { crowded?: boolean }>(
  saved: T | undefined,
  own: boolean,
  error: unknown,
  opened: boolean,
): T | undefined {
  // A browser may send a request again by itself when its connection drops. The second copy is
  // then refused over the reply that the first one got, so these numbers are still needed.
  if (error instanceof StreamRejected && error.code === "final_charge_unpaid") return saved;
  // A 409 says no more than a dropped connection does: the first copy may be what keeps the relay
  // busy, and it will be billed.
  const refused = error instanceof StreamRejected && error.status !== 409;
  // Refused outright, or started on terms this app won't take: nothing here to pay for.
  if (opened || refused || error instanceof ContextLengthError) return own ? undefined : saved;
  return own || !saved ? saved : { ...saved, crowded: true };
}

export type CheckedReply =
  /** Sign nothing. `block` when the host is at fault. */
  | { ok: false; reason: string; block: boolean }
  | {
      ok: true;
      /** As it is to be signed for. */
      receipt: MppStreamReceiptEvent;
      tokens: number;
      units: number;
      declined?: string;
      total: bigint;
    };

/** Fetches the reply's receipt and says what to sign for it. `tokens` is what arrived here. */
export async function checkOpenReply(
  workerUrl: string,
  open: OpenReply,
  tokens: number,
  paidBy: { channelId: number } | { vaultId: number; leaseId: number },
  signal?: AbortSignal,
): Promise<CheckedReply> {
  const receipt = await fetchMppReceipt(workerUrl, open.streamId, undefined, signal);
  if (!receipt)
    return { ok: false, reason: "The relay didn’t return that reply’s receipt.", block: false };
  const samePayer =
    "channelId" in paidBy
      ? receipt.channel_id === paidBy.channelId &&
        (open.turnIndex === undefined || receipt.turn_index === open.turnIndex) &&
        receipt.prior_channel_tokens === open.priorTokens
      : receipt.vault_id === paidBy.vaultId && receipt.lease_id === paidBy.leaseId;
  if (
    !samePayer ||
    receipt.model_slot !== open.modelSlot ||
    String(receipt.weights_root).toLowerCase() !== open.weightsRoot.toLowerCase() ||
    receipt.bait_and_switch_tampered ||
    !Array.isArray(receipt.layer_hashes) ||
    receipt.layer_hashes.length !== 0 ||
    !fairCount(receipt, { text: open.text, tokens, maxNewTokens: open.maxNewTokens }) ||
    open.priorAmount + BigInt(receipt.turn_tokens) * open.price > open.limit ||
    !/^[a-f0-9]{64}$/i.test(receipt.trace_root) ||
    receipt.trace_root === ZERO_HASH_32_HEX ||
    receipt.response_hash !== (await sha256Hex(receipt.full_text))
  )
    return { ok: false, reason: MISCOUNT, block: true };
  const own: OwnNumbers = {
    relay: true,
    rates: open.rates,
    price: open.price,
    bytes: open.bytes,
    maxNewTokens: open.maxNewTokens,
    streamed: receipt.turn_tokens,
    priorAmount: open.priorAmount,
    priorTokens: open.priorTokens,
    limit: open.limit,
  };
  // Without a charge, the reply costs what arrived. The totals then come from this side.
  const verdict = receipt.final_charge == null ? undefined : judgeFinalCharge(receipt, own);
  const units = verdict?.pay ? verdict.units : 0;
  return {
    ok: true,
    receipt: verdict?.pay ? receipt : declinedReceipt(receipt, own),
    tokens: receipt.turn_tokens,
    units,
    declined: verdict && !verdict.pay ? verdict.reason : undefined,
    total: open.priorAmount + BigInt(receipt.turn_tokens + units) * open.price,
  };
}
