import type { Keypair } from "@stellar/stellar-sdk";
import { DEFAULT_NETWORK_PASSPHRASE } from "../config/contracts";
import { bytesToHex, hexToBytes, sha256Hex } from "./stellar";
import {
  decodeContractIdBytes,
  networkIdBytesFromPassphrase,
  sha256Bytes,
} from "./strkey";
import type { FreeProof } from "./freeTier";
import type { leaseWire } from "./vault";
import type {
  Mpp402Challenge,
  MppChatMessage,
  MppTopUpResult,
  Mpp402ProbeResult,
  MppDisputeBundle,
  MppInfoResponse,
  MppPriorVoucherPayload,
  MppRelayModelInfo,
  MppStreamMetaEvent,
  MppStreamReceiptEvent,
  MppStreamSourcesEvent,
  MppStreamStatusEvent,
  MppStreamTokenEvent,
  MppVoucherAckEvent,
  UsageRates,
} from "../types/soroban";

export class ContextLengthError extends Error {
  constructor(
    message: string,
    readonly promptTokens?: number,
    readonly maxModelLen?: number,
  ) {
    super(message);
    this.name = "ContextLengthError";
  }
}

export type PaymentTokenErrorCode = "token_mismatch" | "token_missing";

/** A host charges in a token other than the one this app pays in, or does not say which. */
export class PaymentTokenError extends Error {
  constructor(
    readonly code: PaymentTokenErrorCode,
    message: string,
    readonly advertised: string | null,
    readonly configured: string,
  ) {
    super(message);
    this.name = "PaymentTokenError";
  }
}

/**
 * Refuse a host before anything is locked unless every `token_contract_id` it advertised (from
 * `/api/mpp/info`, its 402 challenge or `/api/vault/info`) is the token this app pays in.
 * A host that advertises none runs an older version that charges in XLM. Same wording as the CLI.
 */
export function assertHostPaymentToken(
  host: string,
  advertised: ReadonlyArray<unknown>,
  configured: string,
  assetCode = "USDC",
): void {
  const tokens = [
    ...new Set(
      advertised
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim()),
    ),
  ];
  if (tokens.length === 0) {
    throw new PaymentTokenError(
      "token_missing",
      `${host} does not say which token it charges in (no token_contract_id), so it runs an older Starcast version that charges in XLM. This client pays only in ${assetCode} (${configured}). Nothing was deposited.`,
      null,
      configured,
    );
  }
  const foreign = tokens.find((t) => t !== configured);
  if (foreign !== undefined) {
    throw new PaymentTokenError(
      "token_mismatch",
      `${host} charges in token ${foreign}, but this client pays in ${configured} (${assetCode}). Nothing was deposited. Set the payment token in Settings only if you trust that token.`,
      foreign,
      configured,
    );
  }
}

/** The gateway refused the request before it streamed or billed any token. */
export class StreamRejected extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
    readonly challenge?: Partial<Mpp402Challenge>,
    /** With `final_charge_unpaid`: what is owed, and for which reply if the host said. */
    readonly unpaid?: { streamId?: string; amount?: number },
    /** With a refused free message: what is left today, as the relay sent it. */
    readonly freeQuota?: unknown,
  ) {
    super(message);
    this.name = "StreamRejected";
  }
}

export const VOUCHER_DOMAIN_TAG = "BTSR_MPP_VOUCH_1";
export const VOUCHER_PREIMAGE_LEN = 120;
export const VOUCHER_DOMAIN_TAG_V2 = "BTSR_MPP_VOUCH_2";
export const VOUCHER_PREIMAGE_V2_LEN = 184;
export type VoucherVersion = 1 | 2;
export const ZERO_HASH_32_HEX = "00".repeat(32);

const asciiEncoder = new TextEncoder();
const RESPONSE_V2_DOMAIN_PREFIX = (() => {
  const tag = asciiEncoder.encode("STARCAST_RESP_V2");
  const out = new Uint8Array(tag.length + 2);
  out[0] = 0xff;
  out.set(tag, 1);
  out[out.length - 1] = 0x00;
  return out;
})();

export function getNetworkIdHex(networkPassphrase = DEFAULT_NETWORK_PASSPHRASE): string {
  return bytesToHex(networkIdBytesFromPassphrase(networkPassphrase));
}

export interface CanonicalToolCallInput {
  id: string;
  type?: string;
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * Canonical `STARCAST_RESP_V2` response hash helper matching `cli/src/voucher.ts` and
 * `ml/mpp_wire.py` bit-for-bit. Plain-text turns (`!toolCalls?.length`) remain legacy
 * `sha256(utf8(fullText))`; turns with tool calls hash `0xff || "STARCAST_RESP_V2" || 0x00`
 * followed by big-endian u32 length-prefixed UTF-8 text and structured tool calls.
 */
export async function computeResponseHashV2(
  fullText: string,
  toolCalls?: readonly CanonicalToolCallInput[] | null,
): Promise<string> {
  if (!toolCalls || toolCalls.length === 0) {
    return sha256Hex(fullText);
  }
  const chunks: Uint8Array[] = [RESPONSE_V2_DOMAIN_PREFIX];
  const pushU32BE = (n: number) => {
    const buf = new Uint8Array(4);
    const v = n >>> 0;
    buf[0] = (v >>> 24) & 0xff;
    buf[1] = (v >>> 16) & 0xff;
    buf[2] = (v >>> 8) & 0xff;
    buf[3] = v & 0xff;
    chunks.push(buf);
  };
  const pushUtf8 = (s: string) => {
    const raw = asciiEncoder.encode(s);
    pushU32BE(raw.length);
    chunks.push(raw);
  };
  pushUtf8(fullText);
  pushU32BE(toolCalls.length);
  for (const call of toolCalls) {
    pushUtf8(call.id ?? "");
    pushUtf8(call.type || "function");
    pushUtf8(call.function?.name ?? "");
    pushUtf8(call.function?.arguments ?? "");
  }
  const totalLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const payload = new Uint8Array(totalLen);
  let offset = 0;
  for (const chunk of chunks) {
    payload.set(chunk, offset);
    offset += chunk.length;
  }
  return bytesToHex(await sha256Bytes(payload));
}

function cleanBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function writeBigUInt64BE(buf: Uint8Array, offset: number, value: bigint): void {
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) {
    throw new RangeError(`u64 out of range: ${value.toString()}`);
  }
  let v = value;
  for (let i = 7; i >= 0; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

export function writeBigInt128BE(buf: Uint8Array, offset: number, value: bigint): void {
  const minI128 = -(1n << 127n);
  const maxI128 = (1n << 127n) - 1n;
  if (value < minI128 || value > maxI128) {
    throw new RangeError(`i128 out of range: ${value.toString()}`);
  }
  let v = value < 0n ? (1n << 128n) + value : value;
  for (let i = 15; i >= 0; i--) {
    buf[offset + i] = Number(v & 0xffn);
    v >>= 8n;
  }
}

export interface VoucherPreimageParams {
  channelId: bigint | number;
  voucherSeq: bigint | number;
  cumulativeTokens: bigint | number;
  cumulativeAmountStroops: bigint | number;
  traceRootHex: string;
  responseHashHex: string;
}

/**
 * Exact 120-byte big-endian `BTSR_MPP_VOUCH_1` preimage matching
 * `contracts/mpp-stream-channel/src/lib.rs` and `ml/colab_qwen30b_vllm_server.py` bit-for-bit.
 */
export function buildVoucherPreimage(params: VoucherPreimageParams): Uint8Array {
  const domainBytes = asciiEncoder.encode(VOUCHER_DOMAIN_TAG);
  if (domainBytes.length !== 16) {
    throw new Error("Invalid VOUCHER_DOMAIN_TAG length");
  }

  const traceBytes = hexToBytes(params.traceRootHex);
  const responseBytes = hexToBytes(params.responseHashHex);
  if (traceBytes.length !== 32) {
    throw new Error(
      `traceRootHex must decode to 32 bytes, got ${traceBytes.length}`,
    );
  }
  if (responseBytes.length !== 32) {
    throw new Error(
      `responseHashHex must decode to 32 bytes, got ${responseBytes.length}`,
    );
  }

  const out = new Uint8Array(VOUCHER_PREIMAGE_LEN);
  out.set(domainBytes, 0);
  writeBigUInt64BE(out, 16, BigInt(params.channelId));
  writeBigUInt64BE(out, 24, BigInt(params.voucherSeq));
  writeBigUInt64BE(out, 32, BigInt(params.cumulativeTokens));
  writeBigInt128BE(out, 40, BigInt(params.cumulativeAmountStroops));
  out.set(traceBytes, 56);
  out.set(responseBytes, 88);
  return out;
}

export interface VoucherPreimageV2Params extends VoucherPreimageParams {
  networkPassphrase?: string;
  networkIdHex?: string;
  channelContractId: string;
}

/**
 * Exact 184-byte big-endian `BTSR_MPP_VOUCH_2` domain-separated preimage matching
 * `contracts/mpp-stream-channel/src/lib.rs`, `ml/mpp_wire.py`, and `cli/src/voucher.ts` bit-for-bit.
 *
 * Layout:
 *   [0..16]    "BTSR_MPP_VOUCH_2" (16B ASCII)
 *   [16..48]   network_id = SHA-256(networkPassphrase) (32B)
 *   [48..80]   channel_contract_id_32 = StrKey.decodeContract(channelContractId) (32B)
 *   [80..88]   channel_id (u64 BE)
 *   [88..96]   voucher_seq (u64 BE)
 *   [96..104]  cumulative_tokens (u64 BE)
 *   [104..120] cumulative_amount (i128 BE, signed two's complement)
 *   [120..152] trace_root (32B)
 *   [152..184] response_hash (32B)
 */
export function buildVoucherPreimageV2(params: VoucherPreimageV2Params): Uint8Array {
  const domainBytes = asciiEncoder.encode(VOUCHER_DOMAIN_TAG_V2);
  if (domainBytes.length !== 16) {
    throw new Error("Invalid VOUCHER_DOMAIN_TAG_V2 length");
  }

  let networkIdBytes: Uint8Array;
  if (params.networkIdHex) {
    networkIdBytes = hexToBytes(params.networkIdHex);
    if (networkIdBytes.length !== 32) {
      throw new Error(`networkIdHex must decode to 32 bytes, got ${networkIdBytes.length}`);
    }
    if (params.networkPassphrase) {
      const derivedHex = getNetworkIdHex(params.networkPassphrase);
      if (derivedHex !== bytesToHex(networkIdBytes).toLowerCase()) {
        throw new Error("networkIdHex does not match SHA-256(networkPassphrase).");
      }
    }
  } else {
    networkIdBytes = networkIdBytesFromPassphrase(
      params.networkPassphrase ?? DEFAULT_NETWORK_PASSPHRASE,
    );
  }

  const contractIdBytes = decodeContractIdBytes(params.channelContractId);
  if (contractIdBytes.length !== 32) {
    throw new Error(
      `channelContractId must decode to 32 bytes, got ${contractIdBytes.length}`,
    );
  }

  const traceBytes = hexToBytes(params.traceRootHex);
  const responseBytes = hexToBytes(params.responseHashHex);
  if (traceBytes.length !== 32) {
    throw new Error(
      `traceRootHex must decode to 32 bytes, got ${traceBytes.length}`,
    );
  }
  if (responseBytes.length !== 32) {
    throw new Error(
      `responseHashHex must decode to 32 bytes, got ${responseBytes.length}`,
    );
  }

  const out = new Uint8Array(VOUCHER_PREIMAGE_V2_LEN);
  out.set(domainBytes, 0);
  out.set(networkIdBytes, 16);
  out.set(contractIdBytes, 48);
  writeBigUInt64BE(out, 80, BigInt(params.channelId));
  writeBigUInt64BE(out, 88, BigInt(params.voucherSeq));
  writeBigUInt64BE(out, 96, BigInt(params.cumulativeTokens));
  writeBigInt128BE(out, 104, BigInt(params.cumulativeAmountStroops));
  out.set(traceBytes, 120);
  out.set(responseBytes, 152);
  return out;
}

export type SignMppVoucherParams = VoucherPreimageParams & {
  voucherVersion?: VoucherVersion;
  networkPassphrase?: string;
  networkIdHex?: string;
  channelContractId?: string;
};

export function signMppVoucher(
  voucherKeypair: Keypair,
  params: SignMppVoucherParams,
): {
  preimage: Uint8Array;
  preimageHex: string;
  clientSigHex: string;
  voucherVersion: VoucherVersion;
} {
  const version: VoucherVersion = params.voucherVersion === 2 ? 2 : 1;
  let preimage: Uint8Array;
  if (version === 2) {
    if (!params.channelContractId) {
      throw new Error("channelContractId is required to sign v2 (184-byte) MPP vouchers.");
    }
    preimage = buildVoucherPreimageV2({
      ...params,
      channelContractId: params.channelContractId,
    });
  } else {
    preimage = buildVoucherPreimage(params);
  }
  const sig = voucherKeypair.sign(preimage);
  return {
    preimage,
    preimageHex: bytesToHex(preimage),
    clientSigHex: bytesToHex(sig),
    voucherVersion: version,
  };
}

/**
 * Headers that prove the channel's voucher key. A relay takes a channel request that agrees to a
 * final charge only with them, because channel ids and client keys are public.
 */
export function signChannelStatusHeaders(key: Keypair, channelId: bigint): Record<string, string> {
  const signedAt = Math.floor(Date.now() / 1000);
  const preimage = new Uint8Array(32);
  preimage.set(asciiEncoder.encode("BTSR_MPP_STATUS1"));
  const numbers = new DataView(preimage.buffer);
  numbers.setBigUint64(16, channelId);
  numbers.setBigUint64(24, BigInt(signedAt));
  return {
    "x-mpp-client-pk": getKeypairEd25519PkHex(key),
    "x-mpp-timestamp": String(signedAt),
    "x-mpp-signature": bytesToHex(key.sign(preimage)),
  };
}

export function getKeypairEd25519PkHex(keypair: Keypair): string {
  return bytesToHex(keypair.rawPublicKey());
}

// ---------------------------------------------------------------------------
// Client-Side Open-Tier Secret & PII Scanner
// ---------------------------------------------------------------------------

export interface SecretFinding {
  id: string;
  severity: "critical" | "warning";
  label: string;
  preview: string;
  advice: string;
}

function redactMatch(raw: string): string {
  const clean = raw.trim();
  if (clean.length <= 10) return `${clean.slice(0, 3)}...`;
  return `${clean.slice(0, 5)}...${clean.slice(-4)}`;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  let shouldDouble = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let digit = Number.parseInt(digits[i], 10);
    if (Number.isNaN(digit)) return false;
    if (shouldDouble) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
    shouldDouble = !shouldDouble;
  }
  return sum % 10 === 0;
}

// Collect each interval before deduplicating findings. Two identical keys in
// a paste must both disappear even when we only show a single warning.
export function removeSensitiveText(prompt: string) {
  const spans: [number, number][] = [];
  const findings = scanPromptForSecrets(prompt, spans);
  // These detectors recognize a header or escaped content without exact raw boundaries.
  if (
    findings.some((f) => f.id === "pem-key" || f.id === "seed-phrase-hint") ||
    (findings.length > 0 && spans.length === 0)
  )
    return "";
  let result = "";
  let cursor = 0;
  for (const [start, end] of spans.sort(([a], [b]) => a - b)) {
    if (start >= cursor) result += prompt.slice(cursor, start) + "[removed]";
    cursor = Math.max(cursor, end);
  }
  return result + prompt.slice(cursor);
}

function unescapeJsonDelimiters(text: string): string {
  return text.replace(/\\(?:[nrt"\\])/g, " ");
}

function scanSingleLayer(
  text: string,
  findings: SecretFinding[],
  seen: Set<string>,
  spans?: [number, number][],
): void {
  const pushFinding = (match: RegExpExecArray, finding: SecretFinding) => {
    spans?.push([match.index, match.index + match[0].length]);
    const key = `${finding.id}:${finding.preview}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(finding);
  };

  // 1. Stellar Ed25519 Secret Seed (S..., 56 base32 chars)
  const stellarSeedRegex = /\bS[A-Z2-7]{55}\b/g;
  for (const m of text.matchAll(stellarSeedRegex)) {
    pushFinding(m, {
      id: "stellar-secret",
      severity: "critical",
      label: "Stellar Secret Key (S...)",
      preview: redactMatch(m[0]),
      advice: "Remove private Stellar keys before sending to an Open-Tier GPU host.",
    });
  }

  // 2. OpenAI / Anthropic / Stripe / Google / Slack / SendGrid / package registry API keys
  const apiKeyRegex =
    /(?<![A-Za-z0-9])(?:sk-(?:ant|proj|live|test)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{12,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|whsec_[A-Za-z0-9+/]{16,}|AIza[0-9A-Za-z_-]{35}|ya29\.[A-Za-z0-9._-]{20,}|GOCSPX-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|xapp-(?=[A-Za-z-]{0,32}\d)[A-Za-z0-9-]{10,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{32,}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|glpat-[A-Za-z0-9_-]{20,})\b/g;
  for (const m of text.matchAll(apiKeyRegex)) {
    pushFinding(m, {
      id: "api-key",
      severity: "critical",
      label: "Secret API Key",
      preview: redactMatch(m[0]),
      advice: "Never transmit live API tokens to plaintext Open-Tier GPU memory.",
    });
  }

  // 3. GitHub Personal Access Tokens
  const githubRegex =
    /(?<![A-Za-z0-9])(?:ghp_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{20,}|gh[ousr]_[A-Za-z0-9]{20,})\b/g;
  for (const m of text.matchAll(githubRegex)) {
    pushFinding(m, {
      id: "github-token",
      severity: "critical",
      label: "GitHub Access Token",
      preview: redactMatch(m[0]),
      advice: "Strip GitHub tokens before sending code snippets to Open-Tier workers.",
    });
  }

  // 4. AWS Access Key IDs
  const awsRegex = /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
  for (const m of text.matchAll(awsRegex)) {
    pushFinding(m, {
      id: "aws-key",
      severity: "critical",
      label: "AWS Access Key ID",
      preview: redactMatch(m[0]),
      advice: "Remove cloud credentials from prompts before streaming.",
    });
  }

  // 5. Bearer JWT tokens
  const jwtRegex = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
  for (const m of text.matchAll(jwtRegex)) {
    pushFinding(m, {
      id: "jwt-token",
      severity: "critical",
      label: "Auth Token (JWT)",
      preview: redactMatch(m[0]),
      advice: "Remove authentication tokens before sending to an external provider.",
    });
  }

  // 6. PEM Private Key Block
  const pemRegex = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
  for (const m of text.matchAll(pemRegex)) {
    pushFinding(m, {
      id: "pem-key",
      severity: "critical",
      label: "Private Key PEM Block",
      preview: m[0].slice(0, 26) + "...",
      advice: "Remove private key material from your prompt.",
    });
  }

  // 7. Seed / recovery phrase mention
  const seedHintRegex =
    /\b(?:seed\s+phrase|recovery\s+phrase|mnemonic\s+phrase|24-word\s+seed|12-word\s+seed)\b/gi;
  for (const m of text.matchAll(seedHintRegex)) {
    pushFinding(m, {
      id: "seed-phrase-hint",
      severity: "warning",
      label: "Possible Recovery / Seed Phrase Reference",
      preview: m[0],
      advice: "Do not paste wallet recovery phrases into Open-Tier inference.",
    });
  }

  // 8. Email addresses (PII). Bound local part to 64 chars to avoid quadratic backtracking on large files.
  const emailRegex = /\b[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
  for (const m of text.matchAll(emailRegex)) {
    pushFinding(m, {
      id: "email-pii",
      severity: "warning",
      label: "Email Address (PII)",
      preview: redactMatch(m[0]),
      advice: "Redact personal email addresses on Open-Tier commodity GPUs.",
    });
  }

  // 9. US SSN pattern
  const ssnRegex = /\b\d{3}-\d{2}-\d{4}\b/g;
  for (const m of text.matchAll(ssnRegex)) {
    pushFinding(m, {
      id: "ssn-pii",
      severity: "critical",
      label: "SSN-Like Identifier",
      preview: "***-**-" + m[0].slice(-4),
      advice: "Remove government ID numbers before sending.",
    });
  }

  // 10. Luhn-valid 15-digit (Amex) or 16-digit card numbers
  const cardRegex = /\b(?:\d[ -]?){14,15}\d\b/g;
  for (const m of text.matchAll(cardRegex)) {
    const digits = m[0].replace(/\D/g, "");
    const validCard =
      (digits.length === 16 || (digits.length === 15 && /^3[47]/.test(digits))) &&
      passesLuhn(digits);
    if (validCard) {
      pushFinding(m, {
        id: "payment-card",
        severity: "critical",
        label: "Payment Card Number",
        preview: `****-****-****-${digits.slice(-4)}`,
        advice: "Remove payment card numbers before sending.",
      });
    }
  }
}

export function scanPromptForSecrets(prompt: string, spans?: [number, number][]): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seen = new Set<string>();
  scanSingleLayer(prompt, findings, seen, spans);
  // Also scan with JSON escape delimiters unwrapped so `\nS...` or `\nsk-...` cannot bypass `\b`.
  const unwrapped = unescapeJsonDelimiters(prompt);
  if (unwrapped !== prompt) {
    scanSingleLayer(unwrapped, findings, seen);
  }
  return findings;
}

// ---------------------------------------------------------------------------
// MPP Wire Protocol HTTP + SSE Client
// ---------------------------------------------------------------------------

// A gateway can respond before it has a usable quote for new chats.
export function providerRate(info: MppInfoResponse | null): bigint {
  if (info?.ready !== true) return 0n;
  const rate = info.price_per_token_stroops;
  return Number.isSafeInteger(rate) && rate > 0 ? BigInt(rate) : 0n;
}

export async function fetchMppInfo(
  workerUrl: string,
  timeoutMs = 8_000,
): Promise<MppInfoResponse> {
  const base = cleanBaseUrl(workerUrl);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/mpp/info`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      throw new Error(
        `MPP info returned HTTP ${res.status}${detail ? `: ${detail}` : ""}`,
      );
    }
    return (await res.json()) as MppInfoResponse;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(`Timed out contacting MPP provider at ${base}.`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    window.clearTimeout(timer);
  }
}

export async function fetchRelayModels(
  workerUrl: string,
  timeoutMs = 8_000,
): Promise<MppRelayModelInfo[]> {
  const base = cleanBaseUrl(workerUrl);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/v1/models`, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) return [];
    const body = (await res.json().catch(() => ({}))) as {
      data?: Array<{
        id?: string;
        owned_by?: string;
        starcast?: {
          bedrock_model_id?: string;
          bedrock_region?: string;
          access_type?: string;
          max_context_tokens?: number;
          max_output_tokens?: number;
          supports_tools?: boolean;
          supports_prompt_caching?: boolean;
          supports_reasoning_effort?: boolean;
          price_per_token_stroops?: number;
          verification_mode?: string;
          usage_rates?: unknown;
          display_name?: string | null;
          is_abliterated?: boolean;
        } & Pick<
          MppRelayModelInfo,
          | "free_tier_enabled"
          | "guest_daily_turns"
          | "guest_max_tokens"
          | "wallet_daily_turns"
          | "wallet_max_tokens"
        >;
      }>;
    };
    if (!Array.isArray(body.data)) return [];
    const out: MppRelayModelInfo[] = [];
    for (const item of body.data) {
      if (!item?.id) continue;
      const sc = item.starcast;
      out.push({
        id: item.id,
        alias: item.id,
        ...(sc?.display_name ? { display_name: sc.display_name } : {}),
        ...(sc?.is_abliterated !== undefined ? { is_abliterated: sc.is_abliterated } : {}),
        bedrock_model_id: sc?.bedrock_model_id,
        provider: item.owned_by?.replace(/^starcast-(?:bedrock-)?/i, ""),
        access_type: sc?.access_type,
        region: sc?.bedrock_region,
        max_context_tokens: sc?.max_context_tokens,
        max_output_tokens: sc?.max_output_tokens,
        supports_tools: sc?.supports_tools,
        supports_prompt_caching: sc?.supports_prompt_caching,
        supports_reasoning_effort: sc?.supports_reasoning_effort,
        price_per_token_stroops: sc?.price_per_token_stroops,
        verification_mode: sc?.verification_mode,
        usage_rates: sc?.usage_rates,
        free_tier_enabled: sc?.free_tier_enabled,
        guest_daily_turns: sc?.guest_daily_turns,
        guest_max_tokens: sc?.guest_max_tokens,
        wallet_daily_turns: sc?.wallet_daily_turns,
        wallet_max_tokens: sc?.wallet_max_tokens,
      });
    }
    return out;
  } catch {
    return [];
  } finally {
    window.clearTimeout(timer);
  }
}

/**
 * Probes `POST /api/mpp/stream` unpaid to retrieve the real `HTTP 402 Payment Required`
 * challenge and `WWW-Authenticate: MPP ...` header.
 */
export async function probeMpp402Challenge(
  workerUrl: string,
  prompt: string,
  maxNewTokens = 96,
  timeoutMs = 10_000,
  model?: string,
): Promise<Mpp402ProbeResult> {
  const base = cleanBaseUrl(workerUrl);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/mpp/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(model ? { model } : {}),
        prompt: prompt.trim() || "Explain Stellar Protocol 30 MPP channels.",
        max_new_tokens: maxNewTokens,
      }),
      signal: controller.signal,
    });

    const wwwAuth =
      res.headers.get("WWW-Authenticate") ??
      res.headers.get("www-authenticate") ??
      "";

    const body = (await res.json().catch(() => ({}))) as {
      error?: string;
      detail?: string;
      mpp_challenge?: Mpp402Challenge;
    };

    if (res.status !== 402 || !body.mpp_challenge || !wwwAuth.startsWith("MPP ")) {
      throw new Error(
        `Expected HTTP 402 MPP challenge from ${base}/api/mpp/stream, got HTTP ${res.status}${
          body.detail ? `: ${body.detail}` : ""
        }`,
      );
    }

    return {
      status: res.status,
      wwwAuthenticate: wwwAuth,
      error: body.error ?? "payment_required",
      challenge: body.mpp_challenge,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw new Error(`Timed out probing HTTP 402 challenge at ${base}.`);
    }
    throw err instanceof Error ? err : new Error(String(err));
  } finally {
    window.clearTimeout(timer);
  }
}

export interface MppVoucherPostRequest {
  stream_id: string;
  channel_id: number;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  trace_root_hex: string;
  response_hash_hex: string;
  client_sig_hex: string;
  voucher_version?: VoucherVersion;
}

export interface VaultVoucherPostRequest {
  stream_id: string;
  vault_id: number;
  lease_id: number;
  model_slot: number;
  voucher_seq: number;
  cumulative_amount_stroops: number;
  trace_root_hex: string;
  response_hash_hex: string;
  client_sig_hex: string;
}

export interface MppVoucherPostResponse {
  vault_id?: number;
  lease_id?: number;
  lease_renew_suggested?: boolean;
  ok: boolean;
  verified_ed25519: boolean;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  is_final_settlement_voucher: boolean;
}

export async function postMppVoucher(
  workerUrl: string,
  payload: MppVoucherPostRequest | VaultVoucherPostRequest,
  timeoutMs = 15_000,
): Promise<MppVoucherPostResponse> {
  const base = cleanBaseUrl(workerUrl);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${base}/api/mpp/voucher`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const j = (await res.json()) as { detail?: string };
        if (j.detail) detail = j.detail;
      } catch {
        const t = await res.text().catch(() => "");
        if (t) detail = t;
      }
      throw new Error(`MPP voucher rejected: ${detail}`);
    }
    return (await res.json()) as MppVoucherPostResponse;
  } finally {
    window.clearTimeout(timer);
  }
}

export async function syncMppTopUp(
  workerUrl: string,
  channelId: bigint,
  depositStroops: bigint,
  clientEd25519PkHex: string,
): Promise<MppTopUpResult | null> {
  const response = await fetch(`${cleanBaseUrl(workerUrl)}/api/mpp/channel/topup`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      channel_id: Number(channelId),
      new_deposit_stroops: Number(depositStroops),
      client_ed25519_pk_hex: clientEd25519PkHex,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  // If the gateway has no in-memory session for this channel yet (e.g., before turn 1
  // or after a gateway restart), return null so the next `/api/mpp/stream` carries `deposit_stroops`.
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`Top-up sync failed (HTTP ${response.status})`);
  const result: MppTopUpResult = await response.json();
  if (
    !result.ok ||
    result.channel_id !== Number(channelId) ||
    result.deposit_stroops !== Number(depositStroops)
  ) {
    throw new Error("Provider deposit does not match the channel.");
  }
  return result;
}

export async function stopMppStream(workerUrl: string, streamId: string) {
  // Keep the SSE reader open until the provider commits the partial answer.
  const response = await fetch(
    `${cleanBaseUrl(workerUrl)}/api/mpp/stream/${encodeURIComponent(streamId)}/stop`,
    { method: "POST", signal: AbortSignal.timeout(10_000) },
  );
  if (!response.ok) throw new Error(`Stop failed (HTTP ${response.status})`);
}

export async function fetchMppDisputeBundle(
  workerUrl: string,
  streamId: string,
  timeoutMs = 20_000,
): Promise<MppDisputeBundle> {
  const base = cleanBaseUrl(workerUrl);
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    // Use POST JSON body (matching PR #4 CLI conventions) so stream_id stays out of URL logs.
    const res = await fetch(`${base}/api/mpp/dispute-bundle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stream_id: streamId }),
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const j = (await res.json()) as { detail?: string };
        if (j.detail) detail = j.detail;
      } catch {
        const t = await res.text().catch(() => "");
        if (t) detail = t;
      }
      throw new Error(`Dispute bundle fetch failed: ${detail}`);
    }
    return (await res.json()) as MppDisputeBundle;
  } finally {
    window.clearTimeout(timer);
  }
}

interface StreamRequest {
  workerUrl: string;
  model?: string;
  prompt?: string;
  messages?: MppChatMessage[];
  maxNewTokens: number;
  reasoningEffort?: "low" | "medium" | "high" | "max";
  idleTimeoutMs?: number;
  signal?: AbortSignal;
  onMeta?: (meta: MppStreamMetaEvent) => void;
  onStatus?: (status: MppStreamStatusEvent) => void;
  onSources?: (sources: MppStreamSourcesEvent) => void;
  onToken?: (token: MppStreamTokenEvent) => void;
  onVoucherAck?: (ack: MppVoucherAckEvent) => void;
  onReceipt?: (receipt: MppStreamReceiptEvent) => void;
  onErrorEvent?: (err: { error: string; detail: string; freeQuota?: unknown }) => void;
}

/** Asks for a reply that the relay pays for. It names no payment, and a wallet only by its proof. */
interface FreeStream extends StreamRequest {
  free: Partial<FreeProof>;
}

interface PaidStream extends StreamRequest {
  free?: undefined;
  priorChannelTokens?: number;
  priorVoucher?: MppPriorVoucherPayload;
  /** Pays from a channel, or from a vault lease when `vault` is set. */
  channelId?: bigint;
  vault?: {
    lease: ReturnType<typeof leaseWire>;
    priorAmount: bigint;
    priorVoucher?: Omit<MppPriorVoucherPayload, "cumulative_tokens"> & { model_slot: number };
  };
  clientEd25519PkHex: string;
  depositStroops?: bigint;
  pricePerTokenStroops: bigint;
  voucherCadenceTokens: number;
  strictVouchers?: boolean;
  simulateFraud: boolean;
  fraudLayer: number;
  fraudRow: number;
  fraudDeltaQ10: number;
  /** Agrees to a relay's final charge at these rates. */
  usageRates?: UsageRates;
  /** A channel's voucher key, which signs a request that agrees to a charge. */
  channelKey?: Keypair;
  /** The stream broke off, and its receipt is being asked for. */
  onLost?: () => void;
}

export type StreamMppInferenceParams = PaidStream | FreeStream;

function parseSseFrame(rawFrame: string): { event: string; data: string } | null {
  const lines = rawFrame.split(/\r?\n/);
  let eventName = "message";
  const dataLines: string[] = [];

  for (const line of lines) {
    if (!line || line.startsWith(":")) {
      continue;
    }
    const colonIdx = line.indexOf(":");
    const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
    let value = colonIdx === -1 ? "" : line.slice(colonIdx + 1);
    if (value.startsWith(" ")) {
      value = value.slice(1);
    }
    if (field === "event") {
      eventName = value.trim();
    } else if (field === "data") {
      dataLines.push(value);
    }
  }

  if (dataLines.length === 0) return null;
  return { event: eventName, data: dataLines.join("\n") };
}

/**
 * How long a relay may take over the final cost of a reply its buyer left. It reads on from the
 * provider for 30 seconds, or up to 40 if its host set that (`MPP_STOP_WAIT_SEC`), and says nothing
 * about the reply before that.
 */
export const FINAL_COST_WAIT_MS = 45_000;

/** Waits for `work` until `signal` aborts. The work goes on: a signed voucher should still arrive. */
export function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  reason = "Stopped waiting for the provider.",
): Promise<T> {
  const aborted = new Promise<never>((_, reject) => {
    const stop = () => reject(new Error(reason));
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
  });
  return Promise.race([work, aborted]);
}

/** The receipt of a finished reply, or null when the host has none to give. */
export async function fetchMppReceipt(
  workerUrl: string,
  streamId: string,
  timeoutMs = 8_000,
  signal?: AbortSignal,
): Promise<MppStreamReceiptEvent | null> {
  if (signal?.aborted) return null;
  const controller = new AbortController();
  const abort = () => controller.abort();
  const timer = window.setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const res = await fetch(`${cleanBaseUrl(workerUrl)}/api/mpp/receipt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stream_id: streamId }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const receipt = (await res.json()) as MppStreamReceiptEvent | null;
    return receipt?.stream_id === streamId ? receipt : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}

/** What a paid request says about its channel or lease, its price and its test mismatch. */
const paymentTerms = (params: PaidStream) => ({
  ...(params.vault
    ? {
        vault_lease: params.vault.lease,
        expected_prior_lease_amount_stroops: Number(params.vault.priorAmount),
        ...(params.vault.priorVoucher ? { prior_voucher: params.vault.priorVoucher } : {}),
      }
    : {
        expected_prior_channel_tokens: params.priorChannelTokens,
        ...(params.priorVoucher ? { prior_voucher: params.priorVoucher } : {}),
        channel_id: Number(params.channelId),
        deposit_stroops: Number(params.depositStroops),
      }),
  client_ed25519_pk_hex: params.clientEd25519PkHex,
  price_per_token_stroops: Number(params.pricePerTokenStroops),
  voucher_cadence_tokens: params.voucherCadenceTokens,
  strict_vouchers: params.strictVouchers ?? false,
  simulate_fraud: params.simulateFraud,
  fraud_layer: params.fraudLayer,
  fraud_row: params.fraudRow,
  fraud_delta_q10: params.fraudDeltaQ10,
  ...(params.usageRates ? { usage_rates: params.usageRates } : {}),
});

/**
 * Streams live Qwen3 SSE tokens over `POST /api/mpp/stream`,
 * handling arbitrary chunk boundaries cleanly via `ReadableStream`.
 */
export async function streamMppInference(
  params: StreamMppInferenceParams,
): Promise<{
  meta: MppStreamMetaEvent | null;
  receipt: MppStreamReceiptEvent | null;
  fetched: boolean;
}> {
  const base = cleanBaseUrl(params.workerUrl);
  const paid = params.free ? undefined : params;
  const idleMs = params.idleTimeoutMs ?? 90_000;
  const controller = new AbortController();
  let timedOut = false;
  let idleTimer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, idleMs);
  const resetIdle = () => {
    window.clearTimeout(idleTimer);
    idleTimer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleMs);
  };
  const onExternalAbort = () => controller.abort();
  if (params.signal) {
    if (params.signal.aborted) controller.abort();
    else params.signal.addEventListener("abort", onExternalAbort, { once: true });
  }

  let res: Response;
  try {
    res = await fetch(`${base}/api/mpp/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...(paid?.usageRates && !paid.vault && paid.channelKey
          ? signChannelStatusHeaders(paid.channelKey, paid.channelId!)
          : {}),
      },
      body: JSON.stringify({
        ...(params.model ? { model: params.model } : {}),
        prompt: params.prompt,
        messages: params.messages,
        max_new_tokens: params.maxNewTokens,
        ...(params.reasoningEffort ? { reasoning_effort: params.reasoningEffort } : {}),
        ...(params.free
          ? {
              free_tier: true,
              ...params.free,
            }
          : paymentTerms(params)),
      }),
      signal: controller.signal,
    });
  } catch (err) {
    window.clearTimeout(idleTimer);
    params.signal?.removeEventListener("abort", onExternalAbort);
    if (timedOut) {
      throw new Error("The provider took too long to respond. Retry or check Settings.");
    }
    if (controller.signal.aborted) {
      throw new Error("Stream cancelled before the provider finished.");
    }
    throw err;
  }

  if (!res.ok) {
    window.clearTimeout(idleTimer);
    params.signal?.removeEventListener("abort", onExternalAbort);
    let detail = `HTTP ${res.status}`;
    let errorCode: string | undefined;
    let promptTokens: number | undefined;
    let maxModelLen: number | undefined;
    let challenge: Partial<Mpp402Challenge> | undefined;
    let unpaid: { streamId?: string; amount?: number } | undefined;
    let freeQuota: unknown;
    try {
      const json = (await res.json()) as {
        detail?: string;
        error?: string;
        error_code?: string;
        prompt_tokens?: number;
        max_model_len?: number;
        mpp_challenge?: Partial<Mpp402Challenge>;
        unpaid_stream_id?: string;
        unpaid_amount_stroops?: number;
        free_quota?: unknown;
      };
      freeQuota = json.free_quota;
      unpaid = { streamId: json.unpaid_stream_id, amount: json.unpaid_amount_stroops };
      challenge = json.mpp_challenge;
      detail = json.detail ?? json.error ?? detail;
      errorCode = json.error_code ?? json.error;
      promptTokens = json.prompt_tokens;
      maxModelLen = json.max_model_len;
    } catch {
      const text = await res.text().catch(() => "");
      if (text) detail = text;
    }
    if (errorCode === "context_length_exceeded") {
      throw new ContextLengthError(detail, promptTokens, maxModelLen);
    }
    throw new StreamRejected(
      paid ? `MPP stream rejected (${res.status}): ${detail}` : detail,
      res.status,
      errorCode ?? "",
      challenge,
      unpaid,
      freeQuota,
    );
  }

  if (!res.body) {
    window.clearTimeout(idleTimer);
    params.signal?.removeEventListener("abort", onExternalAbort);
    throw new Error("Browser response stream unavailable for SSE streaming.");
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let finalMeta: MppStreamMetaEvent | null = null;
  let finalReceipt: MppStreamReceiptEvent | null = null;
  // Set when the stream itself failed, never when one of the caller's checks did.
  let broken = false;
  let trailing = false;
  // The receipt came from asking for it, so it may count pieces that never arrived.
  let fetched = false;
  // A charge is due only with its receipt, so ask once for one that got lost.
  const lostReceipt = async () => {
    const streamId = finalMeta?.stream_id;
    if (!paid?.usageRates || !streamId) return null;
    if (finalReceipt || params.signal?.aborted) return finalReceipt;
    paid.onLost?.();
    const receipt = await fetchMppReceipt(base, streamId, FINAL_COST_WAIT_MS, params.signal);
    fetched = !!receipt;
    return receipt;
  };

  const dispatchFrame = (rawFrame: string) => {
    const parsed = parseSseFrame(rawFrame);
    if (!parsed) return;
    let payload: unknown;
    try {
      payload = JSON.parse(parsed.data);
    } catch {
      broken ||= trailing;
      throw new Error("Malformed MPP stream frame.");
    }

    if (parsed.event === "meta") {
      const meta = payload as MppStreamMetaEvent;
      finalMeta = meta;
      params.onMeta?.(meta);
    } else if (parsed.event === "status") {
      params.onStatus?.(payload as MppStreamStatusEvent);
    } else if (parsed.event === "sources") {
      params.onSources?.(payload as MppStreamSourcesEvent);
    } else if (parsed.event === "token") {
      params.onToken?.(payload as MppStreamTokenEvent);
    } else if (parsed.event === "voucher_ack") {
      params.onVoucherAck?.(payload as MppVoucherAckEvent);
    } else if (parsed.event === "receipt") {
      const receipt = payload as MppStreamReceiptEvent;
      finalReceipt = receipt;
      params.onReceipt?.(receipt);
    } else if (parsed.event === "error") {
      const errObj = payload as { error?: string; detail?: string; free_quota?: unknown };
      const detail = errObj.detail || errObj.error || "Unknown MPP stream error";
      params.onErrorEvent?.({
        error: errObj.error || "stream_error",
        detail,
        freeQuota: errObj.free_quota,
      });
      if (errObj.error === "context_length_exceeded") {
        throw new ContextLengthError(detail);
      }
      broken = true;
      throw new Error(detail);
    }
  };

  try {
    while (true) {
      resetIdle();
      const { value, done } = await reader.read().catch((error: unknown) => {
        broken = true;
        throw error;
      });
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // Split on complete SSE event delimiters (\r\n\r\n or \n\n)
      let boundaryMatch = buffer.match(/\r?\n\r?\n/);
      while (boundaryMatch && boundaryMatch.index !== undefined) {
        const frameEnd = boundaryMatch.index;
        const delimiterLen = boundaryMatch[0].length;
        const rawFrame = buffer.slice(0, frameEnd);
        buffer = buffer.slice(frameEnd + delimiterLen);
        dispatchFrame(rawFrame);
        boundaryMatch = buffer.match(/\r?\n\r?\n/);
      }
    }

    // Flush any remaining decoded bytes and trailing frame
    buffer += decoder.decode();
    if (buffer.trim().length > 0) {
      trailing = true;
      dispatchFrame(buffer);
    }
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    const receipt = broken ? await lostReceipt() : null;
    if (receipt) return { meta: finalMeta, receipt, fetched };
    if (timedOut) {
      throw new Error(
        `The stream stalled waiting for tokens. Retry${paid ? " or settle the channel" : ""}.`,
      );
    }
    if (controller.signal.aborted && !(error instanceof ContextLengthError)) {
      throw new Error("Stream cancelled before the provider finished.");
    }
    throw error;
  } finally {
    window.clearTimeout(idleTimer);
    params.signal?.removeEventListener("abort", onExternalAbort);
    reader.releaseLock();
  }

  const receipt = finalReceipt ?? (await lostReceipt());
  return { meta: finalMeta, receipt, fetched };
}
