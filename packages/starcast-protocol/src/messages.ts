/**
 * What buyers and sellers say to each other: one inference request, its event stream, and the
 * payment headers. The same three operations (`infer`, `voucher`, `close`) run over a direct
 * connection and through a directory tunnel.
 */

import { type Hash, createHash, createHmac } from "node:crypto";
import { canonicalHashHex, canonicalJson, sha256, sha256Hex } from "./bytes.js";
import { type Ed25519Signer, verifyEd25519 } from "./keys.js";
import { type PricingNusd, type Usage, readUsage } from "./metering.js";
import type { SignedReceipt } from "./receipt.js";
import {
  type JsonRecord,
  ValidationError,
  optional,
  readArray,
  readBoolean,
  readFinite,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
  readText,
} from "./validate.js";

export const SELLER_OPS = ["infer", "voucher", "close"] as const;
export type SellerOp = (typeof SELLER_OPS)[number];

/** Largest request body that a seller or a directory reads. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Inference request
// ---------------------------------------------------------------------------

export type ContentBlock =
  | { type: "text"; text: string; cache_breakpoint?: true }
  /** Base64 only. A URL would make the seller's server fetch an address the buyer picked. */
  | { type: "image"; media_type: string; data: string; cache_breakpoint?: true }
  | { type: "reasoning"; text: string; signature?: string }
  /** `arguments` is JSON text. */
  | { type: "tool_call"; id: string; name: string; arguments: string; cache_breakpoint?: true }
  | {
      type: "tool_result";
      tool_call_id: string;
      content: string;
      is_error?: boolean;
      cache_breakpoint?: true;
    };

export interface CanonicalMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: ContentBlock[];
}

export interface ToolSpec {
  name: string;
  description?: string;
  /** JSON Schema of the arguments. */
  parameters: JsonRecord;
  strict?: boolean;
  cache_breakpoint?: true;
}

export type ToolChoice = "auto" | "none" | "required" | { name: string };

export type ResponseFormat =
  | { type: "text" }
  | { type: "json_object" }
  | { type: "json_schema"; name: string; schema: JsonRecord; strict?: boolean };

export const REASONING_EFFORTS = ["low", "medium", "high", "max"] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export interface CanonicalInferRequest {
  /** Unique per channel. A repeated ID is refused, so a request cannot be replayed. */
  request_id: string;
  service_id: string;
  messages: CanonicalMessage[];
  max_output_tokens: number;
  tools?: ToolSpec[];
  tool_choice?: ToolChoice;
  parallel_tool_calls?: boolean;
  response_format?: ResponseFormat;
  reasoning_effort?: ReasoningEffort;
  temperature?: number;
  top_p?: number;
  seed?: number;
  stop?: string[];
}

const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;

export function readRequestId(value: unknown, label = "request_id"): string {
  if (typeof value !== "string" || !REQUEST_ID.test(value)) {
    throw new ValidationError(`${label} must be 8 to 64 letters, digits, "-" or "_"`);
  }
  return value;
}

function readToolName(value: unknown, label: string): string {
  if (typeof value !== "string" || !TOOL_NAME.test(value)) {
    throw new ValidationError(`${label} must be 1 to 128 letters, digits, "-" or "_"`);
  }
  return value;
}

function readContentBlock(value: unknown, label: string): ContentBlock {
  const raw = readRecord(value, label);
  const breakpoint = raw.cache_breakpoint === true ? { cache_breakpoint: true as const } : {};
  switch (raw.type) {
    case "text":
      return { type: "text", text: readText(raw.text, `${label}.text`), ...breakpoint };
    case "image": {
      const mediaType = readString(raw.media_type, `${label}.media_type`, 64);
      if (!/^image\/[a-z0-9.+-]+$/.test(mediaType)) {
        throw new ValidationError(`${label}.media_type must be an image type`);
      }
      const data = readString(raw.data, `${label}.data`, MAX_BODY_BYTES);
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
        throw new ValidationError(`${label}.data must be base64`);
      }
      return { type: "image", media_type: mediaType, data, ...breakpoint };
    }
    case "reasoning": {
      const signature = optional(raw.signature, (v) => readText(v, `${label}.signature`));
      return {
        type: "reasoning",
        text: readText(raw.text, `${label}.text`),
        ...(signature === undefined ? {} : { signature }),
      };
    }
    case "tool_call":
      return {
        type: "tool_call",
        id: readString(raw.id, `${label}.id`),
        name: readToolName(raw.name, `${label}.name`),
        arguments: readText(raw.arguments, `${label}.arguments`),
        ...breakpoint,
      };
    case "tool_result": {
      const isError = optional(raw.is_error, (v) => readBoolean(v, `${label}.is_error`));
      return {
        type: "tool_result",
        tool_call_id: readString(raw.tool_call_id, `${label}.tool_call_id`),
        content: readText(raw.content, `${label}.content`),
        ...(isError === undefined ? {} : { is_error: isError }),
        ...breakpoint,
      };
    }
    default:
      throw new ValidationError(`${label}.type is not a known content type`);
  }
}

function readTool(value: unknown, label: string): ToolSpec {
  const raw = readRecord(value, label);
  const description = optional(raw.description, (v) => readText(v, `${label}.description`));
  const strict = optional(raw.strict, (v) => readBoolean(v, `${label}.strict`));
  return {
    name: readToolName(raw.name, `${label}.name`),
    ...(description === undefined ? {} : { description }),
    parameters: readRecord(raw.parameters, `${label}.parameters`),
    ...(strict === undefined ? {} : { strict }),
    ...(raw.cache_breakpoint === true ? { cache_breakpoint: true } : {}),
  };
}

function readToolChoice(value: unknown): ToolChoice {
  if (typeof value === "string") {
    return readOneOf(value, "tool_choice", ["auto", "none", "required"] as const);
  }
  return { name: readToolName(readRecord(value, "tool_choice").name, "tool_choice.name") };
}

function readResponseFormat(value: unknown): ResponseFormat {
  const raw = readRecord(value, "response_format");
  const type = readOneOf(raw.type, "response_format.type", ["text", "json_object", "json_schema"]);
  if (type !== "json_schema") return { type };
  const strict = optional(raw.strict, (v) => readBoolean(v, "response_format.strict"));
  return {
    type,
    name: readToolName(raw.name, "response_format.name"),
    schema: readRecord(raw.schema, "response_format.schema"),
    ...(strict === undefined ? {} : { strict }),
  };
}

export function readInferRequest(value: unknown): CanonicalInferRequest {
  const raw = readRecord(value, "request");
  const messages = readArray(raw.messages, "messages", 10_000).map((message, i): CanonicalMessage => {
    const m = readRecord(message, `messages[${i}]`);
    return {
      role: readOneOf(m.role, `messages[${i}].role`, ["system", "user", "assistant", "tool"]),
      content: readArray(m.content, `messages[${i}].content`, 10_000).map((block, j) =>
        readContentBlock(block, `messages[${i}].content[${j}]`),
      ),
    };
  });
  if (messages.length === 0) throw new ValidationError("messages must not be empty");
  const request: CanonicalInferRequest = {
    request_id: readRequestId(raw.request_id),
    service_id: readString(raw.service_id, "service_id", 128),
    messages,
    max_output_tokens: readInteger(raw.max_output_tokens, "max_output_tokens", 1, 10_000_000),
  };
  const set = <K extends keyof CanonicalInferRequest>(
    key: K,
    read: (present: unknown) => CanonicalInferRequest[K],
  ) => {
    const present = optional(raw[key], read);
    if (present !== undefined) request[key] = present;
  };
  set("tools", (v) => readArray(v, "tools", 1_024).map((tool, i) => readTool(tool, `tools[${i}]`)));
  set("tool_choice", readToolChoice);
  set("parallel_tool_calls", (v) => readBoolean(v, "parallel_tool_calls"));
  set("response_format", readResponseFormat);
  set("reasoning_effort", (v) => readOneOf(v, "reasoning_effort", REASONING_EFFORTS));
  set("temperature", (v) => readFinite(v, "temperature", 0, 2));
  set("top_p", (v) => readFinite(v, "top_p", 0, 1));
  set("seed", (v) => readInteger(v, "seed", 0));
  set("stop", (v) => readArray(v, "stop", 16).map((s, i) => readString(s, `stop[${i}]`)));
  return request;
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

export const FINISH_REASONS = [
  "stop",
  "length",
  "tool_calls",
  "content_filter",
  "cancelled",
  "error",
] as const;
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

/** What a plugin yields: any deltas and usage counts, then one `done`. */
export type PluginEvent = DeltaEvent | UsageEvent | DoneEvent;
/** What a buyer receives: the plugin's events, then `receipt`. An `error` may replace `done`. */
export type StreamEvent = PluginEvent | ReceiptEvent | ErrorEvent;

function readDelta(raw: JsonRecord): DeltaEvent {
  if (raw.text !== undefined) return { type: "delta", text: readText(raw.text, "delta.text") };
  if (raw.reasoning !== undefined) {
    return { type: "delta", reasoning: readText(raw.reasoning, "delta.reasoning") };
  }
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

export function readPluginEvent(value: unknown): PluginEvent {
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
    default:
      throw new ValidationError("event.type must be delta, usage or done");
  }
}

const HMAC_BLOCK_LEN = 64;

/**
 * SHA-256 over `canonicalJson(event) + "\n"` of every `delta` event in the order it was streamed.
 * The seller signs it in the receipt, so nothing between seller and buyer can change a reply.
 *
 * With the `hashKey` of an encrypted turn it is HMAC-SHA256 over the same bytes. The voucher shows a
 * hash of the receipt to everybody on the way, who could otherwise test guesses of a short reply.
 */
export class ResponseHasher {
  readonly #hash: Hash;
  readonly #outerPad: Uint8Array | null;

  constructor(hashKey?: Uint8Array) {
    this.#hash = createHash("sha256");
    this.#outerPad = null;
    if (!hashKey) return;
    // HMAC in its two steps (RFC 2104), because Node cannot copy an `Hmac` to read it halfway.
    if (hashKey.length > HMAC_BLOCK_LEN) throw new RangeError("The hash key is too long");
    const block = Buffer.alloc(HMAC_BLOCK_LEN);
    block.set(hashKey);
    this.#hash.update(block.map((byte) => byte ^ 0x36));
    this.#outerPad = block.map((byte) => byte ^ 0x5c);
  }

  add(event: DeltaEvent): void {
    this.#hash.update(`${canonicalJson(event)}\n`);
  }

  digestHex(): string {
    const digest = this.#hash.copy().digest();
    return this.#outerPad ? sha256Hex(this.#outerPad, digest) : digest.toString("hex");
  }
}

// ---------------------------------------------------------------------------
// Payment headers. Each value is base64url(JSON), without padding.
// ---------------------------------------------------------------------------

export const AUTH_HEADER = "x-starcast-auth";
export const RESERVE_HEADER = "x-starcast-reserve";
export const TOP_UP_HEADER = "x-starcast-topup";
export const VOUCHER_HEADER = "x-starcast-voucher";
const MAX_HEADER_CHARS = 4_096;

export function encodeHeaderJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

export function decodeHeaderJson(value: string, header: string): unknown {
  if (value.length > MAX_HEADER_CHARS || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ValidationError(`${header} must be base64url JSON of at most ${MAX_HEADER_CHARS} characters`);
  }
  try {
    return JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
  } catch {
    throw new ValidationError(`${header} does not hold valid JSON`);
  }
}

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
  /** SHA-256 of the exact body bytes. */
  request_hash: string;
  /** `infer` only: `pricingHashHex` of the `pricing_nusd` the buyer agreed to. */
  pricing_hash?: string;
  /**
   * SHA-256 of the exact `x-starcast-e2ee` value, if and only if the request has one. The seller encrypts
   * its answer to the key in there, so without this anyone on the way could put in a key of their own.
   */
  e2ee_hash?: string;
  issued_at_unix: number;
}

export interface SignedRequestAuth extends RequestAuth {
  sig: string;
}

export const REQUEST_AUTH_TAG = "STARCAST_V2_REQ1";
export const MAX_REQUEST_AGE_SEC = 120;

function requestAuthBytes(auth: RequestAuth): Uint8Array {
  const { sig: _sig, ...unsigned } = auth as SignedRequestAuth;
  return Buffer.concat([Buffer.from(REQUEST_AUTH_TAG, "ascii"), sha256(canonicalJson(unsigned))]);
}

export function signRequestAuth(signer: Ed25519Signer, auth: RequestAuth): SignedRequestAuth {
  return { ...auth, sig: signer.signHex(requestAuthBytes(auth)) };
}

export function verifyRequestAuth(buyerPkHex: string, auth: SignedRequestAuth): boolean {
  return verifyEd25519(buyerPkHex, requestAuthBytes(auth), auth.sig);
}

export function readRequestAuth(value: unknown): SignedRequestAuth {
  const raw = readRecord(value, "auth");
  const op = readOneOf(raw.op, "auth.op", ["infer", "close"]);
  return {
    op,
    channel_id: readHex(raw.channel_id, "auth.channel_id", 32),
    request_id: readRequestId(raw.request_id, "auth.request_id"),
    request_hash: readHex(raw.request_hash, "auth.request_hash", 32),
    ...(op === "infer" ? { pricing_hash: readHex(raw.pricing_hash, "auth.pricing_hash", 32) } : {}),
    // Not `optional`: a null must not pass for a request that is not encrypted.
    ...(raw.e2ee_hash === undefined ? {} : { e2ee_hash: readHex(raw.e2ee_hash, "auth.e2ee_hash", 32) }),
    issued_at_unix: readInteger(raw.issued_at_unix, "auth.issued_at_unix"),
    sig: readHex(raw.sig, "auth.sig", 64),
  };
}

/**
 * Prices are public, so their plain hash names the model to everybody who sees the header. An
 * encrypted request uses HMAC-SHA256 with its `hashKey` instead.
 */
export function pricingHashHex(pricing: PricingNusd, hashKey?: Uint8Array): string {
  if (!hashKey) return canonicalHashHex(pricing);
  return createHmac("sha256", hashKey).update(canonicalJson(pricing), "utf8").digest("hex");
}

// ---------------------------------------------------------------------------
// Voucher and close replies, and errors
// ---------------------------------------------------------------------------

export interface VoucherAck {
  type: "voucher_ack";
  channel_id: string;
  /** Highest accepted voucher. "0" and "0" before the first. */
  accepted_seq: string;
  accepted_amount_stroops: string;
  reserved_stroops: string;
  /** Receipts issued after the accepted voucher. */
  unpaid_receipts: number;
  /** True once 80% of the reserve is spent. */
  top_up_suggested: boolean;
}

export interface CloseAck {
  type: "close_ack";
  channel_id: string;
  status: "settled" | "cancelled";
  spent_stroops: string;
  tx_hash: string | null;
}

/**
 * Every failed operation answers with this body and a matching HTTP status. Once the seller has the
 * keys of an encrypted request, all details are in `e2ee` (see `encryptErrorDetails`).
 */
export interface ErrorBody {
  error: { code: string; message: string; retryable: boolean; [detail: string]: unknown };
}
