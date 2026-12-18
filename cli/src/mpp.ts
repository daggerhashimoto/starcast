/**
 * HTTP 402 + SSE Streaming + Off-Chain Ed25519 Voucher client for Starcast MPP Providers
 * (`ml/colab_qwen30b_vllm_server.py`, aligned with `docs/SPEC.md`).
 */

import { normalizeBaseUrl } from "./config.js";
import type { OpmlFraudProofPayload } from "./stellar.js";

export interface MppProviderInfo {
  protocol: string;
  protocol_version: number;
  privacy_tier: string;
  privacy_note: string;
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
  voucher_cadence_tokens: number;
  gpu_name: string;
  device: string;
  ready: boolean;
  mock_mode: boolean;
  ed25519_backend: string;
}

export interface MppChallengePayload {
  protocol: string;
  channel_contract_id: string;
  opml_judge_id: string;
  provider_address: string;
  model_slot: number;
  model_id: string;
  weights_root: string;
  price_per_token_stroops: number;
  voucher_cadence_tokens: number;
  suggested_deposit_stroops: number;
}

export interface Mpp402ProbeResult {
  status: number;
  wwwAuthenticate: string;
  error: string;
  challenge: MppChallengePayload;
}

export interface MppStreamParams {
  prompt: string;
  channelId: number;
  clientEd25519PkHex: string;
  depositStroops: number;
  pricePerTokenStroops: number;
  maxNewTokens: number;
  simulateFraud: boolean;
  fraudLayer?: number;
  fraudRow?: number;
  fraudDeltaQ10?: number;
  voucherCadenceTokens: number;
  strictVouchers: boolean;
  systemPrompt?: string;
}

export interface MppMetaEvent {
  stream_id: string;
  channel_id: number;
  protocol: string;
  model_slot: number;
  model_id: string;
  weights_root: string;
  price_per_token_stroops: number;
  deposit_stroops: number;
  voucher_cadence_tokens: number;
  strict_vouchers: boolean;
  max_new_tokens: number;
  privacy_tier: string;
  simulate_fraud: boolean;
}

export interface MppTokenEvent {
  stream_id: string;
  seq: number;
  token_text: string;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  elapsed_ms: number;
  in_think: boolean;
  needs_voucher: boolean;
}

export interface MppVoucherAckEvent {
  stream_id: string;
  channel_id: number;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  verified_ed25519: boolean;
  is_final_settlement_voucher: boolean;
}

export interface MppReceiptEvent {
  stream_id: string;
  channel_id: number;
  model_slot: number;
  weights_root: string;
  prompt_hash: string;
  response_hash: string;
  trace_root: string;
  layer_hashes: string[];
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

export interface MppErrorEvent {
  stream_id?: string;
  error: string;
  detail: string;
  cumulative_tokens?: number;
  required_tokens?: number;
}

export interface MppVoucherPostPayload {
  stream_id: string;
  channel_id: number;
  voucher_seq: number;
  cumulative_tokens: number;
  cumulative_amount_stroops: number;
  trace_root_hex: string;
  response_hash_hex: string;
  client_sig_hex: string;
}

export interface MppVoucherPostResponse {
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
  const base = normalizeBaseUrl(providerUrl);
  const resp = await fetch(`${base}/api/mpp/info`, {
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!resp.ok) {
    const text = await resp.text();
    throw new Error(`GET ${base}/api/mpp/info failed (HTTP ${resp.status}): ${text.slice(0, 300)}`);
  }
  return (await resp.json()) as MppProviderInfo;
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
): Promise<Mpp402ProbeResult> {
  const base = normalizeBaseUrl(providerUrl);
  const resp = await fetch(`${base}/api/mpp/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      prompt,
      max_new_tokens: maxNewTokens,
      voucher_cadence_tokens: voucherCadenceTokens,
    }),
  });

  const wwwAuthenticate = resp.headers.get("www-authenticate") || "";
  const rawBody = await resp.text();
  if (resp.status !== 402) {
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
): Promise<MppVoucherPostResponse> {
  const base = normalizeBaseUrl(providerUrl);
  const resp = await fetch(`${base}/api/mpp/voucher`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify(payload),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(`POST /api/mpp/voucher rejected (HTTP ${resp.status}): ${text.slice(0, 400)}`);
  }
  return JSON.parse(text) as MppVoucherPostResponse;
}

/** Fetch the exact 64-layer BN254 Poseidon2 + INT8 single-row dispute bundle for a completed stream. */
export async function fetchMppDisputeBundle(
  providerUrl: string,
  streamId: string,
): Promise<MppDisputeBundle> {
  const base = normalizeBaseUrl(providerUrl);
  const resp = await fetch(`${base}/api/mpp/dispute-bundle`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({ stream_id: streamId }),
  });
  const text = await resp.text();
  if (!resp.ok) {
    throw new Error(
      `POST /api/mpp/dispute-bundle failed (HTTP ${resp.status}): ${text.slice(0, 400)}`,
    );
  }
  return JSON.parse(text) as MppDisputeBundle;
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
  const base = normalizeBaseUrl(providerUrl);
  const body: Record<string, unknown> = {
    prompt: params.prompt,
    channel_id: params.channelId,
    client_ed25519_pk_hex: params.clientEd25519PkHex,
    deposit_stroops: params.depositStroops,
    price_per_token_stroops: params.pricePerTokenStroops,
    max_new_tokens: params.maxNewTokens,
    simulate_fraud: params.simulateFraud,
    voucher_cadence_tokens: params.voucherCadenceTokens,
    strict_vouchers: params.strictVouchers,
  };
  if (params.fraudLayer !== undefined) body.fraud_layer = params.fraudLayer;
  if (params.fraudRow !== undefined) body.fraud_row = params.fraudRow;
  if (params.fraudDeltaQ10 !== undefined) body.fraud_delta_q10 = params.fraudDeltaQ10;
  if (params.systemPrompt !== undefined) body.system_prompt = params.systemPrompt;

  const resp = await fetch(`${base}/api/mpp/stream`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(body),
  });

  if (!resp.ok || !resp.body) {
    const errText = await resp.text();
    throw new Error(
      `POST ${base}/api/mpp/stream failed (HTTP ${resp.status}): ${errText.slice(0, 400)}`,
    );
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
    reader.releaseLock();
  }

  return { meta, receipt, streamError, headerStreamId };
}
