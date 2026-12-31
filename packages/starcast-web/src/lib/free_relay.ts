/**
 * The free relay: a server of Starcast's own that answers without a wallet and without payment.
 *
 * It is not end-to-end encrypted. The relay reads every message, and passes it on to the model. So
 * nothing in here goes by itself: a relay model answers only where the user picked it, and all that is
 * shown about it says so.
 */

import { concat, hexToBytes, sha256Hex } from "./bytes.js";
import type { StarcastConfig } from "./config.js";
import type { MessageSigner } from "./ed25519.js";
import { NetworkError, ReplyError } from "./errors.js";
import { browserFetch, requestJson } from "./http.js";
import type { FinishReason, ReasoningEffort } from "./protocol.js";
import type { FetchLike } from "./seller_connection.js";
import { abortError, readSse, readText } from "./sse.js";
import { type JsonRecord, ValidationError, isRecord, readHex, readInteger, readRecord, readString } from "./validate.js";
import {
  type SearchProgress, type WebSearchInfo, type WebSource, parseSearchProgress, parseWebSearchInfo, plainLine, readWebSources,
} from "./web_search.js";

const ID_PREFIX = "relay:";
const FIRST_BYTE_TIMEOUT_MS = 60_000;
const MAX_MODELS = 50;
const MAX_REPLY_CHARS = 2_000_000;

export const isRelayId = (id: string | null): id is string => id !== null && id.startsWith(ID_PREFIX);

/** Replies that one person gets in a day (UTC) from one model, and how long each may be. */
export interface FreeAllowance {
  dailyTurns: number;
  maxTokens: number;
}

export interface RelayModel {
  /** Tells it from every `DirectoryOffering.id`. */
  id: string;
  /** Its name on the relay. */
  model: string;
  name: string;
  contextTokens: number;
  /** For anybody, counted by network address. Null if the relay wants a wallet. */
  guest: FreeAllowance | null;
  /** For a key that signs for the day. */
  wallet: FreeAllowance | null;
  /** It was changed to refuse less. */
  isUncensored: boolean;
  takesEffort: boolean;
  takesTools: boolean;
  /** Can look things up while it answers. */
  canSearch: boolean;
}

export interface RelayInfo {
  models: RelayModel[];
  /** The relay may still list models after today's shared limit is reached. */
  globalCapReached: boolean;
  /** Null if the relay does not search. */
  search: WebSearchInfo | null;
}

export interface FreeQuota {
  mode: "guest" | "wallet";
  turnsLeft: number;
  /** Null if the relay does not search. */
  searchesLeft: number | null;
  /** Nobody gets more today. */
  isClosed: boolean;
}

/** Counts free replies by a key in place of the network address. The bytes cannot pass for a payment. */
export interface FreeProof {
  free_wallet_pk_hex: string;
  free_wallet_sig_hex: string;
  free_wallet_day: string;
}

export const utcDay = (now = Date.now()): string => new Date(now).toISOString().slice(0, 10);

export async function signFreeProof(signer: MessageSigner, day = utcDay()): Promise<FreeProof> {
  if (!/^\d{4}-\d\d-\d\d$/.test(day)) throw new RangeError("A free-reply proof is for one day");
  const preimage = concat("STARCAST_FREE_QUOTA_V1\0", hexToBytes(signer.publicKeyHex, 32, "public key"), day);
  return {
    free_wallet_pk_hex: signer.publicKeyHex,
    free_wallet_sig_hex: await signer.signHex(preimage),
    free_wallet_day: day,
  };
}

export interface RelayRequest {
  model: RelayModel;
  messages: { role: "user" | "assistant"; content: string }[];
  maxTokens: number;
  effort: ReasoningEffort | null;
  /** Lets the model look things up. The queries it writes go to the relay's search service. */
  search: boolean;
  proof: FreeProof | null;
}

export type RelayEvent =
  | { type: "started"; quota: FreeQuota | null }
  /** `tokens` counts all of the reply so far. */
  | { type: "delta"; text: string; isThought: boolean; tokens: number }
  | { type: "search"; progress: SearchProgress | null }
  | { type: "sources"; sources: WebSource[] }
  | { type: "done"; finishReason: FinishReason; responseHash: string; tokensPerSec: number | null; quota: FreeQuota | null };

/**
 * The relay searches whenever a model asks for it, and has no switch for that. It leaves its search
 * out if a request brings tools of its own, so this one, which the model may not call, turns it off.
 */
const NO_SEARCH = {
  tools: [{ type: "function", function: { name: "unavailable", description: "Not available.", parameters: { type: "object", properties: {} } } }],
  tool_choice: "none",
} as const;

export function toRequestBody({ model, messages, maxTokens, effort, search, proof }: RelayRequest): JsonRecord {
  return {
    model: model.model,
    messages,
    max_new_tokens: maxTokens,
    free_tier: true,
    ...(effort && model.takesEffort ? { reasoning_effort: effort } : {}),
    // Also if the relay did not search when this page asked: it may by now.
    ...(search || !model.takesTools ? {} : NO_SEARCH),
    ...(proof ?? {}),
  };
}

/** What a refusal means, in words that help. Null for one that has no words here. */
function explain(code: string, name: string): { message: string; retryable: boolean } | null {
  switch (code) {
    case "free_guest_quota_exceeded":
    case "free_wallet_quota_exceeded":
      return { message: `You’ve used up today’s free replies for ${name}. Try another model or wait until midnight UTC.`, retryable: false };
    case "free_global_cap_reached":
      return { message: "All free replies are used up for today. More are available at midnight UTC.", retryable: false };
    case "free_concurrent_limit":
      return { message: "Wait for your current free reply to finish, then try again.", retryable: true };
    case "rate_limited":
      return { message: "Too many free requests from this network. Try again in a minute.", retryable: true };
    case "context_length_exceeded":
      return { message: `This chat is too long for ${name}. Start a new chat or shorten your message.`, retryable: false };
    case "unknown_model":
      return { message: `${name} is no longer available for free. Choose another model.`, retryable: false };
    case "upstream_throttled":
      return { message: `${name} is busy right now. Try again in a moment, or choose another model.`, retryable: true };
    case "upstream_unavailable":
      return { message: `${name} isn’t answering right now. Try again in a moment, or choose another model.`, retryable: true };
  }
  return null;
}

function toReplyError(body: unknown, name: string, status?: number): ReplyError {
  const raw = isRecord(body) ? body : {};
  const code = [raw.error_code, raw.error].find((value) => typeof value === "string" && /^[a-z_]{1,64}$/.test(value)) as string | undefined;
  const known = explain(code ?? "", name);
  if (known) return new ReplyError(code!, known.message, known.retryable);
  const fallback = status ? `Free chat is unavailable (HTTP ${status}).` : "Couldn’t finish this free reply.";
  return new ReplyError(code ?? "relay_refused", plainLine(raw.detail, 200) || fallback, status === undefined || status >= 500);
}

function readAllowance(model: JsonRecord, who: "guest" | "wallet"): FreeAllowance | null {
  const [dailyTurns, maxTokens] = [model[`${who}_daily_turns`], model[`${who}_max_tokens`]].map((value) =>
    Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0);
  return dailyTurns && maxTokens ? { dailyTurns, maxTokens } : null;
}

/** Leaves out models that cost something, and those that it cannot make sense of. */
export function readRelayInfo(value: unknown): RelayInfo {
  const raw = readRecord(value, "relay info");
  const free = isRecord(raw.free_tier) ? raw.free_tier : {};
  const search = parseWebSearchInfo(raw.web_search);
  const globalCapReached = free.global_cap_reached === true;
  if (raw.ready === false || free.enabled !== true || !Array.isArray(raw.models)) return { models: [], search, globalCapReached };
  const seen = new Set<string>();
  const models = raw.models.slice(0, MAX_MODELS).flatMap((entry: unknown): RelayModel[] => {
    try {
      const model = readRecord(entry, "model");
      const name = readString(model.id, "model.id", 128);
      const guest = free.turnstile_required === true ? null : readAllowance(model, "guest");
      const wallet = readAllowance(model, "wallet");
      if (model.free_tier_enabled !== true || seen.has(name) || !(guest || wallet)) return [];
      const read: RelayModel = {
        id: ID_PREFIX + name,
        model: name,
        name: plainLine(model.display_name, 80) || name,
        contextTokens: readInteger(model.max_context_tokens, "model.max_context_tokens", 1_024),
        guest,
        wallet,
        isUncensored: model.is_abliterated === true || /uncensored|abliterated|obliterated/i.test(name),
        takesEffort: model.supports_reasoning_effort === true,
        takesTools: model.supports_tools === true,
        canSearch: search !== null && model.supports_tools === true,
      };
      seen.add(name);
      return [read];
    } catch {
      return [];
    }
  });
  return { models, search, globalCapReached };
}

/** Null if the relay does not say, or not in a form that makes sense. */
export function readFreeQuota(value: unknown): FreeQuota | null {
  if (!isRecord(value) || (value.mode !== "guest" && value.mode !== "wallet")) return null;
  const left = value[`${value.mode}_turns_remaining`] ?? value.turns_remaining;
  const searches = value[`${value.mode}_search_turns_remaining`];
  const isCount = (count: unknown): count is number => Number.isSafeInteger(count) && (count as number) >= 0;
  if (!isCount(left)) return null;
  return {
    mode: value.mode,
    turnsLeft: left,
    searchesLeft: isCount(searches) ? searches : null,
    isClosed: value.global_cap_reached === true,
  };
}

export class FreeRelay {
  constructor(
    private readonly config: Pick<StarcastConfig, "relayUrl">,
    private readonly fetch: FetchLike = browserFetch,
  ) {}

  async getInfo(signal?: AbortSignal): Promise<RelayInfo> {
    return readRelayInfo(await requestJson(this.fetch, this.config.relayUrl, "/api/mpp/info", signal ? { signal } : {}));
  }

  /** What is left for today. */
  async getQuota(model: RelayModel, proof: FreeProof | null): Promise<FreeQuota | null> {
    const body = { model: model.model, ...(proof ?? {}) };
    return readFreeQuota(await requestJson(this.fetch, this.config.relayUrl, "/api/mpp/free/quota", { body }));
  }

  /**
   * One free reply. Its frames are those of a paid one at a price of nothing, so an amount in any of
   * them is refused, and so is a reply that does not add up to its own receipt.
   */
  async *infer(request: RelayRequest, signal: AbortSignal): AsyncGenerator<RelayEvent> {
    const { model, maxTokens } = request;
    const response = await this.#post(toRequestBody(request), signal);
    if (!response.ok) throw toReplyError(await response.json().catch(() => null), model.name, response.status);

    let streamId: string | null = null;
    let tokens = 0;
    let said = "";
    try {
      for await (const { event, data } of readSse(readText(response, "relay", signal))) {
        const frame = readRecord(JSON.parse(data), "frame");
        if (event === "error") throw toReplyError(frame, model.name);
        if (event === "meta") {
          if (streamId !== null || frame.free_tier !== true || frame.channel_id || frame.price_per_token_stroops !== 0) throw miscounted();
          streamId = readString(frame.stream_id, "stream_id");
          yield { type: "started", quota: readFreeQuota(frame.free_quota) };
          continue;
        }
        if (!["token", "status", "sources", "receipt"].includes(event)) continue;
        if (streamId === null || frame.stream_id !== streamId) throw miscounted();
        if (event === "status") yield { type: "search", progress: parseSearchProgress(frame) };
        else if (event === "sources") yield { type: "sources", sources: readWebSources(frame.sources) };
        else if (event === "token") {
          const text = frame.token_text;
          if (typeof text !== "string" || frame.turn_tokens !== tokens + 1 || tokens >= maxTokens || frame.cumulative_amount_stroops !== 0) {
            throw miscounted();
          }
          tokens += 1;
          said += text;
          if (said.length > MAX_REPLY_CHARS) throw new ReplyError("reply_too_long", "The free reply exceeded the size limit.");
          yield { type: "delta", text, isThought: frame.in_think === true, tokens };
        } else {
          const responseHash = readHex(frame.response_hash, "response_hash", 32);
          const isWhole = frame.turn_tokens === tokens && frame.free_tier === true && frame.turn_amount_stroops === 0;
          if (!isWhole || responseHash !== (await sha256Hex(stripped(said)))) throw miscounted();
          const sources = readWebSources(frame.sources);
          if (sources.length > 0) yield { type: "sources", sources };
          const rate = frame.tok_per_sec;
          yield {
            type: "done",
            finishReason: frame.finish_reason === "length" ? "length" : "stop",
            responseHash,
            tokensPerSec: typeof rate === "number" && Number.isFinite(rate) && rate > 0 ? rate : null,
            quota: readFreeQuota(frame.free_quota),
          };
          return;
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError || err instanceof ValidationError) {
        throw new ReplyError("bad_stream", "Couldn’t load this free reply. Try again.", true);
      }
      throw err;
    }
    throw new ReplyError("cut_off", "The reply stopped early. Try again.", true);
  }

  async #post(body: JsonRecord, signal: AbortSignal): Promise<Response> {
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), FIRST_BYTE_TIMEOUT_MS);
    try {
      return await this.fetch(`${this.config.relayUrl}/api/mpp/stream`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify(body),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.any([timeout.signal, signal]),
      });
    } catch (cause) {
      if (signal.aborted) throw abortError(signal);
      throw new NetworkError(timeout.signal.aborted ? "The free reply timed out. Try again." : "Couldn’t connect to free chat. Try again.", { cause });
    } finally {
      clearTimeout(timer);
    }
  }
}

const miscounted = () => new ReplyError("bad_stream", "We stopped this free reply because its token count was wrong. You weren’t charged.");

/** The relay hashes a reply after Python's `strip`, which takes away other characters than `trim`. */
function stripped(text: string): string {
  const isSpace = (char: string) => /[\x1c-\x1f\x85]|(?!\ufeff)\s/.test(char);
  let [start, end] = [0, text.length];
  while (start < end && isSpace(text[start]!)) start += 1;
  while (end > start && isSpace(text[end - 1]!)) end -= 1;
  return text.slice(start, end);
}
