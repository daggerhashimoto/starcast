/**
 * What buyers and sellers say to each other: one inference request, its event stream, the signature
 * on each request, the seller's receipts, and the answers to payments.
 */

import { MAX_I128, MAX_U64, canonicalHashHex, canonicalJson, concat, hmacSha256Hex, sha256, sha256Hex, hexToBytes } from "./bytes.js";
import { type MessageSigner, verifyEd25519 } from "./ed25519.js";
import { type PricingNusd, type Usage, readPricing, readUsage } from "./metering.js";
import {
  type JsonRecord,
  ValidationError,
  optional,
  readBoolean,
  readDecimal,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
  readText,
} from "./validate.js";

// ---------------------------------------------------------------------------
// Inference request
// ---------------------------------------------------------------------------

/** The kinds of content that the web app sends. Sellers know more, such as images and tool calls. */
export type ContentBlock = { type: "text"; text: string } | { type: "reasoning"; text: string; signature?: string };

export interface CanonicalMessage {
  role: "system" | "user" | "assistant";
  content: ContentBlock[];
}

export const REASONING_EFFORTS = ["low", "medium", "high", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface CanonicalInferRequest {
  /** Unique per channel. A repeated ID is refused, so a request cannot be replayed. */
  request_id: string;
  service_id: string;
  messages: CanonicalMessage[];
  max_output_tokens: number;
  reasoning_effort?: ReasoningEffort;
  temperature?: number;
  top_p?: number;
  seed?: number;
  stop?: string[];
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;

export function readRequestId(value: unknown, label = "request_id"): string {
  if (typeof value !== "string" || !REQUEST_ID.test(value)) {
    throw new ValidationError(`${label} must be 8 to 64 letters, digits, "-" or "_"`);
  }
  return value;
}

// ---------------------------------------------------------------------------
// Event stream
// ---------------------------------------------------------------------------

export interface ToolCallDelta {
  index: number;
  /** `id` and `name` come with the first piece of each call. */
  id?: string;
  name?: string;
  arguments?: string;
}

/** Holds exactly one of the four fields. */
export type DeltaEvent = { type: "delta" } & (
  | { text: string }
  | { reasoning: string }
  | { reasoning_signature: string }
  | { tool_call: ToolCallDelta }
);

/** Counts so far. They only grow, and the last one before `done` is the final count. */
export type UsageEvent = { type: "usage" } & Usage;

export const FINISH_REASONS = ["stop", "length", "tool_calls", "content_filter", "cancelled", "error"] as const;
export type FinishReason = (typeof FINISH_REASONS)[number];

export interface DoneEvent {
  type: "done";
  finish_reason: FinishReason;
  enclave_sig?: string;
}

export interface ReceiptEvent {
  type: "receipt";
  receipt: SignedReceipt;
}

export interface ErrorEvent {
  type: "error";
  error: { code: string; message: string; retryable: boolean };
}

/** What a buyer receives: deltas and usage counts, `done`, then `receipt`. An `error` may end it instead. */
export type StreamEvent = DeltaEvent | UsageEvent | DoneEvent | ReceiptEvent | ErrorEvent;

function readDelta(raw: JsonRecord): DeltaEvent {
  if (raw.text !== undefined) return { type: "delta", text: readText(raw.text, "delta.text") };
  if (raw.reasoning !== undefined) return { type: "delta", reasoning: readText(raw.reasoning, "delta.reasoning") };
  if (raw.reasoning_signature !== undefined) {
    return {
      type: "delta",
      reasoning_signature: readText(raw.reasoning_signature, "delta.reasoning_signature"),
    };
  }
  const call = readRecord(raw.tool_call, "delta.tool_call");
  const id = optional(call.id, (v) => readString(v, "delta.tool_call.id"));
  const name = optional(call.name, (v) => readString(v, "delta.tool_call.name"));
  const args = optional(call.arguments, (v) => readText(v, "delta.tool_call.arguments"));
  return {
    type: "delta",
    tool_call: {
      index: readInteger(call.index, "delta.tool_call.index", 0, 10_000),
      ...(id === undefined ? {} : { id }),
      ...(name === undefined ? {} : { name }),
      ...(args === undefined ? {} : { arguments: args }),
    },
  };
}

export function readStreamEvent(value: unknown): StreamEvent {
  const raw = readRecord(value, "event");
  switch (raw.type) {
    case "delta":
      return readDelta(raw);
    case "usage":
      return { type: "usage", ...readUsage(raw) };
    case "done": {
      const enclaveSig = optional(raw.enclave_sig, (v) => readString(v, "done.enclave_sig", 4_096));
      return {
        type: "done",
        finish_reason: readOneOf(raw.finish_reason, "done.finish_reason", FINISH_REASONS),
        ...(enclaveSig === undefined ? {} : { enclave_sig: enclaveSig }),
      };
    }
    case "receipt":
      return { type: "receipt", receipt: readReceipt(raw.receipt) };
    case "error": {
      const error = readRecord(raw.error, "error");
      return {
        type: "error",
        error: {
          code: typeof error.code === "string" ? error.code : "unknown",
          message: typeof error.message === "string" ? error.message : "The seller reported an error",
          retryable: error.retryable === true,
        },
      };
    }
    default:
      throw new ValidationError("event.type must be delta, usage, done, receipt or error");
  }
}

/**
 * SHA-256 over `canonicalJson(event) + "\n"` of every `delta` event in the order it was streamed.
 * The seller signs it in the receipt, so nothing between seller and buyer can change a reply.
 *
 * With the `hashKey` of an encrypted turn it is HMAC-SHA256 over the same bytes. The voucher shows a
 * hash of the receipt to everybody on the way, who could otherwise test guesses of a short reply.
 *
 * WebCrypto cannot hash piece by piece, so the text is kept until the end.
 */
export class ResponseHasher {
  readonly #lines: string[] = [];

  constructor(private readonly hashKey?: Uint8Array) {}

  add(event: DeltaEvent): void {
    this.#lines.push(`${canonicalJson(event)}\n`);
  }

  digestHex(): Promise<string> {
    const text = this.#lines.join("");
    return this.hashKey ? hmacSha256Hex(this.hashKey, text) : sha256Hex(text);
  }
}

// ---------------------------------------------------------------------------
// Request signature
// ---------------------------------------------------------------------------

/**
 * Proves that the buyer sent this exact body, encrypted with these keys if at all. Channel IDs are
 * public on the ledger, so without it anyone could run up a buyer's channel.
 *
 * Signature: Ed25519 over `"STARCAST_V2_REQ1" || SHA-256(canonicalJson(auth without "sig"))`.
 */
export interface RequestAuth {
  op: "infer" | "close";
  channel_id: string;
  request_id: string;
  /** SHA-256 of the exact body bytes, so of the ciphertext if it is encrypted. */
  request_hash: string;
  /** `infer` only: `pricingHashHex` of the `pricing_nusd` the buyer agreed to. */
  pricing_hash?: string;
  /** SHA-256 of the exact `x-starcast-e2ee` value, if and only if the request has one. */
  e2ee_hash?: string;
  issued_at_unix: number;
}

export interface SignedRequestAuth extends RequestAuth {
  sig: string;
}

export const REQUEST_AUTH_TAG = "STARCAST_V2_REQ1";

async function requestAuthBytes(auth: RequestAuth): Promise<Uint8Array> {
  const { sig: _sig, ...unsigned } = auth as SignedRequestAuth;
  return concat(REQUEST_AUTH_TAG, await sha256(canonicalJson(unsigned)));
}

export async function signRequestAuth(signer: MessageSigner, auth: RequestAuth): Promise<SignedRequestAuth> {
  return { ...auth, sig: await signer.signHex(await requestAuthBytes(auth)) };
}

export async function verifyRequestAuth(buyerPkHex: string, auth: SignedRequestAuth): Promise<boolean> {
  return verifyEd25519(buyerPkHex, await requestAuthBytes(auth), auth.sig);
}

/**
 * Prices are public, so their plain hash names the model to everybody who sees the header. An
 * encrypted request uses HMAC-SHA256 with its `hashKey` instead.
 */
export function pricingHashHex(pricing: PricingNusd, hashKey?: Uint8Array): Promise<string> {
  return hashKey ? hmacSha256Hex(hashKey, canonicalJson(pricing)) : canonicalHashHex(pricing);
}

// ---------------------------------------------------------------------------
// Receipts
// ---------------------------------------------------------------------------

/**
 * The seller's signed bill for one turn.
 *
 *   receipt_hash = SHA-256(canonicalJson(receipt without "sig"))   -> SpendingAuth.receipt_hash
 *   usage_hash   = SHA-256(canonicalJson(usage))                   -> SpendingAuth.usage_hash
 *   sig          = Ed25519("STARCAST_V2_RCP1" || receipt_hash)
 */
export interface ResponseReceipt {
  receipt_version: typeof RECEIPT_VERSION;
  request_id: string;
  channel_id: string;
  seller_ed25519_pk: string;
  service_id: string;
  /** Counts a channel's receipts from 1. The voucher that pays this receipt carries the same `seq`. */
  seq: string;
  usage: Usage;
  /** Rates that were applied. */
  pricing_nusd: PricingNusd;
  turn_nusd: string;
  /** Total of the channel, this turn included. */
  cumulative_nusd: string;
  /** `ceil(cumulative_nusd / 100)`: the amount the voucher must carry. */
  cumulative_amount_stroops: string;
  request_hash: string;
  response_hash: string;
  finish_reason: FinishReason;
  issued_at_unix: number;
}

export interface SignedReceipt extends ResponseReceipt {
  sig: string;
}

export const RECEIPT_VERSION = 1;
export const RECEIPT_TAG = "STARCAST_V2_RCP1";

export function receiptHashHex(receipt: ResponseReceipt): Promise<string> {
  const { sig: _sig, ...unsigned } = receipt as SignedReceipt;
  return sha256Hex(canonicalJson(unsigned));
}

export function usageHashHex(usage: Usage): Promise<string> {
  return canonicalHashHex(usage);
}

async function receiptSigningBytes(receipt: ResponseReceipt): Promise<Uint8Array> {
  return concat(RECEIPT_TAG, hexToBytes(await receiptHashHex(receipt), 32, "receipt_hash"));
}

export async function signReceipt(signer: MessageSigner, receipt: ResponseReceipt): Promise<SignedReceipt> {
  return { ...receipt, sig: await signer.signHex(await receiptSigningBytes(receipt)) };
}

export async function verifyReceipt(receipt: SignedReceipt): Promise<boolean> {
  return verifyEd25519(receipt.seller_ed25519_pk, await receiptSigningBytes(receipt), receipt.sig);
}

export function readReceipt(value: unknown): SignedReceipt {
  const raw = readRecord(value, "receipt");
  if (raw.receipt_version !== RECEIPT_VERSION) {
    throw new ValidationError(`receipt_version must be ${RECEIPT_VERSION}`);
  }
  const decimal = (name: string, max: bigint) => readDecimal(raw[name], `receipt.${name}`, max).toString();
  return {
    receipt_version: RECEIPT_VERSION,
    request_id: readRequestId(raw.request_id, "receipt.request_id"),
    channel_id: readHex(raw.channel_id, "receipt.channel_id", 32),
    seller_ed25519_pk: readHex(raw.seller_ed25519_pk, "receipt.seller_ed25519_pk", 32),
    service_id: readString(raw.service_id, "receipt.service_id", 128),
    seq: decimal("seq", MAX_U64),
    usage: readUsage(raw.usage, "receipt.usage"),
    pricing_nusd: readPricing(raw.pricing_nusd, "receipt.pricing_nusd"),
    turn_nusd: decimal("turn_nusd", MAX_I128),
    cumulative_nusd: decimal("cumulative_nusd", MAX_I128),
    cumulative_amount_stroops: decimal("cumulative_amount_stroops", MAX_I128),
    request_hash: readHex(raw.request_hash, "receipt.request_hash", 32),
    response_hash: readHex(raw.response_hash, "receipt.response_hash", 32),
    finish_reason: readOneOf(raw.finish_reason, "receipt.finish_reason", FINISH_REASONS),
    issued_at_unix: readInteger(raw.issued_at_unix, "receipt.issued_at_unix"),
    sig: readHex(raw.sig, "receipt.sig", 64),
  };
}

// ---------------------------------------------------------------------------
// Answers to payments
// ---------------------------------------------------------------------------

export interface VoucherAck {
  channelIdHex: string;
  /** Highest accepted voucher. Both are 0 before the first. */
  acceptedSeq: bigint;
  acceptedAmountStroops: bigint;
  reservedStroops: bigint;
  /** Receipts issued after the accepted voucher. */
  unpaidReceipts: number;
  /** True once 80% of the reserve is spent. */
  topUpSuggested: boolean;
}

export function readVoucherAck(value: unknown): VoucherAck {
  const raw = readRecord(value, "voucher_ack");
  readOneOf(raw.type, "voucher_ack.type", ["voucher_ack"]);
  return {
    channelIdHex: readHex(raw.channel_id, "voucher_ack.channel_id", 32),
    acceptedSeq: readDecimal(raw.accepted_seq, "voucher_ack.accepted_seq", MAX_U64),
    acceptedAmountStroops: readDecimal(raw.accepted_amount_stroops, "voucher_ack.accepted_amount_stroops", MAX_I128),
    reservedStroops: readDecimal(raw.reserved_stroops, "voucher_ack.reserved_stroops", MAX_I128),
    unpaidReceipts: readInteger(raw.unpaid_receipts, "voucher_ack.unpaid_receipts"),
    topUpSuggested: readBoolean(raw.top_up_suggested, "voucher_ack.top_up_suggested"),
  };
}

export interface CloseAck {
  channelIdHex: string;
  status: "settled" | "cancelled";
  spentStroops: bigint;
  txHash: string | null;
}

export function readCloseAck(value: unknown): CloseAck {
  const raw = readRecord(value, "close_ack");
  readOneOf(raw.type, "close_ack.type", ["close_ack"]);
  return {
    channelIdHex: readHex(raw.channel_id, "close_ack.channel_id", 32),
    status: readOneOf(raw.status, "close_ack.status", ["settled", "cancelled"]),
    spentStroops: readDecimal(raw.spent_stroops, "close_ack.spent_stroops", MAX_I128),
    txHash: optional(raw.tx_hash, (v) => readString(v, "close_ack.tx_hash", 128)) ?? null,
  };
}
