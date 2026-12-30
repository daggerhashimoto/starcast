/**
 * What a buyer and a seller say to each other: the seller's signed manifest, one inference request
 * with its event stream, the signed receipt, and the payment headers. The same three operations
 * (`infer`, `voucher`, `close`) run through a directory tunnel or straight to the seller.
 */

import { createHash, createHmac } from "node:crypto";
import { BlockList, isIP } from "node:net";
import { StrKey } from "@stellar/stellar-sdk";
import {
  E2EE_HEADER,
  E2EE_RESPONSE_VALUE,
  type E2eeCall,
  E2eeError,
  type E2eeResponseDecryptor,
  readX25519PublicKey,
} from "./v2_e2ee.js";
import type { SettlementChain } from "./v2_settlement.js";
import {
  type Ed25519Signer,
  type JsonRecord,
  MAX_I128,
  MAX_U64,
  type PricingNusd,
  type SpendingAuthJson,
  type TopUpAuthJson,
  type Usage,
  ValidationError,
  canonicalHashHex,
  canonicalJson,
  optional,
  readArray,
  readBoolean,
  readDecimal,
  readFinite,
  readHex,
  readInteger,
  readOneOf,
  readPricing,
  readRecord,
  readString,
  readText,
  readUsage,
  signedJsonBytes,
  verifyEd25519,
} from "./v2_wire.js";

// ---------------------------------------------------------------------------
// Which hosts a URL chosen by someone else may point to
// ---------------------------------------------------------------------------

const METADATA_HOSTS = new Set([
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "metadata.azure.com",
]);

/** Cloud metadata services and link-local, multicast and unspecified ranges. Never a real seller. */
const FORBIDDEN = new BlockList();
FORBIDDEN.addSubnet("169.254.0.0", 16, "ipv4");
FORBIDDEN.addAddress("100.100.100.200", "ipv4");
FORBIDDEN.addAddress("0.0.0.0", "ipv4");
FORBIDDEN.addSubnet("224.0.0.0", 4, "ipv4");
FORBIDDEN.addAddress("fd00:ec2::254", "ipv6");
FORBIDDEN.addSubnet("fe80::", 10, "ipv6");
FORBIDDEN.addSubnet("ff00::", 8, "ipv6");
FORBIDDEN.addAddress("::", "ipv6");

const LOCAL = new BlockList();
LOCAL.addSubnet("0.0.0.0", 8, "ipv4");
LOCAL.addSubnet("10.0.0.0", 8, "ipv4");
LOCAL.addSubnet("100.64.0.0", 10, "ipv4");
LOCAL.addSubnet("127.0.0.0", 8, "ipv4");
LOCAL.addSubnet("172.16.0.0", 12, "ipv4");
LOCAL.addSubnet("192.168.0.0", 16, "ipv4");
LOCAL.addSubnet("198.18.0.0", 15, "ipv4");
LOCAL.addSubnet("240.0.0.0", 4, "ipv4");
LOCAL.addAddress("::1", "ipv6");
LOCAL.addSubnet("fc00::", 7, "ipv6");

export function classifyHost(hostname: string): "public" | "local" | "forbidden" {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const version = isIP(host);
  if (version !== 0) {
    const family = version === 4 ? "ipv4" : "ipv6";
    if (FORBIDDEN.check(host, family)) return "forbidden";
    return LOCAL.check(host, family) ? "local" : "public";
  }
  if (METADATA_HOSTS.has(host) || host.endsWith(".internal")) return "forbidden";
  if (host === "localhost" || /\.(localhost|local|lan|home\.arpa)$/.test(host) || !host.includes(".")) {
    return "local";
  }
  return "public";
}

/**
 * Checks a base URL and returns it without a trailing slash. Public hosts need https, so a name
 * that resolves to a private address still fails: nothing there has its certificate.
 */
export function readBaseUrl(raw: string, label: string, options: { allowLocal: boolean }): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError(`${label} is not a valid URL`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new ValidationError(`${label} must be an http or https URL`);
  }
  if (url.username || url.password) throw new ValidationError(`${label} must not hold credentials`);
  if (url.search || url.hash) throw new ValidationError(`${label} must not have a query or fragment`);
  const kind = classifyHost(url.hostname);
  if (kind === "forbidden") {
    throw new ValidationError(`${label} points to a metadata or link-local host`);
  }
  if (kind === "local" && !options.allowLocal) {
    throw new ValidationError(`${label} points to a local or private host`);
  }
  if (kind === "public" && url.protocol !== "https:") {
    throw new ValidationError(`${label} must use https`);
  }
  return url.href.replace(/\/+$/, "");
}

// ---------------------------------------------------------------------------
// Manifest: what a seller offers and at what price
// ---------------------------------------------------------------------------

export const MANIFEST_VERSION = 2;
export const MANIFEST_TAG = "STARCAST_V2_MAN1";
const MIN_MANIFEST_TTL_SEC = 30;
const MAX_MANIFEST_TTL_SEC = 900;
const MAX_CLOCK_SKEW_SEC = 60;
const MAX_OFFERINGS = 64;

export const VERIFICATION_TIERS = ["community", "tee_e2ee"] as const;
export type VerificationTier = (typeof VERIFICATION_TIERS)[number];
export const BUYER_PROTOCOLS = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
const SETTLEMENT_CHAINS = ["stellar-mainnet", "stellar-testnet"] as const;

export interface HardwareHint {
  gpu: string;
  vram_gb: number;
  quantization?: string;
}

export interface OfferingSpec {
  service_id: string;
  aliases: string[];
  protocols: (typeof BUYER_PROTOCOLS)[number][];
  modality: "text";
  verification_tier: VerificationTier;
  context_length: number;
  max_output_tokens: number;
  pricing_nusd: PricingNusd;
  /** Left out means tools work. */
  supports_tools?: boolean;
  /** The model may bill reasoning tokens that the buyer never sees as text. Left out means it does not. */
  supports_reasoning?: boolean;
  hardware_hint?: HardwareHint;
  tee_attestation_url: string | null;
}

export interface OfferingManifest {
  manifest_version: typeof MANIFEST_VERSION;
  seller_address: string;
  seller_ed25519_pk: string;
  settlement_chains: SettlementChain[];
  endpoint_mode: "tunnel" | "direct";
  /** For `tunnel`: `tunnelIdFor(seller_ed25519_pk)`. */
  tunnel_id: string | null;
  /** For `direct`: the https base URL that serves `/v1/infer`. */
  endpoint_url: string | null;
  offerings: OfferingSpec[];
  /**
   * Encrypts requests to this seller. It changes whenever the seller restarts. Left out by sellers
   * that only take plaintext.
   */
  encryption_x25519_pk?: string;
  issued_at_unix: number;
  ttl_sec: number;
}

export interface SignedOfferingManifest extends OfferingManifest {
  sig: string;
}

export function tunnelIdFor(sellerPkHex: string): string {
  return `node_${sellerPkHex.slice(0, 16)}`;
}

const SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

function readServiceId(value: unknown, label: string): string {
  const id = readString(value, label, 128);
  if (!SERVICE_ID.test(id)) throw new ValidationError(`${label} has characters that are not allowed`);
  return id;
}

export function readOffering(value: unknown, label: string): OfferingSpec {
  const raw = readRecord(value, label);
  const tier = readOneOf(raw.verification_tier, `${label}.verification_tier`, VERIFICATION_TIERS);
  const attestationUrl = optional(raw.tee_attestation_url, (v) =>
    readBaseUrl(readString(v, `${label}.tee_attestation_url`, 512), `${label}.tee_attestation_url`, {
      allowLocal: false,
    }),
  );
  if (tier === "tee_e2ee" && !attestationUrl) {
    throw new ValidationError(`${label} is tee_e2ee and so needs a tee_attestation_url`);
  }
  const supportsTools = optional(raw.supports_tools, (v) => readBoolean(v, `${label}.supports_tools`));
  const supportsReasoning = optional(raw.supports_reasoning, (v) =>
    readBoolean(v, `${label}.supports_reasoning`),
  );
  const hardware = optional(raw.hardware_hint, (v): HardwareHint => {
    const hint = readRecord(v, `${label}.hardware_hint`);
    const quantization = optional(hint.quantization, (q) =>
      readString(q, `${label}.hardware_hint.quantization`, 32),
    );
    return {
      gpu: readString(hint.gpu, `${label}.hardware_hint.gpu`, 64),
      vram_gb: readInteger(hint.vram_gb, `${label}.hardware_hint.vram_gb`, 0, 1_000_000),
      ...(quantization ? { quantization } : {}),
    };
  });
  return {
    service_id: readServiceId(raw.service_id, `${label}.service_id`),
    aliases: readArray(raw.aliases, `${label}.aliases`, 16).map((alias, i) =>
      readServiceId(alias, `${label}.aliases[${i}]`),
    ),
    protocols: readArray(raw.protocols, `${label}.protocols`, 8).map((protocol, i) =>
      readOneOf(protocol, `${label}.protocols[${i}]`, BUYER_PROTOCOLS),
    ),
    modality: readOneOf(raw.modality, `${label}.modality`, ["text"]),
    verification_tier: tier,
    context_length: readInteger(raw.context_length, `${label}.context_length`, 1, 100_000_000),
    max_output_tokens: readInteger(raw.max_output_tokens, `${label}.max_output_tokens`, 1, 10_000_000),
    pricing_nusd: readPricing(raw.pricing_nusd, `${label}.pricing_nusd`),
    ...(supportsTools === undefined ? {} : { supports_tools: supportsTools }),
    ...(supportsReasoning === undefined ? {} : { supports_reasoning: supportsReasoning }),
    ...(hardware ? { hardware_hint: hardware } : {}),
    tee_attestation_url: attestationUrl ?? null,
  };
}

export function signManifest(signer: Ed25519Signer, manifest: OfferingManifest): SignedOfferingManifest {
  return { ...manifest, sig: signer.signHex(signedJsonBytes(MANIFEST_TAG, manifest)) };
}

export class ManifestError extends Error {
  constructor(
    readonly reason: "invalid" | "bad_signature" | "expired" | "from_the_future",
    message: string,
  ) {
    super(message);
    this.name = "ManifestError";
  }
}

export function manifestExpiresAt(manifest: OfferingManifest): number {
  return manifest.issued_at_unix + manifest.ttl_sec;
}

/**
 * Checks shape, key binding, signature and age, so that nobody between seller and buyer can change
 * a price or who gets paid. Fields this version does not know stay in the signed bytes, so a newer
 * seller's manifest still verifies, but they are left out of the result.
 */
export function verifyManifest(
  value: unknown,
  options: { nowUnix: number; allowLocalEndpoints?: boolean },
): SignedOfferingManifest {
  let manifest: SignedOfferingManifest;
  let signingBytes: Uint8Array;
  try {
    manifest = readManifest(value, options.allowLocalEndpoints ?? false);
    signingBytes = signedJsonBytes(MANIFEST_TAG, value as object);
  } catch (err) {
    throw new ManifestError("invalid", err instanceof Error ? err.message : String(err));
  }
  if (!verifyEd25519(manifest.seller_ed25519_pk, signingBytes, manifest.sig)) {
    throw new ManifestError("bad_signature", "The manifest signature does not match its seller key");
  }
  if (manifest.issued_at_unix > options.nowUnix + MAX_CLOCK_SKEW_SEC) {
    throw new ManifestError("from_the_future", "The manifest was issued in the future; check the clock");
  }
  if (manifestExpiresAt(manifest) <= options.nowUnix) {
    throw new ManifestError("expired", "The manifest has expired");
  }
  return manifest;
}

function readManifest(value: unknown, allowLocal: boolean): SignedOfferingManifest {
  const raw = readRecord(value, "manifest");
  if (raw.manifest_version !== MANIFEST_VERSION) {
    throw new ValidationError(`manifest_version must be ${MANIFEST_VERSION}`);
  }
  const sellerPk = readHex(raw.seller_ed25519_pk, "seller_ed25519_pk", 32);
  const sellerAddress = readString(raw.seller_address, "seller_address", 64);
  if (
    !StrKey.isValidEd25519PublicKey(sellerAddress) ||
    Buffer.from(StrKey.decodeEd25519PublicKey(sellerAddress)).toString("hex") !== sellerPk
  ) {
    throw new ValidationError("seller_address must be the Stellar account (G...) of seller_ed25519_pk");
  }
  const mode = readOneOf(raw.endpoint_mode, "endpoint_mode", ["tunnel", "direct"]);
  if (mode === "tunnel" && raw.tunnel_id !== tunnelIdFor(sellerPk)) {
    throw new ValidationError(`tunnel_id must be ${tunnelIdFor(sellerPk)}`);
  }
  const offerings = readArray(raw.offerings, "offerings", MAX_OFFERINGS).map((offering, i) =>
    readOffering(offering, `offerings[${i}]`),
  );
  if (offerings.length === 0) throw new ValidationError("offerings must not be empty");
  if (new Set(offerings.map((o) => o.service_id)).size !== offerings.length) {
    throw new ValidationError("offerings must not repeat a service_id");
  }
  // Not `optional`: a null must not pass for a seller that only takes plaintext.
  const encryptionPk =
    raw.encryption_x25519_pk === undefined
      ? undefined
      : readX25519PublicKey(raw.encryption_x25519_pk, "encryption_x25519_pk");
  return {
    manifest_version: MANIFEST_VERSION,
    seller_address: sellerAddress,
    seller_ed25519_pk: sellerPk,
    settlement_chains: readArray(raw.settlement_chains, "settlement_chains", 8).map((chain, i) =>
      readOneOf(chain, `settlement_chains[${i}]`, SETTLEMENT_CHAINS),
    ),
    endpoint_mode: mode,
    tunnel_id: mode === "tunnel" ? tunnelIdFor(sellerPk) : null,
    endpoint_url:
      mode === "direct"
        ? readBaseUrl(readString(raw.endpoint_url, "endpoint_url", 512), "endpoint_url", { allowLocal })
        : null,
    offerings,
    ...(encryptionPk === undefined ? {} : { encryption_x25519_pk: encryptionPk }),
    issued_at_unix: readInteger(raw.issued_at_unix, "issued_at_unix"),
    ttl_sec: readInteger(raw.ttl_sec, "ttl_sec", MIN_MANIFEST_TTL_SEC, MAX_MANIFEST_TTL_SEC),
    sig: readHex(raw.sig, "sig", 64),
  };
}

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

export type ReasoningEffort = "low" | "medium" | "high" | "max";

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

function readRequestId(value: unknown, label: string): string {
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

const FINISH_REASONS = [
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

/** Any deltas and usage counts, then `done` and `receipt`. An `error` may end the stream instead. */
export type StreamEvent = DeltaEvent | UsageEvent | DoneEvent | ReceiptEvent | ErrorEvent;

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
          code: String(error.code ?? "unknown"),
          message: String(error.message ?? "The seller reported an error"),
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
 * With the `hashKey` of an encrypted turn it is HMAC-SHA256 over the same bytes: whoever sees a
 * plain hash could try short replies until one fits.
 */
export class ResponseHasher {
  readonly #hash: { update(text: string): unknown; digest(encoding: "hex"): string };
  #digest: string | null = null;

  constructor(hashKey?: Uint8Array) {
    this.#hash = hashKey ? createHmac("sha256", hashKey) : createHash("sha256");
  }

  /** Throws after `digestHex`: a HMAC cannot be copied, so it ends there. */
  add(event: DeltaEvent): void {
    this.#hash.update(`${canonicalJson(event)}\n`);
  }

  digestHex(): string {
    return (this.#digest ??= this.#hash.digest("hex"));
  }
}

// ---------------------------------------------------------------------------
// Receipt: the seller's signed bill for one turn
//
//   receipt_hash  = SHA-256(canonicalJson(receipt without "sig"))   -> SpendingAuth.receipt_hash
//   usage_hash    = SHA-256(canonicalJson(usage))                   -> SpendingAuth.usage_hash
//   sig           = Ed25519("STARCAST_V2_RCP1" || receipt_hash)
// ---------------------------------------------------------------------------

export const RECEIPT_VERSION = 1;
export const RECEIPT_TAG = "STARCAST_V2_RCP1";

export interface ResponseReceipt {
  receipt_version: typeof RECEIPT_VERSION;
  request_id: string;
  channel_id: string;
  seller_ed25519_pk: string;
  service_id: string;
  /** Counts a channel's receipts from 1. The voucher that pays this receipt carries the same `seq`. */
  seq: string;
  usage: Usage;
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

export function receiptHashHex(receipt: ResponseReceipt): string {
  const { sig: _sig, ...unsigned } = receipt as SignedReceipt;
  return canonicalHashHex(unsigned);
}

export function signReceipt(signer: Ed25519Signer, receipt: ResponseReceipt): SignedReceipt {
  return { ...receipt, sig: signer.signHex(signedJsonBytes(RECEIPT_TAG, receipt)) };
}

export function verifyReceipt(receipt: SignedReceipt): boolean {
  return verifyEd25519(receipt.seller_ed25519_pk, signedJsonBytes(RECEIPT_TAG, receipt), receipt.sig);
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
// Payment headers. Each value is base64url(JSON), without padding.
// ---------------------------------------------------------------------------

export const AUTH_HEADER = "x-starcast-auth";
export const RESERVE_HEADER = "x-starcast-reserve";
export const TOP_UP_HEADER = "x-starcast-topup";
export const VOUCHER_HEADER = "x-starcast-voucher";
export const REQUEST_AUTH_TAG = "STARCAST_V2_REQ1";

export function encodeHeaderJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

const MAX_HEADER_CHARS = 4_096;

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

/** Keyed for an encrypted turn. Prices are public, so a plain hash of them would name the model. */
export function pricingHashHex(pricing: PricingNusd, hashKey?: Uint8Array): string {
  if (!hashKey) return canonicalHashHex(pricing);
  return createHmac("sha256", hashKey).update(canonicalJson(pricing), "utf8").digest("hex");
}

export function signRequestAuth(signer: Ed25519Signer, auth: RequestAuth): SignedRequestAuth {
  return { ...auth, sig: signer.signHex(signedJsonBytes(REQUEST_AUTH_TAG, auth)) };
}

export function verifyRequestAuth(buyerPkHex: string, auth: SignedRequestAuth): boolean {
  return verifyEd25519(buyerPkHex, signedJsonBytes(REQUEST_AUTH_TAG, auth), auth.sig);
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

// ---------------------------------------------------------------------------
// Voucher and close replies, and errors
// ---------------------------------------------------------------------------

export interface VoucherAck {
  /** Highest accepted voucher, 0 before the first. */
  acceptedSeq: bigint;
  reservedStroops: bigint;
  topUpSuggested: boolean;
}

export interface CloseAck {
  status: "settled" | "cancelled";
  spentStroops: bigint;
  txHash: string | null;
}

function readVoucherAck(raw: JsonRecord): VoucherAck {
  return {
    acceptedSeq: readDecimal(raw.accepted_seq, "accepted_seq", MAX_U64),
    reservedStroops: readDecimal(raw.reserved_stroops, "reserved_stroops", MAX_I128),
    topUpSuggested: raw.top_up_suggested === true,
  };
}

function readCloseAck(raw: JsonRecord): CloseAck {
  return {
    status: readOneOf(raw.status, "status", ["settled", "cancelled"]),
    spentStroops: readDecimal(raw.spent_stroops, "spent_stroops", MAX_I128),
    txHash: optional(raw.tx_hash, (v) => readString(v, "tx_hash", 128)) ?? null,
  };
}

/** The seller, or the directory on the way to it, answered with an error. */
export class SellerResponseError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details: JsonRecord,
    /** Verified encrypted error details bind the refusal code to this exact request. */
    readonly authenticated = false,
  ) {
    super(message);
    this.name = "SellerResponseError";
  }
}

// ---------------------------------------------------------------------------
// Connection
// ---------------------------------------------------------------------------

const SSE_CONTENT_TYPE = "text/event-stream";
/** A line longer than this is not a stream event but an attempt to fill our memory. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;
/** Sellers send one. Empty ones would add up without end. */
const MAX_EVENT_LINES = 10_000;
const MAX_JSON_REPLY_CHARS = 1024 * 1024;

async function* readLines(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  let buffered = "";
  for await (const chunk of chunks) {
    buffered += decoder.decode(chunk, { stream: true });
    let start = 0;
    for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n", start)) {
      yield buffered.slice(start, end).replace(/\r$/, "");
      start = end + 1;
    }
    buffered = buffered.slice(start);
    if (buffered.length > MAX_LINE_CHARS) throw new Error("A line in the stream is too long");
  }
  buffered += decoder.decode();
  if (buffered) yield buffered.replace(/\r$/, "");
}

/** Yields the `data` of each server-sent event. The last one counts even without a blank line. */
export async function* readSseData(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  let data: string[] = [];
  let size = 0;
  for await (const line of readLines(chunks)) {
    if (line === "") {
      if (data.length > 0) yield data.join("\n");
      data = [];
      size = 0;
    } else if (line.startsWith("data:")) {
      const value = line.slice(line.startsWith("data: ") ? 6 : 5);
      size += value.length;
      if (size > MAX_LINE_CHARS || data.length >= MAX_EVENT_LINES) throw new Error("An event in the stream is too long");
      data.push(value);
    }
  }
  if (data.length > 0) yield data.join("\n");
}

async function readJsonReply(response: Response): Promise<JsonRecord> {
  let text = "";
  if (response.body) {
    const decoder = new TextDecoder("utf-8");
    for await (const chunk of response.body) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > MAX_JSON_REPLY_CHARS) throw new Error("The reply is too long");
    }
  }
  return readRecord(JSON.parse(text), "reply");
}

/**
 * Reads a refusal. After an encrypted call its details may be encrypted too, and then nothing beside
 * them counts. Throws `E2eeError` if they are not from the seller, or not for this call.
 */
async function toResponseError(response: Response, e2ee?: E2eeCall): Promise<SellerResponseError> {
  const fallback = `The seller answered with HTTP ${response.status}`;
  let error: JsonRecord;
  try {
    error = readRecord((await readJsonReply(response)).error, "error");
  } catch {
    return new SellerResponseError(response.status, "unknown", fallback, response.status >= 500, {});
  }
  const { code: rawCode, retryable, ...plain } = error;
  const code = typeof rawCode === "string" ? rawCode : "unknown";
  // In plain text the message may say no more than the code. The exact one is then among the details.
  const { message = plain.message, ...details } =
    e2ee && plain.e2ee !== undefined ? e2ee.readErrorDetails(code, plain.e2ee) : plain;
  return new SellerResponseError(
    response.status,
    code,
    typeof message === "string" ? message.slice(0, 500) : fallback,
    retryable === true,
    details,
    Boolean(e2ee && plain.e2ee !== undefined),
  );
}

export interface SellerConnectionOptions {
  /** How long a seller may take to accept a request. A new channel needs a ledger transaction. */
  acceptTimeoutMs?: number;
  /** Longest time between two events of a reply. Keep-alives do not count: they cost a seller nothing. */
  idleTimeoutMs?: number;
}

export interface SellerCall {
  headers: Record<string, string>;
  body: string;
  /** Belongs to the `E2EE_HEADER` among the headers. An encrypted `infer` needs an encrypted reply. */
  e2ee?: E2eeCall;
}

export interface InferCall extends SellerCall {
  signal?: AbortSignal;
}

/** One without the other would lose the answer, or take a plain one for an encrypted one. */
function checkE2eeCall({ headers, e2ee }: SellerCall): void {
  if ((headers[E2EE_HEADER] !== undefined) !== (e2ee !== undefined)) {
    throw new Error(`An encrypted call needs both the ${E2EE_HEADER} header and what reads its answer`);
  }
}

/** One seller's three operations, as `POST <baseUrl>/<operation>`. */
export class SellerConnection {
  readonly #acceptTimeoutMs: number;
  readonly #idleTimeoutMs: number;

  constructor(
    readonly baseUrl: string,
    options: SellerConnectionOptions = {},
  ) {
    this.#acceptTimeoutMs = options.acceptTimeoutMs ?? 90_000;
    this.#idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  }

  /** Resolves once the seller has accepted the request, which on a new channel means opened it. */
  async infer(call: InferCall): Promise<AsyncGenerator<StreamEvent>> {
    checkE2eeCall(call);
    const timer = new AbortController();
    const signal = call.signal ? AbortSignal.any([call.signal, timer.signal]) : timer.signal;
    const accept = setTimeout(
      () => timer.abort(new Error("The seller did not accept the request in time")),
      this.#acceptTimeoutMs,
    );
    let response: Response;
    try {
      response = await this.#post(
        "infer",
        { ...call.headers, accept: SSE_CONTENT_TYPE },
        call.body,
        signal,
      );
      if (response.status !== 200) throw await toResponseError(response, call.e2ee);
    } finally {
      clearTimeout(accept);
    }
    if (call.e2ee && response.headers.get(E2EE_HEADER) !== E2EE_RESPONSE_VALUE) {
      // Not a refusal: the seller may have taken the turn, and may bill it.
      const error = new E2eeError("e2ee_downgraded", "The request was encrypted, but the reply is not");
      timer.abort(error);
      throw error;
    }
    return this.#readEvents(response, timer, call.e2ee?.decryptor);
  }

  async sendVoucher(body: { voucher?: SpendingAuthJson; topup?: TopUpAuthJson }): Promise<VoucherAck> {
    return readVoucherAck(await this.#call("voucher", { headers: {}, body: JSON.stringify(body) }));
  }

  async close(call: SellerCall): Promise<CloseAck> {
    checkE2eeCall(call);
    return readCloseAck(await this.#call("close", call));
  }

  async #call(op: string, { headers, body, e2ee }: SellerCall): Promise<JsonRecord> {
    const response = await this.#post(op, headers, body, AbortSignal.timeout(this.#acceptTimeoutMs));
    if (response.status !== 200) throw await toResponseError(response, e2ee);
    return readJsonReply(response);
  }

  #post(
    op: string,
    headers: Record<string, string>,
    body: string,
    signal: AbortSignal,
  ): Promise<Response> {
    return fetch(`${this.baseUrl}/${op}`, {
      method: "POST",
      headers: { ...headers, "content-type": "application/json", "user-agent": "starcast-cli" },
      body,
      redirect: "error",
      signal,
    });
  }

  async *#readEvents(
    response: Response,
    timer: AbortController,
    e2ee: E2eeResponseDecryptor | undefined,
  ): AsyncGenerator<StreamEvent> {
    if (!response.body) return;
    const arm = () =>
      setTimeout(() => timer.abort(new Error("The seller stopped sending")), this.#idleTimeoutMs);
    let idle = arm();
    try {
      for await (const data of readSseData(response.body)) {
        if (data.trim() === "") continue;
        // Off while the event is used: a client that reads slowly is not the seller's silence.
        clearTimeout(idle);
        const value: unknown = JSON.parse(data);
        yield readStreamEvent(e2ee ? e2ee.decrypt(value) : value);
        idle = arm();
      }
    } finally {
      clearTimeout(idle);
      // Ends the request if the reader left early. The seller then stops generating.
      timer.abort(new Error("The reply is no longer read"));
    }
  }
}

// ---------------------------------------------------------------------------
// Directory entries
// ---------------------------------------------------------------------------

/** One offering of one seller, with what the directory measured. */
export interface SellerCandidate {
  /** The seller's Ed25519 key in hex. Names the seller in `/v1/route/:sellerId/...`. */
  seller_id: string;
  offering: OfferingSpec;
  /** 0 to 1. Null if the directory has not probed the seller. */
  quality_score: number | null;
  ttft_ms: number | null;
  tokens_per_sec: number | null;
  /** Unsigned observations can limit access. They never add capabilities to the signed offering. */
  last_probe_at_unix?: number | null;
  evidence?: { tools: "passed" | "failed" | "untested" | "unsupported"; busy: boolean };
  /** As the seller signed it, so prices do not depend on the directory. */
  manifest: SignedOfferingManifest;
}

/** Null for an entry whose signed manifest does not back up what the directory says. */
export function readCandidate(
  value: unknown,
  options: { nowUnix: number; allowLocalEndpoints?: boolean },
): SellerCandidate | null {
  try {
    const raw = readRecord(value, "candidate");
    const manifest = verifyManifest(raw.manifest, options);
    const claimed = readRecord(raw.offering, "candidate.offering");
    const offering = manifest.offerings.find((o) => o.service_id === claimed.service_id);
    if (!offering || raw.seller_id !== manifest.seller_ed25519_pk) return null;
    const measure = (name: string, max: number) =>
      optional(raw[name], (v) => readFinite(v, name, 0, max)) ?? null;
    const evidence = optional(raw.evidence, (value) => {
      const row = readRecord(value, "evidence");
      return {
        tools: readOneOf(row.tools, "evidence.tools", ["passed", "failed", "untested", "unsupported"] as const),
        busy: readBoolean(row.busy, "evidence.busy"),
      };
    });
    return {
      seller_id: manifest.seller_ed25519_pk,
      offering,
      quality_score: measure("quality_score", 1),
      ttft_ms: measure("ttft_ms", Number.MAX_SAFE_INTEGER),
      tokens_per_sec: measure("tokens_per_sec", Number.MAX_SAFE_INTEGER),
      ...(raw.last_probe_at_unix === undefined ? {} : { last_probe_at_unix: measure("last_probe_at_unix", Number.MAX_SAFE_INTEGER) }),
      ...(evidence ? { evidence } : {}),
      manifest,
    };
  } catch {
    return null;
  }
}
