import type { Keypair } from "@stellar/stellar-sdk";
import type {
  MppChatMessage,
  MppInfoResponse,
  MppRelayModelInfo,
  MppStreamStatusEvent,
  ReasoningEffort,
  SearchProgressStage,
  SearchProgressState,
  WebSearchSource,
} from "../types/soroban";
import { streamMppInference } from "./mpp";
import type { ChatTurn } from "./mppChat";
import { bytesToHex, sha256Hex } from "./stellar";
import { StreamTextAccumulator } from "./thinking";

// Replies that a relay pays for (docs/SPEC.md, "Free replies"). Nothing in here holds, signs or
// counts money. `ml/test_free_tier.py` checks the relay's side of the proof.

/** Whom the relay counts a free reply for: the visitor's network address, or a key that signed. */
export type FreeMode = "guest" | "wallet";

export interface FreeLimit {
  /** Replies a day, and tokens in each. */
  replies: number;
  tokens: number;
}
export type FreeOffer = Record<FreeMode, FreeLimit>;

export interface FreeProof {
  free_wallet_pk_hex: string;
  free_wallet_sig_hex: string;
  free_wallet_day: string;
}

/** What is left today. A guest is also told what a key would have. */
export interface FreeQuota {
  /** The relay's UTC day, `YYYY-MM-DD`. */
  day: string;
  mode: FreeMode;
  left: Record<FreeMode, number>;
  /** Remaining free web searches today (when the relay advertises search sub-limits). */
  searchLeft?: Record<FreeMode, number>;
  searchLimit?: Record<FreeMode, number>;
  /** The relay has given out everything it gives away in a day. */
  closed: boolean;
}

export interface ParsedWebSearchInfo {
  enabled: true;
  providerName: string;
  privacyUrl: string;
  maxResults: number;
}

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const PRIVATE_IPV4_RE =
  /^(?:127\.|10\.|0\.|169\.254\.|192\.168\.|192\.0\.[02]\.|198\.(?:1[89]|51\.100)\.|203\.0\.113\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|172\.(?:1[6-9]|2\d|3[01])\.|(?:22[4-9]|23\d|24\d|25[0-5])\.)/;
const OBFUSCATED_IP_RE = /^(?:(?:0x[0-9a-f]+|\d+)\.)*(?:0x[0-9a-f]+|\d+)$/i;

/** Validates an external HTTP(S) URL for display as a clickable link (no credentials, raw IPv6, loopback, or private hosts). */
export function parseSafeHttpUrl(raw: unknown): URL | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHARS_RE.test(trimmed) || /\s/.test(trimmed))
    return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (
    !host ||
    host.startsWith(".") ||
    host.endsWith(".") ||
    host.includes("..") ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".arpa") ||
    host.endsWith(".lan")
  )
    return null;
  // Reject ALL raw IPv6 literals (prevents IPv4-mapped `[::ffff:7f00:1]`, `fe80::/10`, ULA, NAT64, 6to4, Teredo, multicast).
  if (host.startsWith("[") || host.includes(":")) return null;
  if (PRIVATE_IPV4_RE.test(host)) return null;
  if (!host.includes(".")) return null;
  if (OBFUSCATED_IP_RE.test(host) && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return null;
  return parsed;
}

export function parseWebSearchInfo(
  info: Pick<MppInfoResponse, "web_search"> | null | undefined,
): ParsedWebSearchInfo | undefined {
  const ws = info?.web_search;
  if (!ws || ws.enabled !== true) return undefined;
  const providerName =
    (typeof ws.provider_name === "string"
      ? ws.provider_name.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim().slice(0, 80)
      : "") || "Web search";
  const privacyParsed = parseSafeHttpUrl(ws.privacy_url);
  const privacyUrl = privacyParsed && privacyParsed.protocol === "https:" ? privacyParsed.href : "";
  const rawMax = ws.max_results;
  const maxResults =
    Number.isSafeInteger(rawMax) && (rawMax as number) >= 1 && (rawMax as number) <= 8
      ? (rawMax as number)
      : 5;
  return { enabled: true, providerName, privacyUrl, maxResults };
}

const SEARCH_PROGRESS_STAGES = new Set<SearchProgressStage>([
  "planning",
  "searching",
  "reading",
  "following_up",
  "verifying",
]);
const SAFE_DOMAIN_RE = /^[a-z0-9][a-z0-9.-]{0,58}[a-z0-9]$/;

/** Sanitizes an untrusted SSE `event: status` frame into a safe `SearchProgressState`. */
export function parseSearchProgress(
  frame: MppStreamStatusEvent | null | undefined,
): SearchProgressState | undefined {
  if (!frame || typeof frame.stage !== "string") return undefined;
  const stage = frame.stage.trim().toLowerCase() as SearchProgressStage;
  if (!SEARCH_PROGRESS_STAGES.has(stage)) return undefined;
  const out: SearchProgressState = { stage };

  if (Array.isArray(frame.queries)) {
    const queries: string[] = [];
    for (const raw of frame.queries.slice(0, 3)) {
      if (typeof raw !== "string") continue;
      const clean = raw.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim().slice(0, 80);
      if (clean && !queries.includes(clean)) queries.push(clean);
    }
    if (queries.length) out.queries = queries;
  }

  if (Array.isArray(frame.domains)) {
    const domains: string[] = [];
    for (const raw of frame.domains.slice(0, 5)) {
      if (typeof raw !== "string") continue;
      const dom = raw
        .replace(CONTROL_CHARS_RE, "")
        .trim()
        .toLowerCase()
        .replace(/^www\./, "")
        .slice(0, 60);
      if (
        !dom ||
        !dom.includes(".") ||
        !SAFE_DOMAIN_RE.test(dom) ||
        dom === "localhost" ||
        dom.endsWith(".localhost") ||
        dom.endsWith(".local") ||
        dom.endsWith(".internal") ||
        dom.endsWith(".arpa") ||
        dom.endsWith(".lan") ||
        PRIVATE_IPV4_RE.test(dom) ||
        OBFUSCATED_IP_RE.test(dom)
      ) {
        continue;
      }
      if (!domains.includes(dom)) {
        domains.push(dom);
      }
    }
    if (domains.length) out.domains = domains;
  }

  if (Number.isSafeInteger(frame.count) && (frame.count as number) >= 0 && (frame.count as number) <= 100) {
    out.count = frame.count;
  }
  if (Number.isSafeInteger(frame.hop) && (frame.hop as number) >= 1 && (frame.hop as number) <= 5) {
    out.hop = frame.hop;
  }
  if (typeof frame.detail === "string") {
    const detail = frame.detail.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim().slice(0, 100);
    if (detail) out.detail = detail;
  }
  return out;
}

/** Filters and strips web search sources to safe `{index, title, url, domain}` metadata (never raw snippets). */
export function sanitizeWebSearchSources(raw: unknown): WebSearchSource[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: WebSearchSource[] = [];
  for (const item of raw) {
    if (out.length >= 16) break;
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const parsed = parseSafeHttpUrl(rec.url);
    if (!parsed) continue;
    const dedup = parsed.href.replace(/\/+$/, "").toLowerCase();
    if (seen.has(dedup)) continue;
    seen.add(dedup);
    const domain = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const rawTitle = typeof rec.title === "string" ? rec.title : domain;
    const title =
      rawTitle.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim().slice(0, 160) || domain;
    const rawIdx = rec.index;
    const index =
      Number.isSafeInteger(rawIdx) && (rawIdx as number) >= 1 && (rawIdx as number) <= 20
        ? (rawIdx as number)
        : out.length + 1;
    out.push({ index, title, url: parsed.href, domain });
  }
  return out;
}

const PROOF_TAG = "STARCAST_FREE_QUOTA_V1\0";

const count = (value: unknown) =>
  Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : 0;

/** The free replies this relay lists for a model, or nothing if there are none. */
export function freeOffer(
  info: Pick<MppInfoResponse, "free_tier"> | null | undefined,
  model: MppRelayModelInfo | undefined,
): FreeOffer | undefined {
  if (info?.free_tier?.enabled !== true || model?.free_tier_enabled !== true) return undefined;
  const offer: FreeOffer = {
    guest: { replies: count(model.guest_daily_turns), tokens: count(model.guest_max_tokens) },
    wallet: { replies: count(model.wallet_daily_turns), tokens: count(model.wallet_max_tokens) },
  };
  return offer.guest.replies || offer.wallet.replies ? offer : undefined;
}

export const utcDay = () => new Date().toISOString().slice(0, 10);

/** When the relay's day ends, and with it today's counts. */
export const dayEnd = (day: string) => Date.parse(`${day}T00:00:00Z`) + 86_400_000;

export function freeProofPreimage(publicKey: Uint8Array, day: string): Uint8Array {
  if (publicKey.length !== 32 || !/^\d{4}-\d\d-\d\d$/.test(day))
    throw new Error("A free-reply proof needs a 32-byte key and a YYYY-MM-DD day.");
  const text = new TextEncoder();
  return new Uint8Array([...text.encode(PROOF_TAG), ...publicKey, ...text.encode(day)]);
}

/** Lets the relay count replies by this key for one day. The bytes can't be read as a payment. */
export function signFreeProof(key: Keypair, day: string): FreeProof {
  const publicKey = key.rawPublicKey();
  return {
    free_wallet_pk_hex: bytesToHex(publicKey),
    free_wallet_sig_hex: bytesToHex(key.sign(freeProofPreimage(publicKey, day) as typeof publicKey)),
    free_wallet_day: day,
  };
}

export function parseFreeQuota(value: unknown): FreeQuota | undefined {
  const quota = value as Record<string, unknown> | null | undefined;
  const day = String(quota?.utc_day);
  const mode = quota?.mode;
  if (!quota || Number.isNaN(dayEnd(day)) || (mode !== "guest" && mode !== "wallet"))
    return undefined;
  const hasSearch =
    quota.guest_search_turns_limit !== undefined ||
    quota.wallet_search_turns_limit !== undefined ||
    quota.search_turns_limit !== undefined;
  return {
    day,
    mode,
    left: {
      guest: count(quota.guest_turns_remaining),
      wallet: count(quota.wallet_turns_remaining),
    },
    ...(hasSearch
      ? {
          searchLeft: {
            guest: count(quota.guest_search_turns_remaining),
            wallet: count(quota.wallet_search_turns_remaining),
          },
          searchLimit: {
            guest: count(quota.guest_search_turns_limit),
            wallet: count(quota.wallet_search_turns_limit),
          },
        }
      : {}),
    closed: quota.global_cap_reached === true,
  };
}

export async function fetchFreeQuota(
  workerUrl: string,
  model: string,
  proof: Partial<FreeProof>,
  signal: AbortSignal = AbortSignal.timeout(8_000),
): Promise<FreeQuota> {
  const res = await fetch(`${workerUrl}/api/mpp/free/quota`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, ...proof }),
    signal,
  });
  const body = (await res.json().catch(() => undefined)) as { detail?: unknown } | undefined;
  const quota = res.ok ? parseFreeQuota(body) : undefined;
  if (!quota)
    throw new Error(
      typeof body?.detail === "string" ? body.detail : "The relay didn’t say what is left today.",
    );
  return quota;
}

/** What is wrong when the relay can't get a model to answer. Trying again may help, and so may another. */
const OUTAGES: Record<string, string> = {
  upstream_throttled: "is busy right now",
  upstream_unavailable: "isn’t answering right now",
};

/**
 * Streams one free reply. Its frames are those of a paid one at a price of 0, so any amount, voucher
 * or channel in them is refused.
 */
export async function streamFreeTurn({
  workerUrl,
  model,
  modelLabel,
  modelSlot,
  mode,
  proof,
  maxTokens,
  effort,
  messages,
  signal,
  update,
  onQuota,
}: {
  workerUrl: string;
  model: string;
  modelLabel: string;
  modelSlot: number;
  mode: FreeMode;
  proof: Partial<FreeProof>;
  maxTokens: number;
  effort?: ReasoningEffort;
  messages: MppChatMessage[];
  signal: AbortSignal;
  update: (turn: ChatTurn) => void;
  onQuota: (quota: unknown) => void;
}) {
  const text = new StreamTextAccumulator();
  const turn: ChatTurn = {
    prompt: messages[messages.length - 1].content,
    streamId: "",
    answer: "",
    tokens: 0,
    rate: 0,
    modelSlot,
    modelLabel,
    free: mode,
  };
  let outage = "";
  const { receipt } = await streamMppInference({
    workerUrl,
    model,
    messages,
    maxNewTokens: maxTokens,
    reasoningEffort: effort === "auto" ? undefined : effort,
    free: proof,
    signal,
    onMeta(meta) {
      if (
        !meta.stream_id ||
        meta.free_tier !== true ||
        meta.channel_id ||
        meta.price_per_token_stroops !== 0 ||
        meta.max_new_tokens > maxTokens
      )
        throw new Error("The relay didn’t answer this as a free reply. Nothing was paid.");
      turn.streamId = meta.stream_id;
      if (typeof meta.search_provider === "string" && meta.search_provider.trim())
        turn.searchProvider = meta.search_provider.trim().slice(0, 80);
      onQuota(meta.free_quota);
      update({ ...turn });
    },
    onStatus(frame) {
      if (turn.streamId && frame.stream_id && frame.stream_id !== turn.streamId) return;
      const progress = parseSearchProgress(frame);
      turn.searchProgress = progress;
      turn.searching = Boolean(progress);
      update({ ...turn });
    },
    onSources(frame) {
      if (turn.streamId && frame.stream_id && frame.stream_id !== turn.streamId) return;
      const safe = sanitizeWebSearchSources(frame.sources);
      if (safe.length) turn.sources = safe;
      if (typeof frame.provider === "string" && frame.provider.trim())
        turn.searchProvider = frame.provider.trim().slice(0, 80);
      turn.searching = false;
      turn.searchProgress = undefined;
      update({ ...turn });
    },
    onToken(frame) {
      if (
        !turn.streamId ||
        frame.stream_id !== turn.streamId ||
        frame.turn_tokens !== turn.tokens + 1 ||
        frame.turn_tokens > maxTokens ||
        frame.cumulative_amount_stroops !== 0
      )
        throw new Error("The relay miscounted this free reply, so it was cut short.");
      turn.searching = false;
      turn.searchProgress = undefined;
      text.push(frame.token_text, frame.in_think, frame.elapsed_ms);
      turn.tokens++;
      turn.rate = (turn.tokens * 1000) / Math.max(1, frame.elapsed_ms);
      Object.assign(turn, text.snapshot());
      update({ ...turn });
    },
    onErrorEvent({ error, freeQuota }) {
      onQuota(freeQuota);
      outage = OUTAGES[error] ?? "";
    },
  }).catch((error: unknown) => {
    // How every browser reports a connection that drops, each in its own words.
    if (turn.streamId && error instanceof TypeError)
      throw new Error("The connection to the relay was lost.");
    if (!outage) throw error;
    throw new Error(`${modelLabel} ${outage}. Try again in a moment, or choose another model.`);
  });
  if (
    !receipt ||
    receipt.stream_id !== turn.streamId ||
    receipt.free_tier !== true ||
    receipt.turn_tokens !== turn.tokens ||
    receipt.turn_amount_stroops !== 0 ||
    receipt.final_charge ||
    receipt.bait_and_switch_tampered ||
    !Array.isArray(receipt.layer_hashes) ||
    !/^[a-f0-9]{64}$/i.test(receipt.trace_root) ||
    receipt.full_text !== text.fullText.trim() ||
    receipt.response_hash !== (await sha256Hex(receipt.full_text))
  )
    throw new Error("The relay sent no receipt that matches this free reply.");
  onQuota(receipt.free_quota);
  const receiptSources = sanitizeWebSearchSources(receipt.sources);
  const finalSources = receiptSources.length ? receiptSources : turn.sources;
  const finalProvider =
    typeof receipt.search_provider === "string" && receipt.search_provider.trim()
      ? receipt.search_provider.trim().slice(0, 80)
      : turn.searchProvider;
  const { thinking, thinkingMs, answer } = text.finalize(receipt);
  update({
    ...turn,
    searching: undefined,
    searchProgress: undefined,
    receipt,
    answer,
    thinking: thinking || undefined,
    thinkingMs,
    isThinking: false,
    rate: receipt.tok_per_sec,
    ...(finalSources?.length ? { sources: finalSources } : {}),
    ...(finalProvider ? { searchProvider: finalProvider } : {}),
  });
}
