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
  /** The text that has arrived. */
  text: string;
  /** The total of a final voucher signed for it, accepted or not. */
  signed?: bigint;
  /** Earlier requests that got no answer either. The relay may have run one of those instead. */
  rivals?: LeaseCharge[];
}

/** An `OpenReply` as saved outside its tab: numbers only, so any tab of this browser can use them. */
export type LeaseCharge = Omit<OpenReply, "text">;
/** What a lease or a channel may still owe. */
type Charges = Pick<VaultLease, "openCharge" | "asked">;

/** The requests without an answer, latest first. */
function each(asked?: LeaseCharge): LeaseCharge[] {
  if (!asked) return [];
  const { rivals = [], ...latest } = asked;
  return [latest, ...rivals];
}
const together = ([latest, ...rivals]: LeaseCharge[]): LeaseCharge | undefined =>
  rivals.length ? { ...latest, rivals } : latest;

/** What is saved about one reply. It may be to any of several requests. */
export const savedCharge = ({ openCharge, asked }: Charges, streamId: string) =>
  openCharge?.streamId === streamId
    ? openCharge
    : together(each(asked).filter((c) => c.streamId === streamId));

/** The replies that may be owed. An empty id stands for one that no relay has named yet. */
export const openIds = ({ openCharge, asked }: Charges) => [
  ...new Set([...each(openCharge), ...each(asked)].map((c) => c.streamId)),
];

/** The relay has said which reply is owed. It is to one of the requests without an answer. */
export const named = (asked: LeaseCharge, streamId: string) =>
  together(each(asked).map((c) => (c.streamId ? c : { ...c, streamId })))!;

/** Changes what is saved about one reply. With no change, drops it. */
export function saveCharge(
  handle: { current(): Charges; save(changes: Charges): unknown },
  streamId: string,
  change?: Partial<LeaseCharge>,
) {
  const { openCharge, asked } = handle.current();
  if (openCharge?.streamId === streamId)
    handle.save({ openCharge: change && { ...openCharge, ...change } });
  if (!each(asked).some((c) => c.streamId === streamId)) return;
  const rest = each(asked).flatMap((c) =>
    c.streamId !== streamId ? [c] : change ? [{ ...c, ...change }] : [],
  );
  handle.save({ asked: together(rest) });
}

const facts = (numbers: LeaseCharge) =>
  JSON.stringify(numbers, (_, v) => (typeof v === "bigint" ? String(v) : v));

/** A request's numbers next to those of `earlier` ones without an answer: any of them may have run. */
export function withEarlier<T extends LeaseCharge>(numbers: T, earlier?: LeaseCharge): T {
  // Sending the same message again adds nothing.
  const rivals = each(earlier).filter((c) => facts(c) !== facts(numbers));
  return rivals.length ? { ...numbers, rivals } : numbers;
}

/**
 * What stays saved once a request has failed before its reply had an id: `asked`, which includes that
 * request, or only what was saved `earlier`. `knows` tells whether a reply's id is known here.
 */
export function stillAsked<T>(
  asked: T,
  earlier: T | undefined,
  error: unknown,
  opened: boolean,
  knows: (streamId: string) => boolean,
): T | undefined {
  // Started on terms this app won't take, or turned down as too long: nothing here to pay for.
  if (opened || error instanceof ContextLengthError) return earlier;
  if (!(error instanceof StreamRejected)) return asked;
  // A browser may send a request again by itself when its connection drops. The second copy is
  // then refused over the reply that the first one got, whose id is news here, or because that one
  // keeps the relay busy. And a tunnel's own error doesn't say whether the request arrived.
  const owed = error.unpaid?.streamId;
  const mayHaveRun =
    error.code === "final_charge_unpaid"
      ? !owed || !knows(owed)
      : error.status === 409 || error.status >= 500;
  return mayHaveRun ? asked : earlier;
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
      /** The numbers it was checked against. */
      open: OpenReply;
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
  const textHash = await sha256Hex(String(receipt.full_text));
  const checks = each(open).map((asked) =>
    judge(receipt, textHash, { ...asked, text: open.text }, tokens, paidBy),
  );
  // One of these requests ran, and an honest bill fits it. A bill that fits none is wrong.
  return checks.find((c) => c.ok && !c.declined) ?? checks[checks.length - 1];
}

function judge(
  receipt: MppStreamReceiptEvent,
  textHash: string,
  open: OpenReply,
  tokens: number,
  paidBy: { channelId: number } | { vaultId: number; leaseId: number },
): CheckedReply {
  const samePayer =
    "channelId" in paidBy
      ? receipt.channel_id === paidBy.channelId &&
        (open.turnIndex === undefined || receipt.turn_index === open.turnIndex) &&
        receipt.prior_channel_tokens === open.priorTokens
      : receipt.vault_id === paidBy.vaultId && receipt.lease_id === paidBy.leaseId;
  if (
    !samePayer ||
    receipt.model_slot !== open.modelSlot ||
    receipt.bait_and_switch_tampered ||
    !Array.isArray(receipt.layer_hashes) ||
    receipt.layer_hashes.length !== 0 ||
    !fairCount(receipt, { text: open.text, tokens, maxNewTokens: open.maxNewTokens }) ||
    open.priorAmount + BigInt(receipt.turn_tokens) * open.price > open.limit ||
    !/^[a-f0-9]{64}$/i.test(receipt.trace_root) ||
    receipt.trace_root === ZERO_HASH_32_HEX ||
    receipt.response_hash !== textHash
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
    open,
  };
}
