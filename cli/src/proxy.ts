/**
 * Drop-in OpenAI-compatible local HTTP/SSE proxy (`starcast proxy`). It pays from a single Stellar
 * Protocol 30 MPP payment channel, or with `--vault` from one vault across many hosts.
 *
 * Exposes:
 *   - GET  /v1/models
 *   - POST /v1/chat/completions  (`stream: true` SSE chunks AND `stream: false` JSON)
 *   - GET  /health, GET /v1/mpp/status
 *   - Channel: POST /v1/mpp/topup, /v1/mpp/dispute, /v1/mpp/reconcile, /v1/mpp/close
 *   - Vault:   GET /v1/mpp/vault, POST /v1/mpp/vault/topup, /v1/mpp/vault/withdraw
 *
 * Every route can spend the user's deposit, so requests from other websites are refused, and a
 * non-loopback `host` needs an API key. Both modes run behind the same checks in
 * `startProxyServer`, and only supply a `ProxyBackend`.
 */

import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import {
  TESTNET_DEFAULTS,
  formatUsdcUnits,
  isStrictLoopbackHost,
  txExplorerUrl,
  usdcToUnits,
} from "./config.js";
import {
  MppStreamRejectedError,
  PaymentTokenError,
  type MppAdvertisedModel,
  type MppBedrockUsage,
  type MppChatMessage,
  type MppProviderInfo,
  type MppReasoningEffort,
  type MppToolCall,
  type MppToolChoice,
  type MppToolDefinition,
} from "./mpp.js";
import {
  ChannelBudgetError,
  ChannelExpiredError,
  ContextLengthExceededError,
  MppChannelSession,
  PrivacyGuardError,
  SessionClosedError,
  TamperedTurnError,
  TopUpSyncError,
  VoucherIntegrityError,
  type RecordedTurn,
  type SessionInitOptions,
  type SessionTurnCallbacks,
  type SessionTurnRequest,
  type SessionTurnResult,
} from "./session.js";
import { stripLikeGateway } from "./stream_validator.js";
import {
  MppVaultSession,
  VaultError,
  isCoordinatorUnreachable,
  lockedLeaseJson,
  type VaultSessionOptions,
} from "./vault.js";
import { PaymentBalanceError } from "./stellar.js";

export interface ProxyHttpOptions {
  host?: string;
  port?: number;
  /** Require `Authorization: Bearer <apiKey>` on every request. */
  apiKey?: string;
  /** Web origins explicitly allowed to call the proxy. */
  allowedOrigins?: string[];
  /** Allow clients to bypass the Secret/PII Guard per request via `X-Starcast-Allow-Sensitive`. */
  allowClientPrivacyOverride?: boolean;
  /** Allow top-up requests without `--api-key` on loopback (disabled by default to protect wallet funds). */
  allowUnauthenticatedTopUp?: boolean;
  /** Maximum USDC permitted in a single top-up request (default: 10 USDC). */
  maxTopUpUsdc?: number;
  /** Fund the channel or vault at startup instead of on the first message. */
  eagerOpen?: boolean;
  logger?: (line: string) => void;
}

export interface ProxyServerOptions extends SessionInitOptions, ProxyHttpOptions {}

export interface VaultProxyServerOptions extends VaultSessionOptions, ProxyHttpOptions {
  /** Allow `POST /v1/mpp/vault/withdraw` without `--api-key` on loopback. */
  allowUnauthenticatedWithdraw?: boolean;
}

/** Max JSON request body size (8 MiB gives comfortable headroom up to 256K context + tool schemas). */
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
/** Drain up to 64 MiB with zero buffering so HTTP/1.1 clients like undici/fetch read HTTP 413 cleanly. */
const HARD_CUT_BODY_BYTES = 64 * 1024 * 1024;
/** How long shutdown lets a running reply finish before cutting it short. */
const SHUTDOWN_TURN_GRACE_MS = 5_000;

export class PayloadTooLargeError extends Error {
  readonly hardCut: boolean;
  constructor(maxBytes: number, hardCut = false) {
    super(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    this.name = "PayloadTooLargeError";
    this.hardCut = hardCut;
  }
}

interface OpenAiMessageContentPart {
  type?: string;
  text?: string;
  refusal?: string;
}

interface OpenAiToolCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: unknown };
}

interface OpenAiChatMessageInput {
  role?: string;
  name?: string;
  content?: string | OpenAiMessageContentPart[] | null;
  tool_calls?: OpenAiToolCall[] | null;
  tool_call_id?: string;
}

interface OpenAiChatCompletionRequest {
  model?: string;
  messages?: OpenAiChatMessageInput[];
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
  temperature?: number | null;
  top_p?: number | null;
  stop?: string | string[] | null;
  stream?: boolean;
  stream_options?: { include_usage?: boolean } | null;
  n?: number | null;
  tools?: unknown[] | null;
  tool_choice?: unknown;
  parallel_tool_calls?: boolean | null;
  reasoning_effort?: string | null;
  functions?: unknown[] | null;
  function_call?: unknown;
  response_format?: { type?: string } | null;
}

function isLoopbackHostname(hostname: string): boolean {
  return isStrictLoopbackHost(hostname);
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isLoopbackHostname(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function bearerMatches(header: string | undefined, apiKey: string): boolean {
  const digest = (v: string) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(digest(header ?? ""), digest(`Bearer ${apiKey}`));
}

function setCorsHeaders(
  res: ServerResponse,
  origin: string,
  allowClientPrivacyOverride: boolean,
): void {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  const allowHeaders = [
    "Content-Type",
    "Authorization",
    "X-Starcast-Simulate-Fraud",
    ...(allowClientPrivacyOverride ? ["X-Starcast-Allow-Sensitive"] : []),
  ].join(", ");
  res.setHeader("Access-Control-Allow-Headers", allowHeaders);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}

function sendOpenAiError(
  res: ServerResponse,
  status: number,
  message: string,
  type: string,
  code: string,
  extra?: Record<string, unknown>,
): void {
  sendJson(res, status, {
    error: {
      message,
      type,
      param: null,
      code,
      ...(extra ?? {}),
    },
  });
}

function sendPayloadTooLarge(
  req: IncomingMessage,
  res: ServerResponse,
  err: PayloadTooLargeError,
): void {
  const payload = JSON.stringify({
    error: {
      message: err.message,
      type: "invalid_request_error",
      param: null,
      code: "payload_too_large",
    },
  });
  const headers: Record<string, string | number> = {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  };
  if (err.hardCut) {
    headers.Connection = "close";
  }
  res.writeHead(413, headers);
  res.end(payload, () => {
    if (err.hardCut) {
      const sock = req.socket;
      if (sock && !sock.destroyed) {
        const timer = setTimeout(() => {
          if (!sock.destroyed) sock.destroy();
        }, 500);
        timer.unref();
      }
    }
  });
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<unknown> {
  const hardCutBytes = Math.max(maxBytes * 2, HARD_CUT_BODY_BYTES);
  const contentLength = Number(req.headers["content-length"]);
  const declaredTooLarge = Number.isFinite(contentLength) && contentLength > maxBytes;
  if (Number.isFinite(contentLength) && contentLength > hardCutBytes) {
    req.pause();
    throw new PayloadTooLargeError(maxBytes, true);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = declaredTooLarge;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > hardCutBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new PayloadTooLargeError(maxBytes, true));
        return;
      }
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(new Error("Request aborted before body completed."));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (tooLarge) {
        reject(new PayloadTooLargeError(maxBytes, false));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function messageText(content: OpenAiChatMessageInput["content"]): string {
  if (content === undefined || content === null) return "";
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) {
    throw new Error("Message content must be a string or an array of text parts.");
  }
  return content
    .map((part) => {
      const text = part?.text ?? part?.refusal;
      if (typeof text !== "string") {
        throw new Error(`Message content of type "${part?.type ?? "unknown"}" is not supported: this model reads text only.`);
      }
      return text;
    })
    .join("\n");
}

/**
 * Preserve structured OpenAI messages (`system`/`developer`, `user`, `assistant` with optional
 * `tool_calls`, and `tool` results) across multipart text content arrays.
 */
function normalizeOpenAiMessages(rawMessages: OpenAiChatMessageInput[] | undefined): MppChatMessage[] {
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new Error("Field 'messages' must be a non-empty array.");
  }
  const out: MppChatMessage[] = [];
  for (let mIdx = 0; mIdx < rawMessages.length; mIdx += 1) {
    const msg = rawMessages[mIdx];
    const role = (msg?.role ?? "").trim().toLowerCase();
    const content = messageText(msg?.content);
    if (role === "assistant") {
      const normalizedCalls: MppToolCall[] = [];
      if (msg.tool_calls !== undefined && msg.tool_calls !== null) {
        if (!Array.isArray(msg.tool_calls)) {
          throw new Error("Field 'tool_calls' on assistant message must be an array.");
        }
        for (let cIdx = 0; cIdx < msg.tool_calls.length; cIdx += 1) {
          const call = msg.tool_calls[cIdx];
          if (!call || typeof call !== "object") {
            throw new Error(`Invalid assistant tool_calls[${cIdx}].`);
          }
          if (call.type !== undefined && call.type !== "function") {
            throw new Error(`Unsupported tool call type "${String(call.type)}": only "function" is supported.`);
          }
          const fnName = typeof call.function?.name === "string" ? call.function.name.trim() : "";
          if (!fnName) {
            throw new Error(`assistant tool_calls[${cIdx}].function.name must be a non-empty string.`);
          }
          const rawArgs = call.function?.arguments;
          const argsStr =
            rawArgs === undefined || rawArgs === null
              ? "{}"
              : typeof rawArgs === "string"
                ? rawArgs
                : JSON.stringify(rawArgs);
          const id =
            typeof call.id === "string" && call.id.trim().length > 0
              ? call.id.trim()
              : `call_hist_${mIdx}_${cIdx}`;
          normalizedCalls.push({
            id,
            type: "function",
            function: { name: fnName, arguments: argsStr },
          });
        }
      }
      // Clients keep empty assistant messages (e.g. a cancelled reply). Skip them if no tool_calls.
      if (!content.trim() && normalizedCalls.length === 0) {
        continue;
      }
      out.push({
        role: "assistant",
        content: content.length > 0 ? content : null,
        ...(normalizedCalls.length > 0 ? { tool_calls: normalizedCalls } : {}),
      });
    } else if (role === "tool") {
      const toolCallId = typeof msg.tool_call_id === "string" ? msg.tool_call_id.trim() : "";
      if (!toolCallId) {
        throw new Error("Message with role \"tool\" requires a non-empty 'tool_call_id'.");
      }
      const toolName =
        typeof msg.name === "string" && msg.name.trim().length > 0 ? msg.name.trim() : undefined;
      out.push({
        role: "tool",
        tool_call_id: toolCallId,
        content,
        ...(toolName ? { name: toolName } : {}),
      });
    } else if (role === "function") {
      const name = msg.name ?? "unknown";
      out.push({
        role: "user",
        content: `[Result of tool ${name}]\n${content.trim() ? content : "(empty)"}`,
      });
    } else if (role === "system" || role === "developer" || role === "user") {
      if (!content.trim()) {
        throw new Error(`Message with role "${role}" has empty content.`);
      }
      out.push({ role: role === "user" ? "user" : "system", content });
    } else {
      throw new Error(`Unsupported message role: "${role}"`);
    }
  }
  if (out.length === 0) {
    throw new Error("Field 'messages' contains no usable messages.");
  }
  return out;
}

interface ParsedChatOptions {
  tools?: MppToolDefinition[];
  toolChoice?: MppToolChoice;
  parallelToolCalls?: boolean;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  reasoningEffort?: MppReasoningEffort;
}

/** `undefined` leaves the effort to the model. `xhigh` is OpenAI's name for the relays' `max`. */
function parseReasoningEffort(value: unknown): MppReasoningEffort | undefined {
  if (value === undefined || value === null) return undefined;
  const effort = typeof value === "string" ? value.trim().toLowerCase() : "";
  switch (effort) {
    case "auto":
      return undefined;
    case "low":
    case "medium":
    case "high":
    case "max":
      return effort;
    case "xhigh":
      return "max";
    default:
      throw new Error(
        "Field 'reasoning_effort' must be \"low\", \"medium\", \"high\", \"xhigh\", \"max\", or \"auto\".",
      );
  }
}

/** Validate OpenAI options and reject unsupported modes rather than billing for a wrong reply. */
function parseAndValidateOptions(body: OpenAiChatCompletionRequest): ParsedChatOptions {
  if (body.functions?.length && body.function_call !== "none") {
    throw new Error(
      "Legacy 'functions' / 'function_call' are not supported; use OpenAI 'tools' and 'tool_choice'.",
    );
  }
  if (body.n !== undefined && body.n !== null && body.n !== 1) {
    throw new Error("Only 'n': 1 is supported.");
  }
  const format = body.response_format?.type;
  if (format && format !== "text") {
    throw new Error(`Response format "${format}" is not supported, only "text".`);
  }

  let tools: MppToolDefinition[] | undefined;
  const toolNames = new Set<string>();
  if (body.tools !== undefined && body.tools !== null) {
    if (!Array.isArray(body.tools)) {
      throw new Error("Field 'tools' must be an array.");
    }
    const parsedTools: MppToolDefinition[] = [];
    for (let i = 0; i < body.tools.length; i += 1) {
      const item = body.tools[i] as Record<string, unknown> | null;
      if (!item || typeof item !== "object" || item.type !== "function") {
        throw new Error(`Invalid tools[${i}]: only type "function" is supported.`);
      }
      const fn = item.function as Record<string, unknown> | null | undefined;
      if (!fn || typeof fn !== "object" || typeof fn.name !== "string" || !fn.name.trim()) {
        throw new Error(`Invalid tools[${i}].function.name: must be a non-empty string.`);
      }
      let parameters: Record<string, unknown> | undefined;
      if (fn.parameters !== undefined && fn.parameters !== null) {
        if (typeof fn.parameters !== "object" || Array.isArray(fn.parameters)) {
          throw new Error(`Invalid tools[${i}].function.parameters: must be a JSON object.`);
        }
        parameters = fn.parameters as Record<string, unknown>;
      }
      const trimmedName = fn.name.trim();
      toolNames.add(trimmedName);
      parsedTools.push({
        type: "function",
        function: {
          name: trimmedName,
          ...(typeof fn.description === "string" ? { description: fn.description } : {}),
          ...(parameters ? { parameters } : {}),
          ...(typeof fn.strict === "boolean" || fn.strict === null ? { strict: fn.strict } : {}),
        },
      });
    }
    if (parsedTools.length > 0) {
      tools = parsedTools;
    }
  }

  let toolChoice: MppToolChoice | undefined;
  if (body.tool_choice !== undefined && body.tool_choice !== null) {
    const tc = body.tool_choice;
    if (tc === "auto" || tc === "none" || tc === "required") {
      if (tc === "required" && !tools) {
        throw new Error("Field 'tool_choice' cannot be \"required\" when 'tools' is empty or omitted.");
      }
      toolChoice = tc;
    } else if (
      typeof tc === "object" &&
      !Array.isArray(tc) &&
      (tc as Record<string, unknown>).type === "function" &&
      typeof ((tc as Record<string, unknown>).function as Record<string, unknown> | undefined)?.name ===
        "string" &&
      String(((tc as Record<string, unknown>).function as Record<string, unknown>).name).trim().length > 0
    ) {
      const chosenName = String(((tc as Record<string, unknown>).function as Record<string, unknown>).name).trim();
      if (!tools || !toolNames.has(chosenName)) {
        throw new Error(`Field 'tool_choice' references undeclared tool "${chosenName}".`);
      }
      toolChoice = {
        type: "function",
        function: {
          name: chosenName,
        },
      };
    } else {
      throw new Error(
        "Field 'tool_choice' must be \"auto\", \"none\", \"required\", or {\"type\":\"function\",\"function\":{\"name\":\"...\"}}.",
      );
    }
  }

  let parallelToolCalls: boolean | undefined;
  if (body.parallel_tool_calls !== undefined && body.parallel_tool_calls !== null) {
    if (typeof body.parallel_tool_calls !== "boolean") {
      throw new Error("Field 'parallel_tool_calls' must be a boolean.");
    }
    parallelToolCalls = body.parallel_tool_calls;
  }

  if (!tools) {
    toolChoice = undefined;
    parallelToolCalls = undefined;
  }

  let temperature: number | undefined;
  if (body.temperature !== undefined && body.temperature !== null) {
    if (typeof body.temperature !== "number" || !Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2) {
      throw new Error("Field 'temperature' must be a number between 0 and 2.");
    }
    temperature = body.temperature;
  }

  let topP: number | undefined;
  if (body.top_p !== undefined && body.top_p !== null) {
    if (typeof body.top_p !== "number" || !Number.isFinite(body.top_p) || body.top_p <= 0 || body.top_p > 1) {
      throw new Error("Field 'top_p' must be a number in (0, 1].");
    }
    topP = body.top_p;
  }

  let stop: string | string[] | undefined;
  if (body.stop !== undefined && body.stop !== null) {
    if (typeof body.stop === "string") {
      if (!body.stop) throw new Error("Field 'stop' string must be non-empty.");
      stop = body.stop;
    } else if (Array.isArray(body.stop)) {
      if (
        body.stop.length === 0 ||
        body.stop.length > 4 ||
        body.stop.some((s) => typeof s !== "string" || s.length === 0)
      ) {
        throw new Error("Field 'stop' array must contain 1 to 4 non-empty strings.");
      }
      stop = body.stop;
    } else {
      throw new Error("Field 'stop' must be a string or an array of strings.");
    }
  }

  const reasoningEffort = parseReasoningEffort(body.reasoning_effort);

  return { tools, toolChoice, parallelToolCalls, temperature, topP, stop, reasoningEffort };
}

function parseMaxTokens(val: unknown, fieldName: string, cap: number): number | undefined {
  if (val === undefined || val === null) {
    return undefined;
  }
  if (typeof val !== "number" || !Number.isInteger(val) || val < 1) {
    throw new Error(`Field '${fieldName}' must be a positive integer.`);
  }
  return Math.min(val, cap);
}

/**
 * Answer a wallet that cannot pay (402) or a host that charges in another token (409), and return
 * true. Anything else is left to the caller.
 */
function sendPaymentError(res: ServerResponse, err: unknown): boolean {
  if (err instanceof PaymentBalanceError) {
    sendOpenAiError(res, 402, err.message, "insufficient_wallet_balance", err.code, {
      address: err.address,
      needed_stroops: Number(err.neededUnits),
      needed_usdc: formatUsdcUnits(err.neededUnits),
      balance_usdc: err.balanceUnits === null ? null : formatUsdcUnits(err.balanceUnits),
    });
    return true;
  }
  if (err instanceof PaymentTokenError) {
    sendOpenAiError(res, 409, err.message, "conflict_error", err.code, {
      advertised_token: err.advertised,
      configured_token: err.configured,
    });
    return true;
  }
  return false;
}

/** Answer 400 and return true when a body still uses a field from before amounts were in USDC. */
function refuseXlmFields(res: ServerResponse, body: unknown): boolean {
  if (!body || typeof body !== "object") return false;
  const old = Object.keys(body).find((key) => key.endsWith("_xlm"));
  if (old === undefined) return false;
  sendOpenAiError(
    res,
    400,
    `Field '${old}' was renamed to '${old.replace(/_xlm$/, "_usdc")}': amounts are now in USDC.`,
    "invalid_request_error",
    "renamed_field",
  );
  return true;
}

/** A Coordinator's own HTTP status is not passed on: its 401 is not a wrong key for this proxy. */
function sendVaultError(res: ServerResponse, err: VaultError): void {
  const extra = Object.fromEntries(
    ["available_stroops", "retry_after_ledger", "tx_hash"]
      .filter((key) => err.details[key] !== undefined)
      .map((key) => [key, err.details[key]]),
  );
  if (
    isCoordinatorUnreachable(err) ||
    err.code === "coordinator_busy" ||
    err.code === "vault_rpc_unavailable"
  ) {
    sendOpenAiError(res, 503, err.message, "server_error", err.code, extra);
    return;
  }
  switch (err.code) {
    case "vault_budget_exhausted":
    case "insufficient_vault_balance":
      sendOpenAiError(res, 402, err.message, "insufficient_vault_budget", err.code, extra);
      return;
    case "vault_not_open":
    case "vault_not_active":
    case "vault_tx_pending":
    case "vault_session_closed":
    case "vault_lock_lost":
    case "withdraw_in_progress":
      sendOpenAiError(res, 409, err.message, "conflict_error", err.code, extra);
      return;
    default:
      sendOpenAiError(res, 502, err.message, "upstream_error", err.code, extra);
  }
}

function sendTurnError(res: ServerResponse, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  if (sendPaymentError(res, err)) return;
  if (err instanceof VaultError) {
    sendVaultError(res, err);
  } else if (err instanceof SessionClosedError) {
    sendOpenAiError(res, 409, message, "conflict_error", "channel_closed");
  } else if (err instanceof ChannelExpiredError) {
    sendOpenAiError(res, 402, message, "insufficient_channel_budget", "channel_expired");
  } else if (err instanceof ContextLengthExceededError) {
    sendOpenAiError(res, 400, message, "invalid_request_error", "context_length_exceeded", {
      ...(err.promptTokens !== undefined ? { prompt_tokens: err.promptTokens } : {}),
      ...(err.maxModelLen !== undefined ? { max_model_len: err.maxModelLen } : {}),
    });
  } else if (err instanceof MppStreamRejectedError && err.errorCode === "rate_limit_exceeded") {
    sendOpenAiError(res, 429, message, "rate_limit_error", "rate_limit_exceeded");
  } else if (err instanceof MppStreamRejectedError && err.errorCode === "unknown_model") {
    sendOpenAiError(res, 400, message, "invalid_request_error", "model_not_found");
  } else if (
    err instanceof MppStreamRejectedError &&
    (err.errorCode === "unverified_relay" ||
      err.errorCode === "invalid_request" ||
      err.errorCode === "price_exceeds_max" ||
      err.errorCode === "model_price_exceeds_channel")
  ) {
    sendOpenAiError(res, 400, message, "invalid_request_error", err.errorCode);
  } else if (err instanceof MppStreamRejectedError && err.errorCode === "model_access_denied") {
    sendOpenAiError(res, 403, message, "permission_error", "model_access_denied");
  } else if (err instanceof MppStreamRejectedError && err.errorCode === "upstream_unavailable") {
    sendOpenAiError(res, 503, message, "server_error", "upstream_unavailable");
  } else if (err instanceof MppStreamRejectedError && err.errorCode === "tools_unsupported") {
    sendOpenAiError(res, 400, message, "invalid_request_error", "tools_unsupported");
  } else if (err instanceof PrivacyGuardError) {
    sendOpenAiError(res, 400, err.warningText, "privacy_guard_blocked", "secret_detected", {
      findings: err.scan.findings.map((f) => ({ kind: f.kind, severity: f.severity })),
    });
  } else if (err instanceof ChannelBudgetError) {
    sendOpenAiError(res, 402, message, "insufficient_channel_budget", "budget_exhausted");
  } else if (err instanceof VoucherIntegrityError) {
    sendOpenAiError(res, 502, message, "voucher_integrity_error", "voucher_mismatch");
  } else {
    sendOpenAiError(res, 502, message, "upstream_error", "mpp_stream_failed");
  }
}

function estimatePromptTokens(messages: MppChatMessage[], tools?: MppToolDefinition[]): number {
  let chars = 0;
  for (const m of messages) {
    if (typeof m.content === "string") chars += m.content.length;
    if (m.role === "assistant" && m.tool_calls) {
      for (const call of m.tool_calls) {
        chars += call.function.name.length + call.function.arguments.length;
      }
    }
  }
  if (tools && tools.length > 0) {
    chars += JSON.stringify(tools).length;
  }
  return Math.max(1, Math.ceil(chars / 4));
}

/**
 * `completion_tokens` is the provider's output count where it reported one, hidden thinking
 * included, and otherwise the streamed units. A declined charge's counts are not repeated.
 */
function buildOpenAiUsage(
  promptTokens: number,
  streamedTokens: number,
  bedrockUsage: MppBedrockUsage | undefined,
  finalCharge: SessionTurnResult["finalCharge"],
): Record<string, unknown> {
  let completionTokens = streamedTokens;
  if (finalCharge?.pay) {
    completionTokens = finalCharge.usage.output_tokens;
  } else if (
    !finalCharge &&
    bedrockUsage?.metadata_usage_received === true &&
    Number.isSafeInteger(bedrockUsage.output_tokens) &&
    bedrockUsage.output_tokens >= 0
  ) {
    completionTokens = bedrockUsage.output_tokens;
  }
  const usage: Record<string, unknown> = {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  };
  if (
    bedrockUsage &&
    typeof bedrockUsage.cache_read_input_tokens === "number" &&
    bedrockUsage.cache_read_input_tokens > 0
  ) {
    usage.prompt_tokens_details = {
      cached_tokens: bedrockUsage.cache_read_input_tokens,
    };
  }
  if (finalCharge?.pay) {
    usage.completion_tokens_details = { reasoning_tokens: finalCharge.usage.hidden_thinking_tokens };
  }
  return usage;
}

/** One line per reply that paid a final charge, saying what it was for. */
function logFinalCharge(log: (line: string) => void, turnRes: ProxyTurnResult): void {
  const charge = turnRes.finalCharge;
  if (!charge?.pay || charge.amountStroops === 0n) return;
  const { usage } = charge;
  log(
    `[charge] turn #${turnRes.turn.turnIndex}: ${usage.output_tokens - usage.hidden_thinking_tokens} visible output tokens, ${usage.hidden_thinking_tokens} hidden thinking (reported by the provider), ${usage.input_tokens} input, ${usage.cache_read_tokens} cached input, ${usage.cache_write_tokens} stored in the cache, ${formatUsdcUnits(charge.turnAmountStroops)} USDC total.`,
  );
}

/**
 * Fail a reply that was cut short although its client is still there, for example because the
 * connection to the relay broke. It is paid by now, but must not pass for a finished one.
 */
function assertWholeReply(turnRes: ProxyTurnResult): void {
  if (!turnRes.receipt.stopped) return;
  throw new Error(
    "This reply broke off before its end. What it cost up to there is paid. Send the request again to get a whole reply.",
  );
}

/** Where one chat request goes. */
interface ProxyRoute {
  /** Model name for `runTurn`; undefined means the default. */
  model: string | undefined;
  modelId: string;
  maxOutputTokens: number;
  sseHeaders: () => Record<string, string>;
}

interface ProxyTurnResult extends Omit<SessionTurnResult, "turn"> {
  turn: Pick<
    RecordedTurn,
    "turnIndex" | "streamId" | "turnTokens" | "traceRoot" | "responseHash" | "tokPerSec" | "finishReason"
  >;
  /** What paid for the turn, for the log. */
  account: string;
  totalTokens: number;
  spentStroops: bigint;
  /** Payment details for the `starcast` field of the reply. */
  payment: Record<string, unknown>;
}

/** What a payment mode supplies. `startProxyServer` does everything else. */
interface ProxyBackend {
  startingMessage: string;
  defaultMaxTokens: number;
  status: () => unknown;
  models: (created: number) => Record<string, unknown>[];
  /** Pick the host and model for a request, or throw. */
  route: (model: string | undefined) => ProxyRoute;
  runTurn: (req: SessionTurnRequest, callbacks?: SessionTurnCallbacks) => Promise<ProxyTurnResult>;
  /** Handle a route that only this mode has. False if there is no such route. */
  handle: (
    method: string,
    urlPath: string,
    req: IncomingMessage,
    res: ServerResponse,
  ) => Promise<boolean>;
  ensureOpen: () => Promise<unknown>;
  cancelActiveTurns: () => void;
  close: () => Promise<void>;
  retire: () => void;
}

/** Who may move wallet funds through the proxy. */
interface ProxyPolicy {
  authenticated: boolean;
  allowUnauthenticatedTopUp: boolean;
  maxTopUpStroops: bigint;
}

/** Answer 403 and return true if this proxy does not take top-ups. */
function refuseTopUp(res: ServerResponse, policy: ProxyPolicy, urlPath: string): boolean {
  if (policy.authenticated || policy.allowUnauthenticatedTopUp) return false;
  sendOpenAiError(
    res,
    403,
    `POST ${urlPath} can spend USDC directly from your wallet. Start the proxy with --api-key or --allow-unauthenticated-topup to enable it.`,
    "permission_error",
    "topup_requires_auth",
  );
  return true;
}

/** Answer 400 and return true if a top-up is missing its amount or is above the cap. */
function refuseTopUpAmount(
  res: ServerResponse,
  policy: ProxyPolicy,
  extraUsdc: number | string | undefined,
): extraUsdc is undefined {
  if (extraUsdc === undefined) {
    sendOpenAiError(
      res,
      400,
      "Missing required field 'extra_usdc'.",
      "invalid_request_error",
      "missing_extra_usdc",
    );
    return true;
  }
  const requestedStroops = usdcToUnits(extraUsdc);
  if (requestedStroops <= policy.maxTopUpStroops) return false;
  sendOpenAiError(
    res,
    400,
    `Requested top-up (${formatUsdcUnits(requestedStroops)} USDC) exceeds configured --max-topup-usdc cap (${formatUsdcUnits(policy.maxTopUpStroops)} USDC).`,
    "invalid_request_error",
    "topup_limit_exceeded",
  );
  return true;
}

function turnMeta(turnRes: ProxyTurnResult, responseModel: string): Record<string, unknown> {
  return {
    ...turnRes.payment,
    stream_id: turnRes.turn.streamId,
    turn_index: turnRes.turn.turnIndex,
    model_id: responseModel,
    ...(turnRes.receipt.bedrock_model_id
      ? { bedrock_model_id: turnRes.receipt.bedrock_model_id }
      : {}),
    ...(turnRes.bedrockUsage ? { bedrock_usage: turnRes.bedrockUsage } : {}),
    trace_root: turnRes.turn.traceRoot,
  };
}

const STARCAST_MODEL_ALIAS = { id: "starcast", object: "model", owned_by: "starcast-stellar-mpp" };

/** `/v1/models` entries for one provider. `terms` says how its models are paid for. */
function modelEntries(
  created: number,
  provider: {
    info: MppProviderInfo;
    modelId: string;
    modelSlot: number;
    weightsRoot: string;
    verificationMode: string;
    isUnverifiedRelay: boolean;
    pricePerTokenStroops: bigint;
  },
  terms: Record<string, unknown>,
): Record<string, unknown>[] {
  const { info } = provider;
  const model = { model_slot: provider.modelSlot, weights_root: provider.weightsRoot };
  if (!info.models?.length) {
    return [
      {
        id: provider.modelId,
        object: "model",
        created,
        owned_by: "starcast-stellar-mpp",
        starcast: {
          ...model,
          price_per_token_stroops: Number(provider.pricePerTokenStroops),
          ...terms,
        },
      },
    ];
  }
  return info.models.map((m: MppAdvertisedModel) => ({
    id: m.id,
    object: "model",
    created,
    owned_by: m.provider
      ? `starcast-bedrock-${m.provider.toLowerCase().replace(/\s+/g, "-")}`
      : "starcast-stellar-mpp",
    starcast: {
      ...model,
      verification_mode: m.verification_mode ?? provider.verificationMode,
      privacy_tier: info.privacy_tier,
      supports_opml_dispute: !provider.isUnverifiedRelay,
      ...(m.bedrock_model_id ? { bedrock_model_id: m.bedrock_model_id } : {}),
      ...(m.region || info.bedrock_region ? { bedrock_region: m.region ?? info.bedrock_region } : {}),
      ...(m.access_type ? { access_type: m.access_type } : {}),
      ...(m.max_context_tokens ? { max_context_tokens: m.max_context_tokens } : {}),
      ...(m.max_output_tokens ? { max_output_tokens: m.max_output_tokens } : {}),
      ...(m.supports_prompt_caching !== undefined
        ? { supports_prompt_caching: m.supports_prompt_caching }
        : {}),
      price_per_token_stroops: m.price_per_token_stroops ?? Number(provider.pricePerTokenStroops),
      ...terms,
    },
  }));
}

// ---------------------------------------------------------------------------
// Payment channel mode
// ---------------------------------------------------------------------------

function channelBackend(
  session: MppChannelSession,
  policy: ProxyPolicy,
  log: (line: string) => void,
): ProxyBackend {
  const handle: ProxyBackend["handle"] = async (method, urlPath, req, res) => {
    if (method === "POST" && urlPath === "/v1/mpp/topup") {
      if (refuseTopUp(res, policy, urlPath)) return true;
      try {
        const body = (await readJsonBody(req)) as {
          extra_usdc?: number | string;
          sync_only?: boolean;
          operation_id?: string;
        };
        if (refuseXlmFields(res, body)) return true;
        const syncOnly = Boolean(body.sync_only);
        const operationId =
          typeof body.operation_id === "string" && body.operation_id.trim().length > 0
            ? body.operation_id.trim()
            : undefined;
        if (!syncOnly && body.extra_usdc === undefined) {
          sendOpenAiError(
            res,
            400,
            "Missing required field 'extra_usdc' (or set 'sync_only': true to retry a confirmed top-up sync).",
            "invalid_request_error",
            "missing_extra_usdc",
          );
          return true;
        }
        if (!syncOnly && refuseTopUpAmount(res, policy, body.extra_usdc)) return true;
        const topup = await session.topUp(body.extra_usdc, { syncOnly, operationId });
        sendJson(res, 200, {
          ok: true,
          channel_id: Number(topup.channelId),
          extra_stroops: Number(topup.extraStroops),
          deposit_stroops: Number(topup.newDepositStroops),
          deposit_usdc: formatUsdcUnits(topup.newDepositStroops),
          remaining_usdc: formatUsdcUnits(session.remainingStroops),
          tx_hash: topup.txHash,
          gateway_synced: topup.gatewaySynced,
          retried_sync_only: topup.retriedSyncOnly,
        });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err);
          return true;
        }
        if (err instanceof SessionClosedError) {
          sendOpenAiError(res, 409, err.message, "conflict_error", "channel_closed");
          return true;
        }
        if (sendPaymentError(res, err)) return true;
        if (err instanceof TopUpSyncError) {
          sendOpenAiError(res, 502, err.message, "upstream_sync_error", "topup_sync_failed", {
            tx_hash: err.txHash,
            tx_confirmed: err.txConfirmed,
            ...(err.confirmedDepositStroops !== null
              ? {
                  confirmed_deposit_stroops: Number(err.confirmedDepositStroops),
                  confirmed_deposit_usdc: formatUsdcUnits(err.confirmedDepositStroops),
                }
              : {
                  expected_deposit_stroops: Number(err.expectedDepositStroops),
                  expected_deposit_usdc: formatUsdcUnits(err.expectedDepositStroops),
                }),
          });
          return true;
        }
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "topup_failed",
        );
      }
      return true;
    }

    if (method === "POST" && urlPath === "/v1/mpp/dispute") {
      try {
        const body = (await readJsonBody(req)) as { turn_index?: number };
        const result = await session.disputeTurn(body.turn_index);
        sendJson(res, 200, {
          ok: true,
          disputed: result.disputed,
          discrepancy_found: result.discrepancyFound,
          reason: result.reason ?? null,
          turn_index: result.turnIndex,
          stream_id: result.streamId,
          dry_run: result.dryRun,
          awaiting_provider_commit: Boolean(result.awaitingProviderCommit),
          converged_layer: result.convergedLayer,
          rounds: result.rounds,
          job_id: result.jobId !== undefined ? Number(result.jobId) : null,
          slash_tx_hash: result.slashTxHash ?? null,
          settle_tx_hash: result.settleTxHash ?? null,
          settled_status: result.settledChannel?.status ?? null,
          claimed_y_q10: result.bundle.claimed_y_q10,
          computed_y_q10: result.bundle.computed_y_q10,
        });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err);
          return true;
        }
        if (err instanceof SessionClosedError) {
          sendOpenAiError(res, 409, err.message, "conflict_error", "channel_closed");
          return true;
        }
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "dispute_failed",
          session.activeDisputeJobId !== null
            ? { active_dispute_job_id: Number(session.activeDisputeJobId) }
            : undefined,
        );
      }
      return true;
    }

    if (method === "POST" && urlPath === "/v1/mpp/reconcile") {
      try {
        const body = (await readJsonBody(req)) as { accept_tokens?: number };
        await session.reconcileUsage(body.accept_tokens);
        sendJson(res, 200, session.getStatusSnapshot());
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err);
          return true;
        }
        sendOpenAiError(
          res,
          409,
          err instanceof Error ? err.message : String(err),
          "conflict_error",
          "reconcile_failed",
        );
      }
      return true;
    }

    if (method === "POST" && urlPath === "/v1/mpp/close") {
      try {
        const body = (await readJsonBody(req)) as {
          accept_tampered?: boolean;
          unilateral_relay?: boolean;
        };
        const closed = await session.close({
          acceptTampered: body.accept_tampered === true,
          unilateralRelay: body.unilateral_relay === true,
        });
        sendJson(res, 200, {
          ok: true,
          already_closed: closed.alreadyClosed,
          settled_on_chain: closed.settledOnChain,
          settlement_state: closed.settlementState,
          channel_id: closed.channelId !== null ? Number(closed.channelId) : null,
          cumulative_tokens: Number(closed.cumulativeTokens),
          usage_usdc: formatUsdcUnits(closed.usageAmountStroops),
          settled_paid_usdc:
            closed.settledPaidStroops !== null ? formatUsdcUnits(closed.settledPaidStroops) : null,
          settled_refund_usdc:
            closed.settledRefundStroops !== null
              ? formatUsdcUnits(closed.settledRefundStroops)
              : null,
          spent_usdc:
            closed.settledPaidStroops !== null ? formatUsdcUnits(closed.settledPaidStroops) : null,
          refund_usdc:
            closed.settledRefundStroops !== null
              ? formatUsdcUnits(closed.settledRefundStroops)
              : null,
          expected_spent_usdc: formatUsdcUnits(closed.expectedSpentStroops),
          expected_refund_usdc: formatUsdcUnits(closed.expectedRefundStroops),
          expiry_ledger: closed.expiryLedger,
          cooperative_close_tx_hash: closed.cooperativeCloseTxHash ?? null,
          settlement_tx_hash: closed.settlementTxHash ?? null,
          note: closed.note,
        });
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err);
          return true;
        }
        if (err instanceof TamperedTurnError) {
          sendOpenAiError(res, 409, err.message, "conflict_error", "tampered_turn", {
            turn_indexes: err.turnIndexes,
          });
          return true;
        }
        const snap = session.getStatusSnapshot();
        const extra: Record<string, unknown> = {};
        if (snap.pending_open_tx !== null) {
          extra.pending_open_tx = snap.pending_open_tx;
        }
        if (snap.unreconciled_voucher_seq !== null) {
          extra.unreconciled_voucher_seq = snap.unreconciled_voucher_seq;
          extra.unreconciled_tokens = snap.unreconciled_tokens;
          extra.unreconciled_usdc = snap.unreconciled_usdc;
        }
        if (snap.active_dispute_job_id !== null) {
          extra.active_dispute_job_id = snap.active_dispute_job_id;
        }
        sendOpenAiError(
          res,
          500,
          err instanceof Error ? err.message : String(err),
          "server_error",
          "close_failed",
          Object.keys(extra).length > 0 ? extra : undefined,
        );
      }
      return true;
    }

    return false;
  };

  return {
    startingMessage: "Starcast proxy is starting and opening its MPP channel.",
    defaultMaxTokens: session.defaultMaxTokens,
    status: () => session.getStatusSnapshot(),
    models: (created) =>
      modelEntries(
        created,
        {
          info: session.providerInfo,
          modelId: session.modelId,
          modelSlot: session.modelSlot,
          weightsRoot: session.weightsRoot,
          verificationMode: session.verificationMode,
          isUnverifiedRelay: session.isUnverifiedRelay,
          pricePerTokenStroops: session.pricePerTokenStroops,
        },
        {
          channel_contract_id: session.stellar.config.mppChannelId,
          opml_judge_id: session.stellar.config.opmlJudgeV2Id,
        },
      ),
    route: (requested) => {
      const name = requested?.trim();
      // A single-model provider serves its one model whatever name the client sends.
      const model =
        session.providerInfo.models?.length && name && name.toLowerCase() !== "starcast"
          ? name
          : undefined;
      return {
        model,
        modelId: model ?? session.modelId,
        maxOutputTokens: session.getModelMaxOutputTokens(model),
        sseHeaders: () => ({
          "X-Starcast-Channel-Id": String(session.channelId),
          "X-Starcast-Model-Slot": String(session.modelSlot),
        }),
      };
    },
    runTurn: async (req, callbacks) => {
      const turnRes = await session.runTurn(req, callbacks);
      const { turn } = turnRes;
      return {
        ...turnRes,
        account: `ch=#${session.channelId}`,
        totalTokens: turn.cumulativeTokens,
        spentStroops: turn.cumulativeAmountStroops,
        payment: {
          channel_id: Number(session.channelId),
          verification_mode: session.verificationMode,
          voucher_seq: Number(turn.finalVoucher.voucherSeq),
          cumulative_tokens: turn.cumulativeTokens,
          spent_usdc: formatUsdcUnits(turn.cumulativeAmountStroops),
          remaining_usdc: formatUsdcUnits(session.remainingStroops),
          tampered: turn.tampered,
        },
      };
    },
    handle,
    ensureOpen: () => session.ensureOpen(),
    cancelActiveTurns: () => session.cancelActiveTurn(),
    close: async () => {
      try {
        const closed = await session.close();
        if (closed.settlementTxHash && closed.settledPaidStroops !== null && closed.settledRefundStroops !== null) {
          log(
            `[proxy] Settled channel #${closed.channelId} (${closed.settlementState}): paid ${formatUsdcUnits(closed.settledPaidStroops)} USDC, refunded ${formatUsdcUnits(closed.settledRefundStroops)} USDC | ${txExplorerUrl(closed.settlementTxHash)}`,
          );
        } else if (
          closed.settlementState === "pending_provider_close" ||
          closed.settlementState === "closing_pending"
        ) {
          log(
            `[proxy] Local shutdown complete (${closed.settlementState}) | usage ${formatUsdcUnits(closed.usageAmountStroops)} USDC, expected refund ${formatUsdcUnits(closed.expectedRefundStroops)} USDC | ${closed.note}`,
          );
        } else {
          log(
            `[proxy] Shutdown complete (${closed.note}) | usage ${formatUsdcUnits(closed.usageAmountStroops)} USDC, remaining ${formatUsdcUnits(closed.expectedRefundStroops)} USDC`,
          );
        }
      } catch (err) {
        log(`[proxy] Warning during channel close: ${err instanceof Error ? err.message : String(err)}`);
        if (session.channelId !== null) {
          log(
            `[proxy] Channel #${session.channelId} is still open and its records are saved. To act on it, restart with the same options plus --resume-channel ${session.channelId} --eager-open.`,
          );
        }
      }
    },
    retire: () => session.retire(),
  };
}

// ---------------------------------------------------------------------------
// Vault mode
// ---------------------------------------------------------------------------

function vaultBackend(
  session: MppVaultSession,
  policy: ProxyPolicy & { allowUnauthenticatedWithdraw: boolean },
  log: (line: string) => void,
): ProxyBackend {
  /** Run a vault route and answer with its result, or with the error it threw. */
  const respond = async (
    req: IncomingMessage,
    res: ServerResponse,
    failureCode: string,
    work: () => Promise<Record<string, unknown> | null>,
  ): Promise<true> => {
    try {
      const body = await work();
      if (body) sendJson(res, 200, body);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) sendPayloadTooLarge(req, res, err);
      else if (sendPaymentError(res, err)) return true;
      else if (err instanceof VaultError) sendVaultError(res, err);
      else {
        const message = err instanceof Error ? err.message : String(err);
        sendOpenAiError(res, 400, message, "invalid_request_error", failureCode);
      }
    }
    return true;
  };

  return {
    startingMessage: "Starcast proxy is starting and opening its vault.",
    defaultMaxTokens: session.defaultMaxTokens,
    status: () => session.snapshot(),
    models: (created) => {
      const byId = new Map<unknown, Record<string, unknown>>();
      for (const host of session.hosts) {
        const entries = modelEntries(
          created,
          {
            info: host.info,
            modelId: host.info.model_id,
            modelSlot: host.info.model_slot,
            weightsRoot: host.info.weights_root,
            verificationMode: host.tier === 1 ? "UNVERIFIED_RELAY" : "OPML_VERIFIED",
            isUnverifiedRelay: host.tier === 1,
            pricePerTokenStroops: host.pricePerTokenStroops,
          },
          {
            tier: host.tier === 1 ? "unverified_relay" : "opml_verified",
            provider_url: host.url,
            vault_contract_id: session.stellar.config.vaultContractId,
            opml_judge_id: session.stellar.config.opmlJudgeV2Id,
          },
        );
        // Same rule as routing: the first host that has a model serves it.
        for (const entry of entries) if (!byId.has(entry.id)) byId.set(entry.id, entry);
      }
      return [...byId.values()];
    },
    route: (requested) => {
      const { host, modelId, maxOutputTokens } = session.resolveModel(requested);
      return {
        model: requested,
        modelId,
        maxOutputTokens,
        sseHeaders: () => ({
          "X-Starcast-Vault-Id": String(session.vaultId),
          "X-Starcast-Model-Slot": String(host.info.model_slot),
        }),
      };
    },
    runTurn: async (req, callbacks) => {
      const turnRes = await session.runTurn(req, callbacks);
      const { host, lease, turn } = turnRes;
      return {
        ...turnRes,
        account: `vault=#${session.vaultId} lease=#${lease.leaseId} host=${host.url}`,
        totalTokens: Number(lease.cumulativeTokens),
        spentStroops: lease.spentStroops,
        payment: {
          vault_id: Number(session.vaultId),
          lease_id: Number(lease.leaseId),
          provider: lease.provider,
          provider_url: host.url,
          tier: host.tier === 1 ? "unverified_relay" : "opml_verified",
          voucher_seq: Number(lease.voucherSeq),
          turn_usdc: formatUsdcUnits(turn.amountStroops),
          lease_spent_usdc: formatUsdcUnits(lease.spentStroops),
          lease_remaining_usdc: formatUsdcUnits(lease.capStroops - lease.spentStroops),
        },
      };
    },
    handle: async (method, urlPath, req, res) => {
      if (method === "GET" && urlPath === "/v1/mpp/vault") {
        return respond(req, res, "vault_status_failed", () => session.getStatus());
      }
      if (method === "POST" && urlPath === "/v1/mpp/vault/topup") {
        if (refuseTopUp(res, policy, urlPath)) return true;
        return respond(req, res, "topup_failed", async () => {
          const body = (await readJsonBody(req)) as { extra_usdc?: number | string };
          if (refuseXlmFields(res, body)) return null;
          const extraUsdc = body.extra_usdc;
          if (refuseTopUpAmount(res, policy, extraUsdc)) return null;
          const topup = await session.topUp(extraUsdc);
          return {
            ok: true,
            vault_id: Number(session.vaultId),
            extra_usdc: formatUsdcUnits(topup.extraStroops),
            available_usdc: formatUsdcUnits(topup.availableStroops),
            tx_hash: topup.txHash,
            recovered: topup.recovered,
          };
        });
      }
      if (method === "POST" && urlPath === "/v1/mpp/vault/withdraw") {
        // The money goes back to the user's own wallet, but any local process could stop the proxy
        // from working by emptying the vault or starting its exit.
        if (!policy.authenticated && !policy.allowUnauthenticatedWithdraw) {
          sendOpenAiError(
            res,
            403,
            `POST ${urlPath} can empty your vault. Start the proxy with --api-key or --allow-unauthenticated-withdraw to enable it.`,
            "permission_error",
            "withdraw_requires_auth",
          );
          return true;
        }
        return respond(req, res, "withdraw_failed", async () => {
          const body = (await readJsonBody(req)) as {
            amount_usdc?: number | string;
            exit_if_unreachable?: boolean;
          };
          if (refuseXlmFields(res, body)) return null;
          const result = await session.withdraw({
            amountStroops: body.amount_usdc === undefined ? undefined : usdcToUnits(body.amount_usdc),
            exitIfUnreachable: body.exit_if_unreachable === true,
          });
          return {
            ok: true,
            vault_id: Number(session.vaultId),
            withdrawn_usdc: formatUsdcUnits(result.withdrawnStroops),
            available_usdc: formatUsdcUnits(result.availableStroops),
            tx_hash: result.txHash,
            locked_leases: result.lockedLeases.map(lockedLeaseJson),
            exit: result.exit && {
              unlock_ledger: result.exit.unlockLedger,
              tx_hash: result.exit.txHash,
            },
          };
        });
      }
      if (["topup", "dispute", "reconcile", "close"].some((name) => urlPath === `/v1/mpp/${name}`)) {
        sendOpenAiError(
          res,
          404,
          `${urlPath} is for payment channels, and this proxy pays from a vault. See GET /v1/mpp/vault.`,
          "invalid_request_error",
          "not_found",
        );
        return true;
      }
      return false;
    },
    ensureOpen: () => session.ensureOpen(),
    cancelActiveTurns: () => session.cancelActiveTurns(),
    close: async () => {
      await session.close();
      if (session.vaultId !== null) {
        log(
          `[proxy] Shutdown complete. Vault #${session.vaultId} stays open for next time. To take the money out, run \`starcast vault withdraw --vault-id ${session.vaultId}\`.`,
        );
      }
    },
    retire: () => session.retire(),
  };
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

interface RunningProxyServer {
  server: http.Server;
  host: string;
  port: number;
  baseUrl: string;
  shutdown: () => Promise<void>;
}

export interface RunningStarcastProxy extends RunningProxyServer {
  session: MppChannelSession;
}

export interface RunningStarcastVaultProxy extends RunningProxyServer {
  session: MppVaultSession;
}

/** Serve chat requests paid from one payment channel. */
export async function startStarcastProxy(opts: ProxyServerOptions): Promise<RunningStarcastProxy> {
  let session!: MppChannelSession;
  const running = await startProxyServer(opts, async (policy, log) => {
    session = await MppChannelSession.init({ ...opts, eagerOpen: false, logger: log });
    return channelBackend(session, policy, log);
  });
  return { ...running, session };
}

/** Serve chat requests paid from one vault, each by the host that has the requested model. */
export async function startStarcastVaultProxy(
  opts: VaultProxyServerOptions,
): Promise<RunningStarcastVaultProxy> {
  if (opts.providerUrls.length === 0) throw new Error("--provider names no host.");
  let session!: MppVaultSession;
  const running = await startProxyServer(opts, async (policy, log) => {
    session = await MppVaultSession.init({ ...opts, logger: log });
    const allowUnauthenticatedWithdraw = opts.allowUnauthenticatedWithdraw === true;
    return vaultBackend(session, { ...policy, allowUnauthenticatedWithdraw }, log);
  });
  return { ...running, session };
}

async function startProxyServer(
  opts: ProxyHttpOptions,
  openBackend: (policy: ProxyPolicy, log: (line: string) => void) => Promise<ProxyBackend>,
): Promise<RunningProxyServer> {
  const host = opts.host || "127.0.0.1";
  const requestedPort = opts.port ?? 8080;
  const log = opts.logger ?? ((line: string) => process.stderr.write(`${line}\n`));
  const { apiKey } = opts;
  const allowClientPrivacyOverride = opts.allowClientPrivacyOverride === true;
  const policy: ProxyPolicy = {
    authenticated: Boolean(apiKey),
    allowUnauthenticatedTopUp: opts.allowUnauthenticatedTopUp === true,
    maxTopUpStroops: usdcToUnits(opts.maxTopUpUsdc ?? TESTNET_DEFAULTS.defaultMaxTopUpUsdc),
  };
  if (policy.maxTopUpStroops <= 0n) {
    throw new Error("--max-topup-usdc must be greater than 0 USDC.");
  }
  if (!apiKey && !isLoopbackHostname(host)) {
    throw new Error(
      `Listening on ${host} lets other machines spend your channel deposit. Set --api-key (or STARCAST_PROXY_API_KEY), or use --host 127.0.0.1.`,
    );
  }
  let boundPort = requestedPort;
  const isOwnOrigin = (origin: string): boolean => {
    if (boundPort <= 0) return false;
    try {
      const parsed = new URL(origin);
      if (parsed.protocol !== "http:") return false;
      const originPort = parsed.port ? Number(parsed.port) : 80;
      return originPort === boundPort && isLoopbackHostname(parsed.hostname);
    } catch {
      return false;
    }
  };
  const originAllowed = (origin: string) =>
    Boolean(opts.allowedOrigins?.includes(origin)) ||
    isOwnOrigin(origin) ||
    (Boolean(apiKey) && isLoopbackUrl(origin));

  // Never fund a channel or vault until the HTTP listener has successfully bound its port.
  // Otherwise a busy port (EADDRINUSE) would leave a freshly funded deposit locked on-chain.
  const backend = await openBackend(policy, log);

  let ready = false;

  const handleRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method || "GET").toUpperCase();
    const urlPath = (req.url || "/").split("?")[0];

    // Browsers let any website POST here, so the Origin check is what stops one from spending. The
    // Host check stops a site that points its own DNS name at this machine.
    const origin = req.headers.origin;
    if (origin !== undefined) {
      if (!originAllowed(origin)) {
        sendOpenAiError(
          res,
          403,
          `Requests from ${origin} are not allowed. Start the proxy with --cors-origin ${origin} (or --api-key) to allow them.`,
          "permission_error",
          "origin_not_allowed",
        );
        return;
      }
      setCorsHeaders(res, origin, allowClientPrivacyOverride);
    }
    if (!apiKey && !isLoopbackUrl(`http://${req.headers.host}`)) {
      sendOpenAiError(
        res,
        403,
        `Host "${req.headers.host}" is not this machine. Use http://127.0.0.1, or set --api-key to serve other names.`,
        "permission_error",
        "host_not_allowed",
      );
      return;
    }
    if (apiKey && method !== "OPTIONS" && !bearerMatches(req.headers.authorization, apiKey)) {
      sendOpenAiError(res, 401, "Missing or wrong API key.", "authentication_error", "invalid_api_key");
      return;
    }

    if (method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (!ready) {
      sendOpenAiError(
        res,
        503,
        backend.startingMessage,
        "server_error",
        "proxy_starting",
      );
      return;
    }

    if (method === "GET" && (urlPath === "/health" || urlPath === "/v1/mpp/status")) {
      sendJson(res, 200, backend.status());
      return;
    }

    if (method === "GET" && (urlPath === "/v1/models" || urlPath === "/models")) {
      const created = Math.floor(Date.now() / 1000);
      sendJson(res, 200, {
        object: "list",
        data: [...backend.models(created), { ...STARCAST_MODEL_ALIAS, created }],
      });
      return;
    }

    if (method === "POST" && (urlPath === "/v1/chat/completions" || urlPath === "/chat/completions")) {
      let parsed: OpenAiChatCompletionRequest;
      let messages: MppChatMessage[];
      let options: ParsedChatOptions;
      let maxTokens: number;
      let route: ProxyRoute;
      try {
        parsed = (await readJsonBody(req)) as OpenAiChatCompletionRequest;
        options = parseAndValidateOptions(parsed);
        messages = normalizeOpenAiMessages(parsed.messages);
        route = backend.route(typeof parsed.model === "string" ? parsed.model : undefined);
        const modelMaxCap = route.maxOutputTokens;
        const maxCompletionTokens = parseMaxTokens(
          parsed.max_completion_tokens,
          "max_completion_tokens",
          modelMaxCap,
        );
        const maxTokensField = parseMaxTokens(
          parsed.max_tokens,
          "max_tokens",
          modelMaxCap,
        );
        maxTokens = maxCompletionTokens ?? maxTokensField ?? Math.min(backend.defaultMaxTokens, modelMaxCap);
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          sendPayloadTooLarge(req, res, err);
          return;
        }
        if (err instanceof MppStreamRejectedError) {
          sendTurnError(res, err);
          return;
        }
        sendOpenAiError(
          res,
          400,
          err instanceof Error ? err.message : String(err),
          "invalid_request_error",
          "invalid_body",
        );
        return;
      }

      const isStream = Boolean(parsed.stream);
      const includeUsage = Boolean(parsed.stream_options?.include_usage);
      const headerFraud = String(req.headers["x-starcast-simulate-fraud"] || "").toLowerCase();
      const simulateFraud =
        headerFraud === "1" || headerFraud === "true" ? true : undefined;
      const headerAllowSensitive = String(req.headers["x-starcast-allow-sensitive"] || "").toLowerCase();
      const allowSensitive =
        allowClientPrivacyOverride &&
        (headerAllowSensitive === "1" || headerAllowSensitive === "true")
          ? true
          : undefined;

      const completionId = `chatcmpl-${crypto.randomBytes(12).toString("hex")}`;
      const created = Math.floor(Date.now() / 1000);
      let responseModel = route.modelId;
      const estimatedPromptTokens = estimatePromptTokens(messages, options.tools);

      const abortController = new AbortController();
      res.on("close", () => {
        if (!res.writableEnded) {
          abortController.abort();
        }
      });

      const turnRequest: SessionTurnRequest = {
        model: route.model,
        messages,
        ...options,
        maxTokens,
        simulateFraud,
        allowSensitive,
        signal: abortController.signal,
      };

      if (!isStream) {
        try {
          // `turnRes.fullText` is what the receipt commits to: thinking and answer in one string.
          let thinking = "";
          let answer = "";
          const turnRes = await backend.runTurn(turnRequest, {
            onToken: (tok) => {
              if (tok.in_think) thinking += tok.token_text;
              else answer += tok.token_text;
            },
          });
          responseModel = turnRes.modelId || responseModel;
          logFinalCharge(log, turnRes);
          const completionTokens = turnRes.turn.turnTokens;
          const promptTokens = turnRes.promptTokens ?? estimatedPromptTokens;
          if (turnRes.abortedByClient || res.writableEnded || res.destroyed) {
            log(
              `[proxy] aborted turn #${turnRes.turn.turnIndex} ${turnRes.account} accounted +${completionTokens} tok (total ${turnRes.totalTokens} tok)`,
            );
            return;
          }
          log(
            `[proxy] turn #${turnRes.turn.turnIndex} ${turnRes.account} model=${responseModel} +${completionTokens} tok (total ${turnRes.totalTokens} tok, ${formatUsdcUnits(turnRes.spentStroops)} USDC spent, ${turnRes.turn.tokPerSec} tok/s, finish=${turnRes.turn.finishReason}, trace ${turnRes.turn.traceRoot.slice(0, 12)}...)`,
          );
          assertWholeReply(turnRes);
          const content = stripLikeGateway(answer);
          const assistantMessage: Record<string, unknown> = {
            role: "assistant",
            content: turnRes.toolCalls.length > 0 && !content ? null : content,
            ...(thinking ? { reasoning_content: thinking } : {}),
            ...(turnRes.toolCalls.length > 0 ? { tool_calls: turnRes.toolCalls } : {}),
          };
          sendJson(res, 200, {
            id: completionId,
            object: "chat.completion",
            created,
            model: responseModel,
            choices: [
              {
                index: 0,
                message: assistantMessage,
                logprobs: null,
                finish_reason: turnRes.turn.finishReason,
              },
            ],
            usage: buildOpenAiUsage(promptTokens, completionTokens, turnRes.bedrockUsage, turnRes.finalCharge),
            starcast: {
              ...turnMeta(turnRes, responseModel),
              response_hash: turnRes.turn.responseHash,
            },
          });
        } catch (err) {
          if (res.writableEnded || res.destroyed) {
            return;
          }
          sendTurnError(res, err);
        }
        return;
      }

      // OpenAI SSE streaming path (`stream: true`). Delay HTTP 200 headers until the first token
      // (or clean empty completion) so pre-token upstream 400 context_length_exceeded errors return
      // a proper HTTP 400 JSON error that triggers OpenCode auto-compaction.
      let headersSent = false;
      const writeChunk = (payload: unknown) => {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`data: ${JSON.stringify(payload)}\n\n`);
        }
      };

      const startSseIfNeeded = (streamId?: string) => {
        if (headersSent || res.writableEnded || res.destroyed) return;
        headersSent = true;
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          ...route.sseHeaders(),
          ...(streamId ? { "X-Starcast-Stream-Id": streamId } : {}),
        });
        writeChunk({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: { role: "assistant", content: "" },
              logprobs: null,
              finish_reason: null,
            },
          ],
        });
      };

      try {
        const turnRes = await backend.runTurn(turnRequest, {
          onMeta: (m) => {
            if (typeof m.model_id === "string" && m.model_id.trim().length > 0) {
              responseModel = m.model_id.trim();
            }
          },
          onToken: (tok) => {
            startSseIfNeeded(tok.stream_id);
            if (tok.tool_call_delta) {
              writeChunk({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [
                  {
                    index: 0,
                    delta: { tool_calls: [tok.tool_call_delta] },
                    logprobs: null,
                    finish_reason: null,
                  },
                ],
              });
            }
            if (tok.token_text) {
              writeChunk({
                id: completionId,
                object: "chat.completion.chunk",
                created,
                model: responseModel,
                choices: [
                  {
                    index: 0,
                    delta: tok.in_think
                      ? { reasoning_content: tok.token_text }
                      : { content: tok.token_text },
                    logprobs: null,
                    finish_reason: null,
                  },
                ],
              });
            }
          },
        });

        responseModel = turnRes.modelId || responseModel;
        logFinalCharge(log, turnRes);
        const completionTokens = turnRes.turn.turnTokens;
        const promptTokens = turnRes.promptTokens ?? estimatedPromptTokens;
        if (turnRes.abortedByClient || res.writableEnded || res.destroyed) {
          log(
            `[proxy] aborted stream turn #${turnRes.turn.turnIndex} ${turnRes.account} accounted +${completionTokens} tok (total ${turnRes.totalTokens} tok)`,
          );
          if (!res.writableEnded && !res.destroyed) {
            res.end();
          }
          return;
        }

        log(
          `[proxy] stream turn #${turnRes.turn.turnIndex} ${turnRes.account} model=${responseModel} +${completionTokens} tok (total ${turnRes.totalTokens} tok, ${formatUsdcUnits(turnRes.spentStroops)} USDC spent, ${turnRes.turn.tokPerSec} tok/s, finish=${turnRes.turn.finishReason}, trace ${turnRes.turn.traceRoot.slice(0, 12)}...)`,
        );
        assertWholeReply(turnRes);
        startSseIfNeeded(turnRes.turn.streamId);

        const starcastMeta = turnMeta(turnRes, responseModel);

        // OpenAI streaming spec: finish choice chunk first (no usage), then optional separate
        // usage chunk with `choices: []` when `stream_options.include_usage` is true.
        writeChunk({
          id: completionId,
          object: "chat.completion.chunk",
          created,
          model: responseModel,
          choices: [
            {
              index: 0,
              delta: {},
              logprobs: null,
              finish_reason: turnRes.turn.finishReason,
            },
          ],
          ...(includeUsage ? {} : { starcast: starcastMeta }),
        });

        if (includeUsage) {
          writeChunk({
            id: completionId,
            object: "chat.completion.chunk",
            created,
            model: responseModel,
            choices: [],
            usage: buildOpenAiUsage(promptTokens, completionTokens, turnRes.bedrockUsage, turnRes.finalCharge),
            starcast: starcastMeta,
          });
        }

        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      } catch (err) {
        if (res.writableEnded || res.destroyed) {
          return;
        }
        if (!headersSent) {
          sendTurnError(res, err);
          return;
        }
        writeChunk({
          error: {
            message: err instanceof Error ? err.message : String(err),
            type: err instanceof VoucherIntegrityError ? "voucher_integrity_error" : "stream_error",
          },
        });
        if (!res.writableEnded && !res.destroyed) {
          res.write("data: [DONE]\n\n");
          res.end();
        }
      }
      return;
    }

    if (await backend.handle(method, urlPath, req, res)) return;

    sendOpenAiError(res, 404, `Unknown route ${method} ${urlPath}`, "invalid_request_error", "not_found");
  };

  const server = http.createServer((req, res) => {
    void handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendOpenAiError(
          res,
          500,
          err instanceof Error ? err.message : String(err),
          "server_error",
          "internal_error",
        );
      } else if (!res.writableEnded) {
        res.end();
      }
    });
  });
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  server.keepAliveTimeout = 60_000;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(requestedPort, host, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
  } catch (err) {
    backend.retire();
    throw err;
  }

  const addr = server.address();
  const actualPort = addr && typeof addr !== "string" ? addr.port : requestedPort;
  boundPort = actualPort;

  if (opts.eagerOpen) {
    try {
      await backend.ensureOpen();
    } catch (err) {
      backend.retire();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      throw err;
    }
  }
  ready = true;

  const baseUrl = `http://${host}:${actualPort}`;

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const serverClosed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    server.closeIdleConnections?.();
    // close() waits for the running reply, so cut a long one short. It is still paid, once the relay
    // has billed it.
    const cancelTimer = setTimeout(() => backend.cancelActiveTurns(), SHUTDOWN_TURN_GRACE_MS);
    try {
      await backend.close();
    } finally {
      clearTimeout(cancelTimer);
      backend.retire();
    }
    server.closeIdleConnections?.();
    const forceClose = setTimeout(() => server.closeAllConnections(), 2_000);
    await serverClosed;
    clearTimeout(forceClose);
  };

  return { server, host, port: actualPort, baseUrl, shutdown };
}
