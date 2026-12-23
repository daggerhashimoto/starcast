/**
 * HTTP 402 + SSE Streaming + Off-Chain Ed25519 Voucher client for Starcast MPP Providers
 * (`ml/colab_qwen30b_vllm_server.py`, aligned with `docs/SPEC.md`).
 */

import type { Keypair } from "@stellar/stellar-sdk";
import { validateProviderBaseUrl } from "./config.js";
import type { OpmlFraudProofPayload } from "./stellar.js";
import { signChannelStatusHeaders, signChannelTopUpHeaders } from "./voucher.js";

/** Limit for short provider calls: they share one queue, so a silent provider must not hold it. */
export const PROVIDER_REQUEST_TIMEOUT_MS = 20_000;
/** Longest silence allowed inside a stream (covers strict voucher waits and trace generation). */
const STREAM_IDLE_TIMEOUT_MS = 90_000;
/**
 * Longest wait for the bill of a reply that was stopped or dropped. A relay first reads on from its
 * provider, by default for up to 30 seconds.
 */
export const RELAY_BILL_TIMEOUT_MS = 45_000;

const warnedInsecureOrigins = new Set<string>();

export function resolveProviderBaseUrl(providerUrl: string): string {
  const { baseUrl, insecureRemoteHttp } = validateProviderBaseUrl(providerUrl);
  if (insecureRemoteHttp) {
    const origin = new URL(baseUrl).origin;
    if (!warnedInsecureOrigins.has(origin)) {
      warnedInsecureOrigins.add(origin);
      process.stderr.write(
        `[warning] Provider ${origin} uses plaintext HTTP over a non-loopback host; prompts, tool outputs, and signed headers are exposed in transit. Prefer https://.\n`,
      );
    }
  }
  return baseUrl;
}

export async function fetchProviderNoRedirect(url: string, init: RequestInit): Promise<Response> {
  let resp: Response;
  try {
    resp = await fetch(url, { ...init, redirect: "error" });
  } catch (err) {
    const causeMsg =
      err instanceof Error && err.cause instanceof Error
        ? err.cause.message
        : err instanceof Error
          ? err.message
          : String(err);
    if (/redirect/i.test(causeMsg)) {
      throw new Error(
        `Provider attempted an HTTP redirect for ${url}; redirects are refused to prevent credential/prompt forwarding.`,
      );
    }
    throw err;
  }
  if (resp.status >= 300 && resp.status < 400) {
    throw new Error(
      `Provider responded with HTTP ${resp.status} redirect for ${url}; redirects are refused to prevent credential/prompt forwarding.`,
    );
  }
  if (!resp.body || !init.signal) return resp;
  // With `redirect: "error"`, a garbage collection can make Node 22 forget the signal once the
  // headers are in. The body gets it as well, so that no time limit or stop is lost.
  const body = resp.body.pipeThrough(new TransformStream(), { signal: init.signal });
  return new Response(body, { status: resp.status, headers: resp.headers });
}

/** The provider answered a voucher POST with an HTTP error, so it did not record the voucher. */
export class MppVoucherRejectedError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`POST /api/mpp/voucher rejected (HTTP ${status}): ${body.slice(0, 400)}`);
    this.name = "MppVoucherRejectedError";
  }
}

/** The provider answered the stream request with an HTTP error instead of starting a stream. */
export class MppStreamRejectedError extends Error {
  readonly errorCode?: string;
  readonly promptTokens?: number;
  readonly maxModelLen?: number;
  /** With `final_charge_unpaid`: the reply that still owes, if the relay named it. */
  readonly unpaidStreamId?: string;

  constructor(
    readonly status: number,
    message: string,
    opts?: { errorCode?: string; promptTokens?: number; maxModelLen?: number; unpaidStreamId?: string },
  ) {
    super(message);
    this.name = "MppStreamRejectedError";
    this.errorCode = opts?.errorCode;
    this.promptTokens = opts?.promptTokens;
    this.maxModelLen = opts?.maxModelLen;
    this.unpaidStreamId = opts?.unpaidStreamId;
  }
}

/** USDC units (0.0000001) per million tokens, margin included. */
export interface MppTokenRates {
  input_stroops_per_1m: number;
  cache_read_stroops_per_1m: number;
  cache_write_stroops_per_1m: number;
  output_stroops_per_1m: number;
}

export interface MppUsageRates extends MppTokenRates {
  /** Replaces all four rates for a request whose total input is more than `over_tokens`. */
  long_prompt: (MppTokenRates & { over_tokens: number }) | null;
}

export type MppFinalChargeMode = "off" | "optional" | "required";

/** The three input counts never overlap. */
export interface MppFinalChargeUsage {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  /** The part of `output_tokens` that was not streamed, as the provider reports it. */
  hidden_thinking_tokens: number;
}

/** A relay's charge for input and hidden thinking, offered on a receipt (docs/SPEC.md). */
export interface MppFinalCharge {
  units: number;
  amount_stroops: number;
  cost_stroops: number;
  streamed_cumulative_tokens: number;
  streamed_cumulative_amount_stroops: number;
  usage: MppFinalChargeUsage;
  usage_rates: MppUsageRates;
  long_prompt_applied: boolean;
}

export interface MppAdvertisedModel {
  id: string;
  alias?: string;
  bedrock_model_id?: string;
  provider?: string;
  access_type?: string;
  region?: string;
  max_context_tokens?: number;
  max_output_tokens?: number;
  supports_tools?: boolean;
  supports_prompt_caching?: boolean;
  cache_min_tokens?: number | null;
  price_per_token_stroops?: number;
  model_price_per_token_stroops?: number;
  input_price_per_token_stroops?: number;
  output_price_per_token_stroops?: number;
  verification_mode?: string;
  requires_anthropic_use_case?: boolean;
  usage_rates?: MppUsageRates;
}

export interface MppBedrockUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  cache_read_input_tokens?: number;
  cache_write_input_tokens?: number;
  reasoning_chunks?: number;
  redacted_reasoning_blocks?: number;
  /** True only when the upstream provider reported these counts. */
  metadata_usage_received?: boolean;
}

export interface MppProviderInfo {
  protocol: string;
  protocol_version: number;
  voucher_version?: number;
  network_passphrase?: string;
  network_id_hex?: string;
  channel_tier?: string;
  settlement_mode?: string;
  privacy_tier: string;
  privacy_note: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  bedrock_region?: string;
  bedrock_model_id?: string;
  prompt_caching_enabled?: boolean;
  models?: MppAdvertisedModel[];
  final_charge?: MppFinalChargeMode;
  provider_address: string;
  channel_contract_id: string;
  opml_judge_id: string;
  model_slot: number;
  model_id: string;
  num_layers: number;
  d_model: number;
  quant_scheme: number;
  weights_root: string;
  price_per_token_stroops: number;
  /** Stellar Asset Contract the gateway accepts deposits in. Missing on older gateways that charge in XLM. */
  token_contract_id?: string;
  asset_code?: string;
  voucher_cadence_tokens: number;
  max_new_tokens_cap?: number;
  max_model_len?: number;
  supports_tools?: boolean;
  /** The gateway takes `mpp-vault` leases as well as channels. */
  supports_vault?: boolean;
  vault_contract_id?: string;
  lease_signer_pk_hex?: string;
  gpu_name: string;
  device: string;
  ready: boolean;
  mock_mode: boolean;
  ed25519_backend: string;
}

export interface MppChallengePayload {
  protocol: string;
  voucher_version?: number;
  network_passphrase?: string;
  network_id_hex?: string;
  channel_tier?: string;
  settlement_mode?: string;
  channel_contract_id: string;
  opml_judge_id: string;
  provider_address: string;
  model_slot: number;
  model_id: string;
  bedrock_model_id?: string;
  weights_root: string;
  privacy_tier?: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  price_per_token_stroops: number;
  token_contract_id?: string;
  asset_code?: string;
  voucher_cadence_tokens: number;
  suggested_deposit_stroops: number;
  final_charge?: MppFinalChargeMode;
  usage_rates?: MppUsageRates;
}

export type PaymentTokenErrorCode = "token_mismatch" | "token_missing";

/** A host charges in a token other than the one this client pays in. Nothing was deposited. */
export class PaymentTokenError extends Error {
  readonly code: PaymentTokenErrorCode;
  readonly advertised: string | null;
  readonly configured: string;

  constructor(code: PaymentTokenErrorCode, message: string, advertised: string | null, configured: string) {
    super(message);
    this.name = "PaymentTokenError";
    this.code = code;
    this.advertised = advertised;
    this.configured = configured;
  }
}

/**
 * Refuse a host before anything is locked unless every `token_contract_id` it advertised (from
 * `/api/mpp/info`, its 402 challenge or `/api/vault/info`) is the token this client pays in.
 * A host that advertises none runs an older version that charges in XLM.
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
      `${host} charges in token ${foreign}, but this client pays in ${configured} (${assetCode}). Nothing was deposited. Pass --token-contract ${foreign} (with STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER) only if you trust that token.`,
      foreign,
      configured,
    );
  }
}

export interface Mpp402ProbeResult {
  status: number;
  wwwAuthenticate: string;
  error: string;
  challenge: MppChallengePayload;
}

export interface MppToolDefinition {
  type: "function";
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean | null;
  };
}

/** Values that Tier B relays accept in `reasoning_effort`. */
export type MppReasoningEffort = "low" | "medium" | "high" | "max";

export type MppToolChoice =
  | "auto"
  | "none"
  | "required"
  | {
      type: "function";
      function: { name: string };
    };

export interface MppToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export interface MppToolCallDelta {
  index: number;
  id?: string;
  type?: "function";
  function?: {
    name?: string;
    arguments?: string;
  };
}

export type MppChatMessage =
  | {
      role: "system" | "user";
      content: string;
    }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: MppToolCall[];
    }
  | {
      role: "tool";
      tool_call_id: string;
      content: string;
      name?: string;
    };

/** Lease tier as the Coordinator and gateways spell it in JSON. */
export type MppLeaseTier = "opml_verified" | "unverified_relay";

/** Router-signed lease ticket (`STARCAST_VLT_LS1`) that funds a stream from an `mpp-vault`. */
export interface MppVaultLeaseTicket {
  vault_id: number;
  vault_contract_id: string;
  provider: string;
  lease_id: number;
  tier: MppLeaseTier;
  cap_stroops: number;
  expiry_ledger: number;
  router_signer_pk_hex: string;
  router_sig_hex: string;
}

export interface MppPriorVoucherPayload {
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  trace_root_hex: string;
  response_hash_hex: string;
  client_sig_hex: string;
}

/** A stream is paid from a payment channel or from a vault lease, never both. */
type MppStreamFunding =
  | {
      channelId: number;
      depositStroops: number;
      expectedPriorChannelTokens?: number;
      /** The channel's key. Agreeing to a final charge on a channel takes its signature. */
      channelKey?: Keypair;
      vaultLease?: undefined;
    }
  | {
      vaultLease: MppVaultLeaseTicket;
      /** Lease-wide spend so far; the gateway answers 409 `lease_total_mismatch` if it disagrees. */
      expectedPriorLeaseAmountStroops: number;
    };

export type MppStreamParams = MppStreamCommonParams & MppStreamFunding;

interface MppStreamCommonParams {
  model?: string;
  prompt?: string;
  messages?: MppChatMessage[];
  tools?: MppToolDefinition[];
  toolChoice?: MppToolChoice;
  parallelToolCalls?: boolean;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  reasoningEffort?: MppReasoningEffort;
  clientEd25519PkHex: string;
  pricePerTokenStroops: number;
  maxNewTokens: number;
  simulateFraud: boolean;
  fraudLayer?: number;
  fraudRow?: number;
  fraudDeltaQ10?: number;
  voucherCadenceTokens: number;
  strictVouchers: boolean;
  systemPrompt?: string;
  priorVoucher?: MppPriorVoucherPayload;
  /** Agrees to the relay's final charge at exactly these published rates. */
  usageRates?: MppUsageRates;
  signal?: AbortSignal;
  idleTimeoutMs?: number;
}

export interface MppMetaEvent {
  stream_id: string;
  /** Null when a vault lease pays for the stream. */
  channel_id: number | null;
  turn_index?: number;
  prior_channel_tokens?: number;
  prompt_tokens?: number;
  protocol: string;
  model_slot: number;
  model_id: string;
  bedrock_model_id?: string;
  bedrock_region?: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  weights_root: string;
  price_per_token_stroops: number;
  deposit_stroops: number;
  voucher_cadence_tokens: number;
  strict_vouchers: boolean;
  max_new_tokens: number;
  privacy_tier: string;
  simulate_fraud: boolean;
  usage_rates?: MppUsageRates;
}

export interface MppTokenEvent {
  stream_id: string;
  seq: number;
  token_text: string;
  tool_call_delta?: MppToolCallDelta;
  turn_tokens?: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  elapsed_ms: number;
  in_think: boolean;
  needs_voucher: boolean;
}

/** Lease headroom that the gateway reports on vault streams. */
interface MppLeaseHeadroom {
  lease_remaining_stroops?: number;
  /** At least 80% of the lease cap is spent. */
  lease_renew_suggested?: boolean;
}

export interface MppVoucherAckEvent extends MppLeaseHeadroom {
  stream_id: string;
  channel_id?: number;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  verified_ed25519: boolean;
  is_final_settlement_voucher: boolean;
}

export interface MppReceiptEvent extends MppLeaseHeadroom {
  stream_id: string;
  channel_id: number | null;
  /** Both set when a vault lease pays for the stream. */
  vault_id?: number;
  lease_id?: number;
  turn_index?: number;
  prior_channel_tokens?: number;
  prompt_tokens?: number;
  turn_tokens?: number;
  turn_amount_stroops?: number;
  channel_cumulative_tokens?: number;
  channel_cumulative_amount_stroops?: number;
  /** Vault streams report lease-wide totals in place of the `channel_cumulative_*` fields. */
  lease_cumulative_tokens?: number;
  lease_cumulative_amount_stroops?: number;
  stopped?: boolean;
  finish_reason?: string;
  tool_calls?: MppToolCall[];
  model_slot: number;
  model_id?: string;
  bedrock_model_id?: string;
  bedrock_region?: string;
  verification_mode?: string;
  supports_opml_dispute?: boolean;
  privacy_tier?: string;
  bedrock_stop_reason?: string | null;
  bedrock_usage?: MppBedrockUsage;
  weights_root: string;
  prompt_hash: string;
  response_hash: string;
  trace_root: string;
  layer_hashes: string[];
  /** Offered, not paid: `turn_amount_stroops` and every cumulative total already include it. */
  final_charge?: MppFinalCharge;
  tokens_streamed: number;
  cumulative_amount_stroops: number;
  elapsed_ms: number;
  tok_per_sec: number;
  bait_and_switch_tampered: boolean;
  tampered_layer: number | null;
  tampered_row: number | null;
  fraud_delta_q10: number;
  full_text: string;
  think_text: string;
  answer_text: string;
  latest_voucher: Record<string, unknown> | null;
}

export interface MppTopUpResponse {
  ok: boolean;
  channel_id: number;
  deposit_stroops: number;
  remaining_stroops: number;
  remaining_tokens: number;
}

export interface MppErrorEvent {
  stream_id?: string;
  error: string;
  detail: string;
  cumulative_tokens?: number;
  required_tokens?: number;
}

export type MppVoucherPostPayload = MppVoucherFields &
  ({ channel_id: number } | { vault_id: number; lease_id: number; model_slot: number });

interface MppVoucherFields {
  stream_id: string;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  trace_root_hex: string;
  response_hash_hex: string;
  client_sig_hex: string;
}

export interface MppVoucherPostResponse extends MppLeaseHeadroom {
  ok: boolean;
  verified_ed25519: boolean;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  is_final_settlement_voucher: boolean;
}

export interface MppDisputeBundle {
  stream_id: string;
  channel_id: number;
  model_slot: number;
  model_id: string;
  num_layers: number;
  d_model: number;
  quant_scheme: number;
  hash_scheme: string;
  weights_root: string;
  model_weights_root: string;
  prompt_hash: string;
  response_hash: string;
  reasoning_hash: string;
  trace_root: string;
  worker_trace_root: string;
  honest_trace_root: string;
  layer_hashes: string[];
  worker_layer_hashes: string[];
  honest_layer_hashes: string[];
  /** Merkle proof of each worker layer hash against `worker_trace_root`. Older gateways omit it. */
  worker_layer_proofs?: string[][];
  tampered: boolean;
  tampered_layer: number | null;
  tampered_row: number | null;
  divergence_layer: number | null;
  fraud_delta_q10: number;
  layer_idx: number;
  row_idx: number;
  input_max_abs_q10: number;
  input_qx_hex: string;
  weight_row_hex: string;
  eff_scale: number;
  claimed_y_q10: number;
  computed_y_q10: number;
  output_rows_root: string;
  weight_proof: string[];
  trace_layer_proof: string[];
  output_row_proof: string[];
  fraud_proof: OpmlFraudProofPayload;
  latest_voucher: Record<string, unknown> | null;
}

export interface MppStreamHandlers {
  onMeta?: (evt: MppMetaEvent) => void | Promise<void>;
  onToken?: (evt: MppTokenEvent) => void | Promise<void>;
  onVoucherAck?: (evt: MppVoucherAckEvent) => void | Promise<void>;
  onReceipt?: (evt: MppReceiptEvent) => void | Promise<void>;
  onError?: (evt: MppErrorEvent) => void | Promise<void>;
}

export async function fetchMppInfo(providerUrl: string): Promise<MppProviderInfo> {
  const base = resolveProviderBaseUrl(providerUrl);
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/info`, {
    method: "GET",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`GET ${base}/api/mpp/info failed (HTTP ${resp.status}): ${text.slice(0, 300)}`);
  }
  return (await resp.json()) as MppProviderInfo;
}

/**
 * UTF-8 bytes of the messages and tools that `streamMppInference` sends, counted as a relay counts
 * them when it sets input aside.
 */
export function sentInputBytes(
  params: Pick<MppStreamCommonParams, "prompt" | "messages" | "tools" | "systemPrompt">,
): number {
  const messages: unknown[] = params.messages?.length
    ? params.messages
    : [{ role: "user", content: params.prompt ?? "" }];
  const system = params.systemPrompt ? [{ role: "system", content: params.systemPrompt }] : [];
  const sent = { messages: [...system, ...messages], tools: params.tools ?? [] };
  return Buffer.byteLength(JSON.stringify(sent), "utf8");
}

const RECEIPT_RETRY_DELAY_MS = 500;

/** The receipt of a finished reply, for a stream that broke off before it arrived. Null if none. */
export async function fetchMppReceipt(
  providerUrl: string,
  streamId: string,
): Promise<MppReceiptEvent | null> {
  const base = resolveProviderBaseUrl(providerUrl);
  // A relay that is still billing the reply answers when it is done.
  const signal = AbortSignal.timeout(RELAY_BILL_TIMEOUT_MS);
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const resp = await fetchProviderNoRedirect(`${base}/api/mpp/receipt`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ stream_id: streamId }),
        signal,
      });
      if (resp.ok) return (await resp.json()) as MppReceiptEvent;
    } catch {
      // The provider may only be briefly out of reach.
    }
    // The relay may still be finishing the reply.
    if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, RECEIPT_RETRY_DELAY_MS));
  }
  return null;
}

/** The relay's refusal over an owed charge, plus why this client cannot pay it from here. */
export function unpayableChargeError(
  refusal: MppStreamRejectedError,
  advice: string,
): MppStreamRejectedError {
  return new MppStreamRejectedError(refusal.status, `${refusal.message} ${advice}`, {
    errorCode: refusal.errorCode,
    unpaidStreamId: refusal.unpaidStreamId,
  });
}

/**
 * `streamMppInference`, plus: a turn that agreed to a final charge and lost its stream before the
 * receipt asks for it by stream id, so the reply is checked and paid as usual. `lost` returns null
 * when that must not happen, e.g. after the caller cancelled. A receipt fetched like this is marked
 * `recovered`: it may count pieces that never arrived, which `StreamTurnValidator.adoptRest` checks.
 */
export async function streamWithReceiptRecovery(
  providerUrl: string,
  params: MppStreamParams,
  handlers: MppStreamHandlers,
  lost: () => { streamId: string; turnTokens: number } | null,
): Promise<Awaited<ReturnType<typeof streamMppInference>> & { recovered?: boolean }> {
  let result: Awaited<ReturnType<typeof streamMppInference>> | null = null;
  let failure: unknown;
  try {
    result = await streamMppInference(providerUrl, params, handlers);
    if (result.receipt || result.streamError) return result;
  } catch (err) {
    if (err instanceof MppStreamRejectedError) throw err;
    failure = err;
  }
  const want = params.usageRates ? lost() : null;
  const receipt = want ? await fetchMppReceipt(providerUrl, want.streamId) : null;
  if (want && receipt?.stream_id === want.streamId && (receipt.turn_tokens ?? -1) >= want.turnTokens) {
    const headerStreamId = want.streamId;
    return { meta: result?.meta ?? null, receipt, streamError: null, headerStreamId, recovered: true };
  }
  if (!result) throw failure;
  return result;
}

/** Token events for the part of a recovered reply that never arrived, for the caller to show. */
export function missedTokenEvents(
  rest: { text: string; toolCalls: MppToolCallDelta[] },
  receipt: MppReceiptEvent,
): MppTokenEvent[] {
  // Thinking comes before the answer, so the receipt's own split says where it ends.
  const full = receipt.full_text;
  const thinkEnd = receipt.think_text && full.startsWith(receipt.think_text) ? receipt.think_text.length : 0;
  const thinking = rest.text.slice(0, Math.max(0, thinkEnd - (full.length - rest.text.length)));
  const answer = rest.text.slice(thinking.length);
  const pieces: Array<Pick<MppTokenEvent, "token_text" | "tool_call_delta" | "in_think">> = [
    ...(thinking ? [{ token_text: thinking, in_think: true }] : []),
    ...(answer ? [{ token_text: answer, in_think: false }] : []),
    ...rest.toolCalls.map((delta) => ({ token_text: "", tool_call_delta: delta, in_think: false })),
  ];
  const count = receipt.turn_tokens ?? 0;
  return pieces.map((piece) => ({
    ...piece,
    stream_id: receipt.stream_id,
    seq: count,
    turn_tokens: count,
    cumulative_tokens: receipt.tokens_streamed,
    cumulative_amount_stroops: receipt.cumulative_amount_stroops,
    elapsed_ms: receipt.elapsed_ms,
    needs_voucher: false,
  }));
}

/**
 * Send an unpaid discovery probe to `POST /api/mpp/stream` and capture the real
 * `HTTP 402 Payment Required` status, `WWW-Authenticate` header, and MPP challenge.
 */
export async function probeMpp402(
  providerUrl: string,
  prompt: string,
  maxNewTokens: number,
  voucherCadenceTokens: number,
  model?: string,
): Promise<Mpp402ProbeResult> {
  const base = resolveProviderBaseUrl(providerUrl);
  const probeBody: Record<string, unknown> = {
    prompt,
    max_new_tokens: maxNewTokens,
    voucher_cadence_tokens: voucherCadenceTokens,
  };
  if (model !== undefined && model.trim().length > 0) {
    probeBody.model = model.trim();
  }
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(probeBody),
    signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
  });

  const wwwAuthenticate = resp.headers.get("www-authenticate") || "";
  const rawBody = await resp.text();
  if (resp.status !== 402) {
    let rejection: { error_code?: unknown; detail?: unknown } = {};
    try {
      rejection = JSON.parse(rawBody) as typeof rejection;
    } catch {
      // Plain text error body
    }
    if (rejection?.error_code === "context_length_exceeded" && typeof rejection.detail === "string") {
      throw new MppStreamRejectedError(resp.status, rejection.detail, {
        errorCode: "context_length_exceeded",
      });
    }
    throw new Error(
      `Expected HTTP 402 Payment Required from ${base}/api/mpp/stream probe, got HTTP ${resp.status}: ${rawBody.slice(0, 300)}`,
    );
  }
  const parsed = JSON.parse(rawBody) as {
    error?: string;
    mpp_challenge: MppChallengePayload;
  };
  return {
    status: resp.status,
    wwwAuthenticate,
    error: parsed.error || "payment_required",
    challenge: parsed.mpp_challenge,
  };
}

/** Submit a signed cumulative 120-byte Ed25519 voucher off-chain (`0` ledger gas). */
export async function postMppVoucher(
  providerUrl: string,
  payload: MppVoucherPostPayload,
  signal?: AbortSignal,
): Promise<MppVoucherPostResponse> {
  const base = resolveProviderBaseUrl(providerUrl);
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/voucher`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.any([
      AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
      ...(signal ? [signal] : []),
    ]),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new MppVoucherRejectedError(resp.status, text);
  }
  return JSON.parse(text) as MppVoucherPostResponse;
}

export interface MppChannelStatusResponse {
  ok: boolean;
  exists: boolean;
  channel_id: number;
  client_ed25519_pk_hex?: string;
  deposit_stroops?: number;
  cumulative_tokens?: number;
  last_voucher_seq?: number;
  last_voucher_tokens?: number;
  last_voucher_amount_stroops?: number;
  latest_voucher: Record<string, unknown> | null;
  active_stream?: boolean;
  redacted?: boolean;
}

/** Query the gateway's read-only accounting for a channel, signed by the channel's own key. */
export async function fetchMppChannelStatus(
  providerUrl: string,
  channelId: number | bigint,
  signer: Keypair,
): Promise<MppChannelStatusResponse> {
  const base = resolveProviderBaseUrl(providerUrl);
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/channel/${Number(channelId)}`, {
    method: "GET",
    headers: { Accept: "application/json", ...signChannelStatusHeaders(signer, channelId) },
    signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `GET ${base}/api/mpp/channel/${Number(channelId)} failed (HTTP ${resp.status}): ${text.slice(0, 300)}`,
    );
  }
  const status = JSON.parse(text) as MppChannelStatusResponse;
  if (status.redacted) {
    throw new Error(`Gateway withheld accounting for channel #${channelId}.`);
  }
  return status;
}

/** Synchronize an updated channel deposit with the gateway after an on-chain `top_up`. */
export async function topUpMppChannel(
  providerUrl: string,
  channelId: number,
  newDepositStroops: number,
  clientEd25519PkHex: string,
  signer?: Keypair,
): Promise<MppTopUpResponse> {
  const base = resolveProviderBaseUrl(providerUrl);
  const authHeaders = signer
    ? signChannelTopUpHeaders(signer, channelId, newDepositStroops)
    : {};
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/channel/topup`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...authHeaders,
    },
    body: JSON.stringify({
      channel_id: channelId,
      new_deposit_stroops: newDepositStroops,
      client_ed25519_pk_hex: clientEd25519PkHex,
    }),
    signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`POST /api/mpp/channel/topup failed (HTTP ${resp.status}): ${text.slice(0, 400)}`);
  }
  return JSON.parse(text) as MppTopUpResponse;
}

/** Request graceful upstream stop for an active stream while preserving its partial receipt. */
export async function stopMppStream(providerUrl: string, streamId: string): Promise<void> {
  const base = resolveProviderBaseUrl(providerUrl);
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/stream/${encodeURIComponent(streamId)}/stop`, {
    method: "POST",
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
  });
  if (!resp.ok && resp.status !== 404) {
    const text = await resp.text();
    throw new Error(`POST /api/mpp/stream/${streamId}/stop failed (HTTP ${resp.status}): ${text.slice(0, 300)}`);
  }
}

/** Proof that `worker_commit_mid` needs for layer `mid`, on judges that verify midpoints. */
export function requireMidLayerProof(bundle: MppDisputeBundle, mid: number): string[] {
  const proof = bundle.worker_layer_proofs?.[mid];
  if (!proof?.length) {
    throw new Error(
      `Dispute bundle has no Merkle proof for layer ${mid}, which this opml-judge requires. Update the provider gateway and retry.`,
    );
  }
  return proof;
}

/** Fetch the 48-layer BN254 Poseidon2 + INT8 single-row dispute bundle for a completed stream. */
export async function fetchMppDisputeBundle(
  providerUrl: string,
  streamId: string,
): Promise<MppDisputeBundle> {
  const base = resolveProviderBaseUrl(providerUrl);
  const resp = await fetchProviderNoRedirect(`${base}/api/mpp/dispute-bundle`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ stream_id: streamId }),
    signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `POST /api/mpp/dispute-bundle failed (HTTP ${resp.status}): ${text.slice(0, 400)}`,
    );
  }
  return JSON.parse(text) as MppDisputeBundle;
}

/** Agreeing to a final charge on a channel takes the channel key's signature; a lease ticket is enough. */
function agreementHeaders(params: MppStreamParams): Record<string, string> {
  if (params.vaultLease !== undefined || params.usageRates === undefined) return {};
  if (!params.channelKey) throw new Error("Agreeing to a final charge on a channel needs the channel key.");
  return signChannelStatusHeaders(params.channelKey, params.channelId);
}

/**
 * Open a live `text/event-stream` SSE session against `POST /api/mpp/stream` and dispatch
 * `meta`, `token`, `voucher_ack`, `receipt`, and `error` frames incrementally.
 */
export async function streamMppInference(
  providerUrl: string,
  params: MppStreamParams,
  handlers: MppStreamHandlers,
): Promise<{
  meta: MppMetaEvent | null;
  receipt: MppReceiptEvent | null;
  streamError: MppErrorEvent | null;
  headerStreamId: string | null;
}> {
  const base = resolveProviderBaseUrl(providerUrl);
  const body: Record<string, unknown> = {
    ...(params.vaultLease
      ? {
          vault_lease: params.vaultLease,
          expected_prior_lease_amount_stroops: params.expectedPriorLeaseAmountStroops,
        }
      : {
          channel_id: params.channelId,
          deposit_stroops: params.depositStroops,
          ...(params.expectedPriorChannelTokens !== undefined
            ? { expected_prior_channel_tokens: params.expectedPriorChannelTokens }
            : {}),
        }),
    client_ed25519_pk_hex: params.clientEd25519PkHex,
    price_per_token_stroops: params.pricePerTokenStroops,
    max_new_tokens: params.maxNewTokens,
    simulate_fraud: params.simulateFraud,
    voucher_cadence_tokens: params.voucherCadenceTokens,
    strict_vouchers: params.strictVouchers,
  };
  if (params.model !== undefined && params.model.trim().length > 0) {
    body.model = params.model.trim();
  }
  if (params.messages && params.messages.length > 0) {
    body.messages = params.messages;
  } else if (params.prompt !== undefined) {
    body.prompt = params.prompt;
  }
  if (params.tools && params.tools.length > 0) {
    body.tools = params.tools;
    if (params.toolChoice !== undefined) body.tool_choice = params.toolChoice;
    if (params.parallelToolCalls !== undefined) body.parallel_tool_calls = params.parallelToolCalls;
  }
  if (params.temperature !== undefined) body.temperature = params.temperature;
  if (params.topP !== undefined) body.top_p = params.topP;
  if (params.stop !== undefined) body.stop = params.stop;
  if (params.reasoningEffort !== undefined) body.reasoning_effort = params.reasoningEffort;
  if (params.fraudLayer !== undefined) body.fraud_layer = params.fraudLayer;
  if (params.fraudRow !== undefined) body.fraud_row = params.fraudRow;
  if (params.fraudDeltaQ10 !== undefined) body.fraud_delta_q10 = params.fraudDeltaQ10;
  if (params.systemPrompt !== undefined) body.system_prompt = params.systemPrompt;
  if (params.priorVoucher !== undefined) body.prior_voucher = params.priorVoucher;
  if (params.usageRates !== undefined) body.usage_rates = params.usageRates;

  const idleTimeoutMs = params.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS;
  const idle = new AbortController();
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  const resetIdleTimer = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idle.abort(new Error(`Provider sent no data for ${Math.round(idleTimeoutMs / 1000)}s.`));
    }, idleTimeoutMs);
  };
  resetIdleTimer();

  let resp: Response;
  try {
    resp = await fetchProviderNoRedirect(`${base}/api/mpp/stream`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        ...agreementHeaders(params),
      },
      body: JSON.stringify(body),
      signal: params.signal ? AbortSignal.any([params.signal, idle.signal]) : idle.signal,
    });
  } catch (err) {
    clearTimeout(idleTimer);
    throw err;
  }

  if (!resp.ok || !resp.body) {
    const errText = await resp.text().finally(() => clearTimeout(idleTimer));
    let errorCode: string | undefined;
    let promptTokens: number | undefined;
    let maxModelLen: number | undefined;
    let detailMsg: string | undefined;
    let unpaidNote = "";
    let unpaidStreamId: string | undefined;
    try {
      const parsed = JSON.parse(errText) as Record<string, unknown>;
      if (typeof parsed.error_code === "string") errorCode = parsed.error_code;
      else if (typeof parsed.error === "string") errorCode = parsed.error;
      if (typeof parsed.prompt_tokens === "number") promptTokens = parsed.prompt_tokens;
      if (typeof parsed.max_model_len === "number") maxModelLen = parsed.max_model_len;
      if (typeof parsed.detail === "string") detailMsg = parsed.detail;
      if (typeof parsed.unpaid_stream_id === "string") unpaidStreamId = parsed.unpaid_stream_id;
      if (typeof parsed.unpaid_amount_stroops === "number") {
        // A relay names the reply only to a request that proves it holds the channel or lease.
        const stream = unpaidStreamId
          ? ` for stream ${unpaidStreamId}`
          : ", for a reply it did not name. Resume the channel that ran it, or use another provider";
        unpaidNote = ` Unpaid: ${(parsed.unpaid_amount_stroops / 10_000_000).toFixed(7)} USDC${stream}.`;
      }
    } catch {
      // Plain text error body
    }
    const message =
      errorCode === "final_charge_unpaid"
        ? `${base} takes no new requests from this key until an earlier reply's final charge is paid, and nothing was signed for this one.${unpaidNote} The relay says: ${detailMsg ?? errorCode}`
        : errorCode === "app_update_required"
          ? `${base} only serves clients that agree to its final charge for input and thinking, and this request did not. Nothing was signed. Send it again; if it still fails, update the Starcast CLI or use another provider.`
          : detailMsg || `POST ${base}/api/mpp/stream failed (HTTP ${resp.status}): ${errText.slice(0, 400)}`;
    throw new MppStreamRejectedError(resp.status, message, {
      errorCode,
      promptTokens,
      maxModelLen,
      unpaidStreamId,
    });
  }

  const headerStreamId = resp.headers.get("x-mpp-stream-id");
  let meta: MppMetaEvent | null = null;
  let receipt: MppReceiptEvent | null = null;
  let streamError: MppErrorEvent | null = null;

  const decoder = new TextDecoder("utf-8");
  const reader = resp.body.getReader();

  let buffer = "";
  let curEvent: string | null = null;
  let dataLines: string[] = [];

  const dispatchFrame = async () => {
    if (!curEvent || dataLines.length === 0) {
      curEvent = null;
      dataLines = [];
      return;
    }
    const eventName = curEvent;
    const rawData = dataLines.join("\n");
    curEvent = null;
    dataLines = [];

    const payload = JSON.parse(rawData) as unknown;
    switch (eventName) {
      case "meta":
        meta = payload as MppMetaEvent;
        await handlers.onMeta?.(meta);
        break;
      case "token":
        await handlers.onToken?.(payload as MppTokenEvent);
        break;
      case "voucher_ack":
        await handlers.onVoucherAck?.(payload as MppVoucherAckEvent);
        break;
      case "receipt":
        receipt = payload as MppReceiptEvent;
        await handlers.onReceipt?.(receipt);
        break;
      case "error":
        streamError = payload as MppErrorEvent;
        await handlers.onError?.(streamError);
        break;
      default:
        break;
    }
  };

  const processLine = async (rawLine: string) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line === "") {
      await dispatchFrame();
      return;
    }
    if (line.startsWith(":")) {
      // SSE keepalive comment
      return;
    }
    if (line.startsWith("event:")) {
      curEvent = line.slice("event:".length).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice("data:".length).trim());
    }
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      resetIdleTimer();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        await processLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split("\n")) {
        await processLine(line);
      }
    }
    await dispatchFrame();
  } finally {
    clearTimeout(idleTimer);
    reader.releaseLock();
  }

  return { meta, receipt, streamError, headerStreamId };
}
