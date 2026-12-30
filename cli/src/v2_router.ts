/**
 * Finds sellers for a request, ranks them, pays the one it picks, and goes on to the next one if a
 * seller fails before its first token.
 *
 * The directory is not trusted: prices, keys and addresses come from manifests that the sellers
 * signed, and the contracts come only from the buyer's own settings.
 */

import {
  BuyerChannels,
  type BuyerChannel,
  ChannelBusyError,
  InsufficientFundsError,
  ReceiptError,
  TOOL_CALL_WRAPPER_BYTES,
  deliveredBytes,
  errorText,
  hashHex,
  newRequestId,
  plausibleInputTokens,
  readAmount,
} from "./v2_channel.js";
import { E2eeError, checkEncryptable } from "./v2_e2ee.js";
import { type BudgetJournal, type StrictRequest, requestId } from "./v2_journal.js";
import { type ClientName, type Decision, decisionTrace, effectiveProfile, evaluate, evaluateForClient } from "./v2_market.js";
import { MarketError } from "./v2_market_store.js";
import {
  type CanonicalInferRequest,
  type DeltaEvent,
  type DoneEvent,
  type InferCall,
  ResponseHasher,
  SellerConnection,
  type SellerConnectionOptions,
  SellerResponseError,
  type SellerCandidate,
  type StreamEvent,
  type UsageEvent,
  type VerificationTier,
  manifestExpiresAt,
  readCandidate,
} from "./v2_protocol.js";
import { type SettlementChain, SettlementError } from "./v2_settlement.js";
import {
  type PricingNusd,
  type SignedTopUpAuth,
  type TokenRates,
  type Usage,
  ZERO_USAGE,
  canonicalJson,
  maxBillableInputTokens,
  nanodollarsToStroopsCeil,
  readArray,
  readInteger,
  readRecord,
  readString,
  turnCeilingNanodollars,
} from "./v2_wire.js";

// ---------------------------------------------------------------------------
// Discovery
// ---------------------------------------------------------------------------

export interface OfferingFilter {
  /** A `service_id` or one of its aliases. */
  model?: string;
  tier?: VerificationTier;
  sort?: "price" | "latency" | "quality";
  limit?: number;
}

/** Where sellers come from. The first version asks a directory; a DHT can later replace it. */
export interface DiscoveryAdapter {
  query(filter: OfferingFilter): Promise<SellerCandidate[]>;
  catalog?(filter: OfferingFilter): Promise<Catalog>;
  /** The base URL of a seller's three operations. */
  endpointOf(candidate: SellerCandidate): string;
}

export interface Catalog {
  candidates: SellerCandidate[];
  coverage: {
    status: "complete" | "legacy";
    fetched_at_unix: number;
    generated_at_unix: number | null;
    total: number | null;
    received: number;
    rejected: number;
  };
}

class SnapshotExpired extends Error {}

export class DirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectoryError";
  }
}

const DIRECTORY_TIMEOUT_MS = 15_000;
const MAX_DIRECTORY_REPLY_BYTES = 32 * 1024 * 1024;
const MAX_CATALOG_ROWS = 10_000;

/** `starcast-directory` over HTTP. */
export class DirectoryDiscoveryAdapter implements DiscoveryAdapter {
  readonly #baseUrl: string;

  constructor(
    directoryUrl: string,
    /** Accepts sellers on local hosts. For development only. */
    private readonly options: { allowLocalEndpoints?: boolean } = {},
  ) {
    this.#baseUrl = directoryUrl.replace(/\/+$/, "");
  }

  /** Leaves out each entry whose signed manifest does not back up what the directory says. */
  async query(filter: OfferingFilter): Promise<SellerCandidate[]> {
    return (await this.catalog(filter)).candidates;
  }

  async catalog(filter: OfferingFilter): Promise<Catalog> {
    try {
      return await this.#scan(filter);
    } catch (err) {
      if (!(err instanceof SnapshotExpired)) throw err;
      return this.#scan(filter).catch(() => {
        throw new DirectoryError("The directory snapshot changed. Refresh before choosing a seller.");
      });
    }
  }

  async #scan(filter: OfferingFilter): Promise<Catalog> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(filter)) {
      if (value !== undefined) params.set(name, String(value));
    }
    const signal = AbortSignal.timeout(DIRECTORY_TIMEOUT_MS);
    const entries = new Map<string, SellerCandidate>();
    const cursors = new Set<string>();
    let id: string | undefined, expires: number | undefined, network: string | undefined;
    let generated: number | null = null;
    let total: number | null = null;
    let received = 0, rejected = 0, size = 0;
    do {
      const response = await fetch(`${this.#baseUrl}/v1/offerings?${params}`, {
        headers: { accept: "application/json", "user-agent": "starcast-cli" },
        redirect: "error", signal,
      }).catch(() => { throw new DirectoryError("The seller directory did not answer."); });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 409) throw new SnapshotExpired();
        throw new DirectoryError(`The seller directory did not answer: HTTP ${response.status}.`);
      }
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > MAX_DIRECTORY_REPLY_BYTES) throw new DirectoryError("The seller catalog is too large.");
        chunks.push(chunk);
      }
      const reply = readRecord(parseCatalogPage(Buffer.concat(chunks)), "offerings reply");
      const list = readArray(reply.offerings, "offerings", MAX_CATALOG_ROWS);
      const nowUnix = Math.floor(Date.now() / 1000);
      const created = reply.generated_at_unix === undefined ? null : readInteger(reply.generated_at_unix, "generated_at_unix");
      if (reply.snapshot_id !== undefined || id !== undefined || reply.next_cursor !== undefined || reply.complete !== undefined) {
        const snapshot = readString(reply.snapshot_id, "snapshot_id", 256);
        const count = readInteger(reply.total, "total", 0, MAX_CATALOG_ROWS);
        const until = readInteger(reply.expires_at_unix, "expires_at_unix");
        const chain = readString(reply.settlement_chain, "settlement_chain", 128);
        if (id !== undefined && (id !== snapshot || total !== count || generated !== created ||
            expires !== until || network !== chain)) throw new SnapshotExpired();
        if (reply.offset !== received || received + list.length > count || created === null ||
            created > nowUnix + 60 || until <= nowUnix || until <= created) {
          throw new SnapshotExpired();
        }
        network = chain;
        expires = until;
        id = snapshot;
        total = count;
        if (reply.next_cursor === null) {
          if (reply.complete !== true || received + list.length !== total) throw new SnapshotExpired();
        } else {
          const cursor = readString(reply.next_cursor, "next_cursor", 2_048);
          if (reply.complete !== false || !list.length || cursors.has(cursor) || cursors.size >= 1_000) {
            throw new DirectoryError("The directory did not provide complete catalog coverage.");
          }
          cursors.add(cursor);
          params.set("cursor", cursor);
        }
      }
      generated = created;
      for (const entry of list) {
        const candidate = readCandidate(entry, { nowUnix, allowLocalEndpoints: this.options.allowLocalEndpoints });
        if (!candidate || (network && !candidate.manifest.settlement_chains.some((item) => item === network))) {
          rejected++;
          continue;
        }
        const key = offeringKey(candidate);
        const previous = entries.get(key);
        if (!previous || previous.manifest.issued_at_unix < candidate.manifest.issued_at_unix) entries.set(key, candidate);
        else if (previous.manifest.issued_at_unix === candidate.manifest.issued_at_unix &&
                 previous.manifest.sig !== candidate.manifest.sig) throw new SnapshotExpired();
      }
      received += list.length;
      if (reply.next_cursor == null) break;
    } while (true);
    const now = Math.floor(Date.now() / 1000);
    const candidates = [...entries.values()].filter((row) => manifestExpiresAt(row.manifest) > now);
    return { candidates, coverage: {
      status: id === undefined ? "legacy" : "complete", fetched_at_unix: now,
      generated_at_unix: generated, total, received, rejected,
    } };
  }

  endpointOf(candidate: SellerCandidate): string {
    const direct = candidate.manifest.endpoint_url;
    return direct ? `${direct}/v1` : `${this.#baseUrl}/v1/route/${candidate.seller_id}`;
  }
}

function parseCatalogPage(body: Buffer): unknown {
    try {
      return JSON.parse(body.toString("utf8"));
    } catch {
      throw new DirectoryError("The seller directory did not return JSON.");
    }
}

/** The most that a directory lists at once. */
const MAX_LISTED_OFFERINGS = 1_000;

/** The encryption key in the newest manifest that a seller signed, if the directory lists one. */
export async function findEncryptionKey(
  discovery: DiscoveryAdapter,
  sellerId: string,
): Promise<string | undefined> {
  const found = await discovery.query({ limit: MAX_LISTED_OFFERINGS });
  const newest = found
    .filter((candidate) => candidate.seller_id === sellerId)
    .sort((a, b) => b.manifest.issued_at_unix - a.manifest.issued_at_unix)
    .at(0);
  return newest?.manifest.encryption_x25519_pk;
}

// ---------------------------------------------------------------------------
// Ranking
// ---------------------------------------------------------------------------

export const ROUTE_MODES = ["cheapest", "fastest", "balanced", "tee_only"] as const;
export type RouteMode = (typeof ROUTE_MODES)[number];

export interface RankOptions {
  mode: RouteMode;
  /** What the request will probably use, to compare prices by. */
  expected: Usage;
  /** The most input a seller could bill, which decides on long-context rates. Default: `expected`. */
  maxInputTokens?: number;
  /** Most nanodollars per token, whether a seller calls it plain input, a cache write or a cache read. */
  maxPriceInputNusd?: number;
  maxPriceOutputNusd?: number;
  needsTools?: boolean;
  /** Whether a channel to the seller is open, which saves the time and cost of opening one. */
  hasChannel?: (sellerId: string) => boolean;
  /** 1, or less for a seller whose bills looked wrong. */
  trustIn?: (sellerId: string) => number;
}

/** Time to answer that is assumed for a seller nobody has measured. */
const UNKNOWN_TTFT_MS = 5_000;
const UNKNOWN_TOKENS_PER_SEC = 10;
const UNKNOWN_QUALITY = 0.5;

function expectedMs(candidate: SellerCandidate, expected: Usage): number {
  const tokensPerSec = Math.max(candidate.tokens_per_sec ?? UNKNOWN_TOKENS_PER_SEC, 0.1);
  return (candidate.ttft_ms ?? UNKNOWN_TTFT_MS) + (expected.output_tokens / tokensPerSec) * 1_000;
}

const dearestInput = (rates: TokenRates): number =>
  Math.max(rates.input, rates.cache_write, rates.cache_read);

/** All rates that a seller could bill at. It counts the tokens, so it also picks the side of the threshold. */
function possibleRates(pricing: PricingNusd, maxInputTokens: number): TokenRates[] {
  const { long_context: long, long_context_threshold: threshold } = pricing;
  return long && threshold > 0 && maxInputTokens > threshold ? [pricing, long] : [pricing];
}

/**
 * Nanodollars if all input is billed at its dearest rate. Nobody but the seller knows which applies,
 * so long-context rates count too if a bill could reach them without looking unlikely.
 */
function worstCost(expected: Usage, pricing: PricingNusd): number {
  const plausibleTokens = plausibleInputTokens(expected.input_tokens * BYTES_PER_TOKEN);
  const costs = possibleRates(pricing, plausibleTokens).map(
    (rates) => expected.input_tokens * dearestInput(rates) + expected.output_tokens * rates.output,
  );
  return Math.max(...costs);
}

function ratio(best: number, value: number): number {
  return value <= 0 ? 1 : best / value;
}

/** The sellers that can take the request, best first. */
export function rankCandidates(
  candidates: readonly SellerCandidate[],
  options: RankOptions,
): SellerCandidate[] {
  const { mode, expected, maxPriceInputNusd, maxPriceOutputNusd } = options;
  const maxInputTokens = options.maxInputTokens ?? expected.input_tokens;
  const eligible = candidates.flatMap((candidate) => {
    const { offering } = candidate;
    const { pricing_nusd: pricing } = offering;
    const rates = possibleRates(pricing, maxInputTokens);
    if (mode === "tee_only" && offering.verification_tier !== "tee_e2ee") return [];
    if (options.needsTools && offering.supports_tools === false) return [];
    if (expected.input_tokens > offering.context_length) return [];
    if (maxPriceInputNusd !== undefined && rates.some((r) => dearestInput(r) > maxPriceInputNusd)) return [];
    if (maxPriceOutputNusd !== undefined && rates.some((r) => r.output > maxPriceOutputNusd)) return [];
    return [
      {
        candidate,
        cost: worstCost(expected, pricing),
        ms: expectedMs(candidate, expected),
        quality: candidate.quality_score ?? UNKNOWN_QUALITY,
        open: options.hasChannel?.(candidate.seller_id) ? 1 : 0,
        trust: options.trustIn?.(candidate.seller_id) ?? 1,
      },
    ];
  });
  const bestCost = Math.min(...eligible.map((e) => e.cost));
  const bestMs = Math.min(...eligible.map((e) => e.ms));
  const score = (e: (typeof eligible)[number]): number => {
    switch (mode) {
      case "fastest":
        // Probes vary from one to the next. An open channel is worth a tenth, so that a
        // conversation does not hop between sellers and lose its prompt cache.
        return ratio(bestMs, e.ms) + 0.1 * e.open;
      case "balanced":
        return 0.4 * ratio(bestCost, e.cost) + 0.3 * ratio(bestMs, e.ms) + 0.3 * e.quality + 0.1 * e.open;
      case "cheapest":
      case "tee_only":
        return ratio(bestCost, e.cost);
    }
  };
  return eligible
    .map((e) => ({ ...e, score: score(e) * e.trust }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.open - a.open ||
        b.quality - a.quality ||
        a.ms - b.ms ||
        a.candidate.seller_id.localeCompare(b.candidate.seller_id),
    )
    .map((e) => e.candidate);
}

// ---------------------------------------------------------------------------
// Circuit breaker
// ---------------------------------------------------------------------------

const FAILURES_TO_OPEN = 2;
const FIRST_PAUSE_MS = 30_000;
const LONGEST_PAUSE_MS = 10 * 60_000;
/** How long an unlikely bill counts against a seller, how much, and how many of them do. */
const SUSPICION_MS = 60 * 60_000;
const TRUST_AFTER_SUSPICION = 0.8;
const MAX_SUSPICIONS = 5;

/** Remembers which sellers failed, from real requests only. */
export class CircuitBreaker {
  readonly #sellers = new Map<string, { failures: number; blockedUntilMs: number }>();
  readonly #banned = new Set<string>();
  /** When each unlikely bill came in. */
  readonly #suspicions = new Map<string, number[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** `closed` sellers are used. `open` ones wait, and are a last resort. `banned` ones never are. */
  stateOf(sellerId: string): "closed" | "open" | "banned" {
    if (this.#banned.has(sellerId)) return "banned";
    const seller = this.#sellers.get(sellerId);
    return seller && seller.blockedUntilMs > this.now() ? "open" : "closed";
  }

  recordSuccess(sellerId: string): void {
    this.#sellers.delete(sellerId);
  }

  /** Two failures in a row pause a seller; each further one doubles the pause. */
  recordFailure(sellerId: string): void {
    const failures = (this.#sellers.get(sellerId)?.failures ?? 0) + 1;
    const doublings = Math.min(failures - FAILURES_TO_OPEN, 10);
    const pauseMs = doublings < 0 ? 0 : Math.min(FIRST_PAUSE_MS * 2 ** doublings, LONGEST_PAUSE_MS);
    this.#sellers.set(sellerId, { failures, blockedUntilMs: this.now() + pauseMs });
  }

  /** For a bill that is possible but unlikely. Success does not wipe it out: the reply itself was fine. */
  recordSuspicion(sellerId: string): void {
    const recent = this.#recentSuspicions(sellerId);
    this.#suspicions.set(sellerId, [...recent, this.now()].slice(-MAX_SUSPICIONS));
  }

  /** What a seller's rank is multiplied by: 1, and a fifth less for each unlikely bill of the last hour. */
  trustIn(sellerId: string): number {
    return TRUST_AFTER_SUSPICION ** this.#recentSuspicions(sellerId).length;
  }

  #recentSuspicions(sellerId: string): number[] {
    const since = this.now() - SUSPICION_MS;
    return (this.#suspicions.get(sellerId) ?? []).filter((at) => at > since);
  }

  /** For a seller that sent a wrong bill or a changed reply. */
  ban(sellerId: string): void {
    this.#banned.add(sellerId);
  }
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

/** A client's request in canonical form, before a seller is picked. */
export interface RouteRequest {
  model: string;
  prompt: Omit<CanonicalInferRequest, "request_id" | "service_id" | "max_output_tokens">;
  /** Left out, the client set no limit. */
  maxOutputTokens?: number;
  mode?: RouteMode;
  maxPriceInputNusd?: number;
  maxPriceOutputNusd?: number;
  /** Supplied by the local proxy after authentication, never parsed from a client body. */
  strict?: StrictRequest;
}

export interface SellerFailure {
  sellerId: string;
  code: string;
  message: string;
}

/** No seller could take the request. */
export class RouteError extends Error {
  constructor(
    /** What to tell the client, as an HTTP status. */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly failures: SellerFailure[] = [],
  ) {
    super(message);
    this.name = "RouteError";
  }
}

/** A reply that broke off, or that failed after it was accepted. */
export class ReplyError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ReplyError";
  }
}

/**
 * The seller has a new encryption key that the directory does not list yet. A seller that restarts
 * takes requests a moment before its new manifest is out, so this is no failure.
 */
class KeyNotListedError extends Error {
  constructor() {
    super("The seller has a new encryption key, which the directory does not list yet");
    this.name = "KeyNotListedError";
  }
}

export type ReplyEvent = DeltaEvent | UsageEvent | DoneEvent;

export interface RoutedReply {
  sellerId: string;
  serviceId: string;
  /** Whether the request and this reply were encrypted between buyer and seller. */
  encrypted: boolean;
  requestId?: string;
  /** Usage known when the first token came, for formats that report input first. */
  usage: Usage;
  /**
   * `done` comes last, and only after the seller's signed receipt matched everything before it. It
   * throws if the reply breaks off or was changed.
   */
  events: AsyncGenerator<ReplyEvent>;
  /** Ends the reply and gives the channel free. Needed even if `events` was never read. */
  cancel(): Promise<void>;
}

export interface V2RouterOptions {
  discovery: DiscoveryAdapter;
  channels: BuyerChannels;
  chain: SettlementChain;
  mode?: RouteMode;
  /** Used for a model that no seller offers. */
  defaultModel?: string;
  journal?: BudgetJournal;
  maxPriceInputNusd?: number;
  maxPriceOutputNusd?: number;
  /**
   * Checks a `tee_e2ee` seller's attestation. Without it, `tee_only` refuses every request: a
   * seller's own word is no reason to send it a private prompt.
   */
  verifyAttestation?: (candidate: SellerCandidate) => Promise<boolean>;
  /**
   * Uses only sellers that take encrypted requests. Without it, requests are encrypted for each
   * seller that can, and go to the others as plaintext, unless an encrypting one was tried before.
   */
  requireE2ee?: boolean;
  breaker?: CircuitBreaker;
  connection?: SellerConnectionOptions;
  /** How long a seller may take from accepting a request to its first token. */
  firstTokenTimeoutMs?: number;
  /** How long a request waits behind others with the same seller while another seller could take it. */
  queueTimeoutMs?: number;
  log?: (line: string) => void;
}

const MAX_SELLERS_PER_REQUEST = 5;
/** Steps to agree on payment with one seller, such as paying an old bill or topping up. */
const MAX_PAYMENT_STEPS = 6;
/** Reserves signed for one request to one seller: the first, and another if the seller cannot use it. */
const MAX_RESERVES_PER_REQUEST = 2;
const FIRST_TOKEN_TIMEOUT_MS = 120_000;
const QUEUE_TIMEOUT_MS = 30_000;
/** The same if there is no other seller to go to. */
const LAST_SELLER_QUEUE_TIMEOUT_MS = 10 * 60_000;
/** Most of a reply that is read: this many bytes for each token asked for, or `MIN_REPLY_BYTES`. */
const MAX_REPLY_BYTES_PER_TOKEN = 64;
const MIN_REPLY_BYTES = 256 * 1024;
/** Counted for each event on top of its text, so that empty ones do not come free. */
const EVENT_BYTES = 16;
/** What a request holds besides its prompt: IDs, the model and the output limit. */
const REQUEST_FRAME_BYTES = 512;
const OFFERINGS_CACHE_MS = 10_000;
/** Sent when the client set no limit. The whole amount must fit into the reserve. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
/** Common for text and code. Only used to compare sellers, never to pay. */
const BYTES_PER_TOKEN = 4;
const EXPECTED_OUTPUT_TOKENS = 1_024;

/** How long a prompt that was tried encrypted is kept from going out in the clear, and how many are. */
const SEALED_PROMPT_MS = 10 * 60_000;
const MAX_SEALED_PROMPTS = 10_000;

/** What has happened to one client request so far. */
interface Progress {
  /** A seller, or the directory on the way to it, was sent the request at least once. */
  sent: boolean;
  failures: SellerFailure[];
  strict?: {
    request: StrictRequest;
    journal: BudgetJournal;
    trace: ReturnType<typeof decisionTrace>;
    id?: string;
  };
}

const canEncrypt = ({ manifest }: SellerCandidate): boolean => manifest.encryption_x25519_pk !== undefined;

export class V2Router {
  readonly channels: BuyerChannels;
  readonly breaker: CircuitBreaker;
  readonly #options: V2RouterOptions;
  readonly #log: (line: string) => void;
  readonly #cache = new Map<string, { readAtMs: number; candidates: SellerCandidate[] }>();
  /** Hashes of the prompts that were tried encrypted, and when. The oldest come first. */
  readonly #sealedPrompts = new Map<string, number>();

  constructor(options: V2RouterOptions) {
    this.#options = options;
    this.channels = options.channels;
    this.breaker = options.breaker ?? new CircuitBreaker();
    this.#log = options.log ?? (() => {});
  }

  connect(baseUrl: string): SellerConnection {
    return new SellerConnection(baseUrl, this.#options.connection);
  }

  /** Every offering that this buyer could pay for. */
  async offerings(client?: ClientName): Promise<SellerCandidate[]> {
    if (this.#options.journal) {
      const profile = this.#policy();
      const candidates = await this.#options.discovery.query({ model: profile.service_id });
      return candidates.filter((c) => !evaluateForClient(c, profile, client).excluded.length && this.breaker.stateOf(c.seller_id) !== "banned");
    }
    return this.#encryptable(await this.#lookUp(undefined));
  }

  get journal(): BudgetJournal | undefined {
    return this.#options.journal;
  }

  #policy(request?: RouteRequest) {
    return effectiveProfile(this.journal!.profile!, {
      mode: this.#options.mode === "tee_only" ? "tee_only" : request?.mode,
      maxInputRate: lowest(request?.maxPriceInputNusd, this.#options.maxPriceInputNusd),
      maxOutputRate: lowest(request?.maxPriceOutputNusd, this.#options.maxPriceOutputNusd),
    });
  }

  /** Every strict decision uses a fresh directory traversal. Its cache cannot authorize spending. */
  async #strictRows(request: RouteRequest, canonical: CanonicalInferRequest): Promise<Decision[]> {
    const profile = this.journal!.profile!;
    const strict = request.strict!;
    const candidates = await this.#options.discovery.query({ model: profile.service_id }).catch(() => {
      throw new RouteError(503, "directory_unavailable", "Refresh the seller directory. Nothing was sent.");
    });
    const policy = this.#policy(request);
    return candidates.map((c) => {
      const row = evaluate(c, policy, canonical);
      if (strict.pinnedSeller && c.seller_id !== strict.pinnedSeller) row.excluded.push("seller_pin");
      if (this.breaker.stateOf(c.seller_id) === "banned") row.excluded.push("wrong_receipt");
      return row;
    });
  }

  async #strictInfer(request: RouteRequest, signal?: AbortSignal): Promise<RoutedReply> {
    const journal = this.journal!;
    const profile = journal.profile;
    const strict = request.strict;
    if (!profile || !strict) throw new MarketError("tool_required", "A scoped tool key is required.", 401);
    const { tool } = strict.principal;
    if (request.model !== profile.service_id || this.#options.chain !== profile.network) {
      throw new MarketError("model_mismatch", "Use the exact profile model and network.");
    }
    const history = request.prompt.messages.some((m) => m.role === "assistant" || m.role === "tool")
      || request.prompt.messages.filter((m) => m.role === "user").length > 1;
    if (profile.sellers.length > 1 && history && !strict.pinnedSeller) {
      throw new MarketError("history_needs_pin", "Use X-Starcast-Seller to pin the original seller before sending history.");
    }
    signal?.throwIfAborted();
    const canonical: CanonicalInferRequest = {
      request_id: requestId(strict), service_id: profile.service_id, ...request.prompt,
      max_output_tokens: request.maxOutputTokens ?? profile.max_output_tokens,
    };
    const tried = new Set<string>();
    for (;;) {
      const rows = await this.#strictRows(request, canonical);
      const eligible = rows.filter((r) => !r.excluded.length && !tried.has(r.candidate.seller_id));
      const trace = decisionTrace(rows);
      const mode = request.mode ?? this.#options.mode ?? "cheapest";
      if (!eligible.length || tried.size >= MAX_SELLERS_PER_REQUEST) {
        const policy = this.#policy();
        if (!tried.size && !rows.some((r) => !evaluateForClient(r.candidate, policy, tool.client).excluded.length &&
            this.breaker.stateOf(r.candidate.seller_id) !== "banned")) {
          journal.db.transaction(() => journal.db.alert(tool.project, tool.id, "no_coverage", true, Date.now()));
        }
        const reasons = Object.keys(trace.exclusions).join(", ") || "seller_unavailable";
        throw new MarketError("no_eligible_seller", "Review your selection. No approved seller fits (" + reasons + ").", 422);
      }
      const candidates = eligible.map((r) => r.candidate);
      if (mode === "cheapest") {
        candidates.sort((a, b) => {
          const left = eligible.find((r) => r.candidate === a)!;
          const right = eligible.find((r) => r.candidate === b)!;
          return left.expected < right.expected ? -1 : left.expected > right.expected ? 1 :
            Number(this.channels.has(b.seller_id)) - Number(this.channels.has(a.seller_id)) ||
            a.seller_id.localeCompare(b.seller_id);
        });
      }
      const next = mode === "cheapest" ? candidates[0] : rankCandidates(candidates, {
        mode, expected: { ...ZERO_USAGE, input_tokens: profile.workload.total_input,
          output_tokens: profile.workload.output }, hasChannel: (id) => this.channels.has(id),
      })[0];
      if (!next) throw new MarketError("no_eligible_seller", "The workload no longer fits an approved seller.", 422);
      tried.add(next.seller_id);
      const progress: Progress = { sent: false, failures: [], strict: { journal, request: strict, trace } };
      try {
        return await this.#tryDelivery(next, request, progress, { signal, isLast: eligible.length === 1 });
      } catch (err) {
        const id = progress.strict!.id;
        if (id) journal.stop(id, signal?.aborted ? "cancelled" : "interrupted");
        if (signal?.aborted || err instanceof MarketError || err instanceof RouteError) throw err;
        if (err instanceof ReceiptError) this.breaker.ban(next.seller_id);
        if (err instanceof InsufficientFundsError || err instanceof SettlementError) {
          throw new MarketError("funding_unavailable", "Check this buyer's available deposit and module approval.", 402);
        }
        if (!progress.sent && eligible.length > 1 &&
            (err instanceof ChannelBusyError || (err instanceof SellerResponseError && err.code === "overloaded"))) continue;
        if (progress.sent) {
          journal.db.audit(tool.project, tool.id, "dispatch_uncertain", id);
          throw new MarketError("dispatch_uncertain", "Delivery stopped after dispatch. Check Activity before retrying.", 422);
        }
        throw new MarketError("route_unavailable", "This route is unavailable. Refresh the profile and check Activity.", 422);
      }
    }
  }

  /** All of them, unless requests may only go out encrypted. */
  #encryptable(candidates: SellerCandidate[]): SellerCandidate[] {
    return this.#options.requireE2ee ? candidates.filter(canEncrypt) : candidates;
  }

  async #lookUp(model: string | undefined, fresh = false): Promise<SellerCandidate[]> {
    const key = model?.toLowerCase() ?? "";
    const nowUnix = Date.now() / 1000;
    const cached = this.#cache.get(key);
    const alive = cached?.candidates.filter((c) => manifestExpiresAt(c.manifest) > nowUnix) ?? [];
    if (!fresh && cached && Date.now() - cached.readAtMs < OFFERINGS_CACHE_MS && alive.length > 0) {
      return alive;
    }
    try {
      const found = await this.#options.discovery.query(model === undefined ? {} : { model });
      const candidates = found.filter(
        ({ manifest, offering }) =>
          manifest.settlement_chains.includes(this.#options.chain) &&
          (model === undefined ||
            [offering.service_id, ...offering.aliases].some((id) => id.toLowerCase() === key)),
      );
      if (this.#cache.size > 256) this.#cache.clear();
      this.#cache.set(key, { readAtMs: Date.now(), candidates });
      return candidates;
    } catch (err) {
      // The sellers' own signatures say how long their offers hold, whatever the directory does.
      if (alive.length > 0) return alive;
      throw new RouteError(503, "directory_unavailable", errorText(err));
    }
  }

  async #ranked(
    request: RouteRequest,
    expected: Usage,
    fresh: boolean,
    progress: Progress,
  ): Promise<SellerCandidate[]> {
    const mode = request.mode ?? this.#options.mode ?? "balanced";
    let found = await this.#lookUp(request.model, fresh);
    if (found.length === 0 && this.#options.defaultModel) {
      found = await this.#lookUp(this.#options.defaultModel, fresh);
    }
    if (found.length === 0) {
      throw new RouteError(404, "model_not_found", `No seller offers the model "${request.model}" right now.`);
    }
    const encryptable = this.#encryptable(found);
    if (encryptable.length === 0) {
      throw new RouteError(
        503,
        "e2ee_unavailable",
        `None of the ${found.length} seller offering(s) for "${request.model}" supports end-to-end encryption, which --require-e2ee asks for. ${
          progress.sent ? "Nothing was sent unencrypted." : "Nothing was sent."
        }`,
        progress.failures,
      );
    }
    found = encryptable;
    const maxPriceInputNusd = lowest(request.maxPriceInputNusd, this.#options.maxPriceInputNusd);
    const maxPriceOutputNusd = lowest(request.maxPriceOutputNusd, this.#options.maxPriceOutputNusd);
    let ranked = rankCandidates(found, {
      mode,
      expected,
      maxInputTokens: maxBillableInputTokens(
        Buffer.byteLength(JSON.stringify(request.prompt)) + REQUEST_FRAME_BYTES,
      ),
      trustIn: (sellerId) => this.breaker.trustIn(sellerId),
      needsTools: (request.prompt.tools?.length ?? 0) > 0,
      hasChannel: (sellerId) => this.channels.has(sellerId),
      ...(maxPriceInputNusd === undefined ? {} : { maxPriceInputNusd }),
      ...(maxPriceOutputNusd === undefined ? {} : { maxPriceOutputNusd }),
    });
    if (mode === "tee_only") ranked = await this.#attested(ranked);
    if (ranked.length === 0) {
      throw new RouteError(
        503,
        "no_eligible_seller",
        `${found.length} seller offering(s) for "${request.model}" do not fit this request's mode (${mode}), price limits, length or tools.`,
      );
    }
    const usable = ranked.filter((c) => this.breaker.stateOf(c.seller_id) !== "banned");
    const waiting = (c: SellerCandidate) => (this.breaker.stateOf(c.seller_id) === "open" ? 1 : 0);
    return usable.sort((a, b) => waiting(a) - waiting(b));
  }

  async #attested(candidates: SellerCandidate[]): Promise<SellerCandidate[]> {
    const verify = this.#options.verifyAttestation;
    if (!verify) {
      throw new RouteError(
        503,
        "attestation_unavailable",
        "Mode tee_only needs a check of the seller's hardware attestation, which this version does not have. Nothing was sent.",
      );
    }
    const checked = await Promise.all(
      candidates.map((candidate) => verify(candidate).catch(() => false)),
    );
    return candidates.filter((_, i) => checked[i]);
  }

  #sealPrompt(promptHash: string): void {
    this.#sealedPrompts.delete(promptHash);
    this.#sealedPrompts.set(promptHash, Date.now());
    if (this.#sealedPrompts.size > MAX_SEALED_PROMPTS) {
      const [oldest] = this.#sealedPrompts.keys();
      this.#sealedPrompts.delete(oldest);
    }
  }

  /**
   * Resolves with the first token of the first seller that delivers one. Until then a failure moves
   * on to the next seller; after it, the client has part of a reply, so a failure is reported.
   */
  async infer(request: RouteRequest, signal?: AbortSignal): Promise<RoutedReply> {
    if (this.journal || request.strict) {
      if (!this.journal) throw new MarketError("no_authority", "The budget authority is unavailable.", 503);
      return this.#strictInfer(request, signal);
    }
    const expected: Usage = {
      ...ZERO_USAGE,
      input_tokens: Math.ceil(promptBytes(request.prompt) / BYTES_PER_TOKEN),
      output_tokens: Math.min(request.maxOutputTokens ?? Infinity, EXPECTED_OUTPUT_TOKENS),
    };
    const progress: Progress = { sent: false, failures: [] };
    const { failures } = progress;
    const tried = new Set<string>();
    /**
     * An encrypting seller was tried, so the prompt may go to no other kind any more. The directory
     * carries the traffic and can make any seller fail, so it could ask for the prompt in the clear.
     * That also holds when the client sends it again, which most do by themselves after an error: by
     * then the encrypting seller may be paused, and rank behind the others.
     */
    const promptHash = hashHex(JSON.stringify(request.prompt));
    let sealed = Date.now() - (this.#sealedPrompts.get(promptHash) ?? -Infinity) < SEALED_PROMPT_MS;
    let unasked = 0;
    let fresh = false;
    let repriced = false;
    let lastError: unknown = null;
    /** The first seller that called the request itself wrong. */
    let refusal: { sellerId: string; error: RouteError } | null = null;
    while (tried.size < MAX_SELLERS_PER_REQUEST) {
      const ranked = await this.#ranked(request, expected, fresh, progress);
      fresh = false;
      const untried = ranked.filter((c) => !tried.has(offeringKey(c)) && c.seller_id !== refusal?.sellerId);
      const next = untried.find((c) => !sealed || canEncrypt(c));
      if (!next) {
        unasked = untried.length;
        break;
      }
      tried.add(offeringKey(next));
      if (canEncrypt(next)) {
        sealed = true;
        this.#sealPrompt(promptHash);
      }
      const left = untried.filter((c) => !sealed || canEncrypt(c));
      try {
        const reply = await this.#tryDelivery(next, request, progress, {
          signal,
          isLast: left.every((c) => c.seller_id === next.seller_id),
        });
        // Another seller took the same request, so nothing was wrong with it.
        if (refusal) this.breaker.recordFailure(refusal.sellerId);
        return reply;
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof SettlementError) {
          // Our own ledger access or deposit, not the seller.
          const canPay = err.code !== "buyer_not_found" && err.code !== "module_not_approved";
          throw new RouteError(canPay ? 503 : 402, err.code, err.message);
        }
        if (err instanceof E2eeError && err.code === "e2ee_too_large") {
          // No seller's fault, and no reason to send it to one that takes plaintext.
          throw new RouteError(413, "payload_too_large", err.message);
        }
        if (err instanceof SellerResponseError && [400, 413].includes(err.status)) {
          const error = new RouteError(err.status, err.code, err.message);
          // One seller may be broken. If a second one agrees, the others need not read the prompt too.
          if (refusal) throw error;
          refusal = { sellerId: next.seller_id, error };
          this.#log(`Seller ${next.seller_id.slice(0, 12)} refused the request (${err.code}): ${err.message}`);
          continue;
        }
        lastError = err;
        const code = this.#noteFailure(next.seller_id, err);
        if (code === "price_changed" && !repriced) {
          // Look at the new price first. It may still be the best one.
          repriced = true;
          fresh = true;
          tried.delete(offeringKey(next));
        }
        failures.push({ sellerId: next.seller_id, code, message: errorText(err) });
        this.#log(`Seller ${next.seller_id.slice(0, 12)} failed before its first token (${code}): ${errorText(err)}`);
      }
    }
    if (refusal) throw refusal.error;
    if (failures.length > 0 && failures.every((f) => f.code === "insufficient_funds")) {
      throw new RouteError(402, "insufficient_funds", errorText(lastError), failures);
    }
    const outcome =
      failures.length === 0
        ? `No trusted seller is left for "${request.model}".`
        : `${failures.length} seller(s) failed. The last one: ${errorText(lastError)}`;
    const spared =
      unasked === 0
        ? ""
        : ` ${unasked} seller offering(s) that only take plaintext were not asked, because this prompt was tried encrypted.`;
    throw new RouteError(503, "all_sellers_failed", outcome + spared, failures);
  }

  /** Counts a failure against the seller if it was the seller's, and names it. */
  #noteFailure(sellerId: string, err: unknown): string {
    if (err instanceof InsufficientFundsError) return "insufficient_funds";
    // Our own requests keep the seller busy.
    if (err instanceof ChannelBusyError) return "channel_busy";
    if (err instanceof KeyNotListedError) return "encryption_key_rotated";
    if (err instanceof ReceiptError) {
      this.breaker.ban(sellerId);
      return "wrong_receipt";
    }
    const code =
      err instanceof SellerResponseError || err instanceof ReplyError || err instanceof E2eeError
        ? err.code
        : "connection_failed";
    if (code !== "price_changed") this.breaker.recordFailure(sellerId);
    return code;
  }

  async #tryDelivery(
    candidate: SellerCandidate,
    request: RouteRequest,
    progress: Progress,
    options: { signal: AbortSignal | undefined; isLast: boolean },
  ): Promise<RoutedReply> {
    const { signal, isLast } = options;
    const late = new AbortController();
    const { events, encrypted } = await this.#open(
      candidate,
      request,
      progress,
      signal ? AbortSignal.any([signal, late.signal]) : late.signal,
      isLast ? LAST_SELLER_QUEUE_TIMEOUT_MS : (this.#options.queueTimeoutMs ?? QUEUE_TIMEOUT_MS),
    );
    const deadline = setTimeout(
      () => late.abort(new ReplyError("first_token_timeout", "The seller sent no token in time")),
      this.#options.firstTokenTimeoutMs ?? FIRST_TOKEN_TIMEOUT_MS,
    );
    const early: ReplyEvent[] = [];
    let usage: Usage = ZERO_USAGE;
    try {
      for (;;) {
        const next = await events.next();
        if (next.done) throw new ReplyError("cut_off", "The seller ended the reply without a word");
        early.push(next.value);
        if (next.value.type === "usage") usage = next.value;
        if (next.value.type === "done" || (next.value.type === "delta" && !isEmpty(next.value))) break;
      }
    } catch (err) {
      throw late.signal.aborted ? late.signal.reason : err;
    } finally {
      clearTimeout(deadline);
    }
    const strict = progress.strict;
    return {
      sellerId: candidate.seller_id,
      serviceId: candidate.offering.service_id,
      ...(strict ? { requestId: strict.id } : {}),
      encrypted,
      usage,
      events: this.#rest(candidate.seller_id, early, events, signal, strict),
      cancel: async () => {
        // Closing a stream that was aborted throws the reason of the abort once more.
        await events.return(undefined).catch(() => {});
        if (strict?.id) strict.journal.stop(strict.id, "cancelled");
      },
    };
  }

  async *#rest(
    sellerId: string,
    early: ReplyEvent[],
    events: AsyncGenerator<ReplyEvent>,
    signal: AbortSignal | undefined,
    strict?: Progress["strict"],
  ): AsyncGenerator<ReplyEvent> {
    try {
      yield* early;
      yield* events;
      if (strict?.id) strict.journal.delivered(strict.id);
      this.breaker.recordSuccess(sellerId);
    } catch (err) {
      if (!signal?.aborted) {
        const code = this.#noteFailure(sellerId, err);
        if (!strict) this.#log(`Seller ${sellerId.slice(0, 12)} failed during its reply (${code}): ${errorText(err)}`);
      }
      if (strict?.id) strict.journal.stop(strict.id, signal?.aborted ? "cancelled" : "interrupted");
      throw err;
    } finally {
      if (strict?.id) strict.journal.stop(strict.id, "cancelled");
    }
  }

  /**
   * The same offering in a manifest that the seller signed with a new encryption key, or null if the
   * directory has none. A key that comes with an error is never used: nobody signed it.
   */
  async #withNewKey(stale: SellerCandidate, request: RouteRequest): Promise<SellerCandidate | null> {
    const { seller_id: sellerId, offering } = stale;
    const oldKey = stale.manifest.encryption_x25519_pk;
    // Lists with a later manifest and another key stay: another request that ran into this has fetched
    // them. Sellers sign the same key again and again, so a later manifest alone may hold the old one.
    // Stale lists are not deleted, because their other sellers still count if the directory is down.
    for (const cached of this.#cache.values()) {
      const isStale = cached.candidates.some(
        (c) =>
          c.seller_id === sellerId &&
          (c.manifest.encryption_x25519_pk === oldKey ||
            c.manifest.issued_at_unix <= stale.manifest.issued_at_unix),
      );
      if (isStale) cached.readAtMs = 0;
    }
    const found = await this.#lookUp(offering.service_id).catch(() => []);
    const renewed = found.find((c) => offeringKey(c) === offeringKey(stale));
    const newKey = renewed?.manifest.encryption_x25519_pk;
    if (!renewed || newKey === undefined || newKey === oldKey) return null;
    // The attestation was checked for the old manifest.
    const mode = request.mode ?? this.#options.mode;
    if (mode === "tee_only" && (await this.#attested([renewed])).length === 0) return null;
    return renewed;
  }

  /** Agrees on payment with one seller and starts the reply. */
  async #open(
    chosen: SellerCandidate,
    request: RouteRequest,
    progress: Progress,
    signal: AbortSignal,
    queueTimeoutMs: number,
  ): Promise<{ events: AsyncGenerator<ReplyEvent>; encrypted: boolean }> {
    /** Replaced once, if the seller has a new encryption key. Its offering stays the same. */
    let candidate = chosen;
    let hasNewKey = false;
    const { offering } = chosen;
    const strict = progress.strict;
    const maxOutputTokens = strict ? (request.maxOutputTokens ?? strict.journal.profile!.max_output_tokens) : Math.min(
      request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      offering.max_output_tokens,
    );
    let minReserve = 0n;
    let requiredReserve = 0n;
    let channelId = "";
    /** Channels that this request found or made, and that the seller had not opened yet. */
    const reserves = new Set<string>();
    /** Gives up a channel, so that the next step signs for a new one, unless that was done before. */
    const replace = (channel: BuyerChannel, reason: Error): void => {
      channel.retire("retired");
      if (reserves.size >= MAX_RESERVES_PER_REQUEST) throw reason;
    };
    for (let step = 1; ; step += 1) {
      const { manifest } = candidate;
      const baseUrl = this.#options.discovery.endpointOf(candidate);
      const connection = this.connect(baseUrl);
      const seller = { sellerId: candidate.seller_id, sellerAddress: manifest.seller_address, baseUrl };
      const canonical: CanonicalInferRequest = {
        request_id: strict ? requestId(strict.request) : newRequestId(),
        service_id: offering.service_id,
        ...request.prompt,
        max_output_tokens: maxOutputTokens,
      };
      const bodyBytes = Buffer.byteLength(JSON.stringify(canonical));
      // Before a reserve or a top-up is signed: a request that cannot be sent must not lock any.
      if (manifest.encryption_x25519_pk !== undefined) checkEncryptable(bodyBytes, manifest.encryption_x25519_pk);
      const decision = strict ? evaluate(candidate, strict.journal.profile!, canonical) : null;
      const ceiling = decision?.maximum ?? nanodollarsToStroopsCeil(
        turnCeilingNanodollars(bodyBytes, maxOutputTokens, offering.pricing_nusd),
      );
      signal.throwIfAborted();
      if (strict && decision) {
        strict.journal.reserve(strict.request, canonical, decision, strict.trace);
        strict.id = canonical.request_id;
      }
      const channel = await this.channels.acquire(seller, ceiling, minReserve);
      // What the seller asked for was about the channel it had then.
      if (channel.id !== channelId) requiredReserve = 0n;
      channelId = channel.id;
      if (!channel.state.opened) reserves.add(channel.id);
      await channel.enter(signal, queueTimeoutMs);
      if (channel.state.use !== "open") {
        // It was closed while this request waited for a place on it.
        channel.leave();
        if (strict) strict.journal.stop(canonical.request_id, "before_dispatch");
        const closing = new ReplyError("channel_closed", "The channel keeps closing");
        if (step === MAX_PAYMENT_STEPS) throw closing;
        replace(channel, closing);
        continue;
      }
      let running = false;
      /** Ours to end, until it is null again. */
      let topUp: SignedTopUpAuth | null = null;
      let prepared = false;
      try {
        const locked = channel.state.opened ? channel.reservedStroops : 0n;
        topUp = await this.channels.topUpToFit(channel, ceiling, requiredReserve, signal);
        let encryptionPk = manifest.encryption_x25519_pk;
        if (strict) {
          const rows = await this.#strictRows(request, canonical);
          const current = rows.find((r) => r.candidate.seller_id === seller.sellerId && !r.excluded.length);
          if (!current || current.maximum !== ceiling) {
            throw new MarketError("terms_changed", "The seller disappeared or changed terms while waiting. Review the selection.", 422);
          }
          encryptionPk = current.candidate.manifest.encryption_x25519_pk;
          if (!encryptionPk) throw new MarketError("encryption_required", "The approved encryption key is missing.");
          const total = topUp?.newReservedStroops ?? channel.reservedStroops;
          const limit = strict.request.lockLimit;
          if (channel.state.use !== "open" || channel.committedStroops + ceiling > total ||
              (limit && (total > limit.total || total - locked > limit.increment))) {
            throw new MarketError("reserve_changed", "Channel capacity changed. Review the updated lock before continuing.", 422);
          }
        }
        signal.throwIfAborted();
        const call = channel.prepare(canonical, offering.pricing_nusd, topUp, encryptionPk, decision?.maximum);
        prepared = true;
        if (strict) {
          const reserve = topUp?.newReservedStroops ?? channel.reservedStroops;
          strict.journal.dispatch(strict.request.principal, canonical.request_id, channel.id, reserve - locked, reserve);
        }
        progress.sent = true;
        const events = await connection.infer({ ...call, signal });
        channel.markOpened();
        if (topUp) channel.endTopUp(topUp);
        topUp = null;
        running = true;
        return {
          events: this.#follow(channel, connection, canonical, call, events, strict),
          encrypted: call.e2ee !== undefined,
        };
      } catch (err) {
        if (strict) {
          if (!progress.sent && prepared) channel.forgetTurn(canonical.request_id);
          if (!(err instanceof SellerResponseError) || !err.authenticated ||
              !["voucher_required", "top_up_required", "top_up_rejected", "reserve_required", "reserve_rejected",
                "channel_closed", "price_changed", "overloaded", "invalid_auth", "invalid_request", "unknown_service"].includes(err.code)) {
            throw err;
          }
          strict.journal.stop(canonical.request_id, "refused");
          progress.sent = false;
          channel.forgetTurn(canonical.request_id);
        }
        if (!(err instanceof SellerResponseError)) throw err;
        // After a 5xx or a dropped connection, the turn may have run and may still be billed.
        if (!strict && err.status < 500) channel.forgetTurn(canonical.request_id);
        if (err.code === "encryption_key_rotated" && err.status === 409 && canEncrypt(candidate)) {
          // A seller that calls the key it has just published old as well is at fault.
          if (hasNewKey) throw err;
          const renewed = await this.#withNewKey(chosen, request);
          if (!renewed) throw new KeyNotListedError();
          if (canonicalJson(renewed.offering) !== canonicalJson(offering)) {
            // It was picked for the old terms, so it has to be ranked again.
            throw new ReplyError("price_changed", "The seller changed its offer along with its encryption key");
          }
          candidate = renewed;
          hasNewKey = true;
          // This was no step towards a payment.
          step -= 1;
          continue;
        }
        if (step === MAX_PAYMENT_STEPS) throw err;
        const { details } = err;
        switch (err.code) {
          case "voucher_required":
            // Lists none to a request in the clear if some are of encrypted turns.
            if (details.receipts === undefined) throw err;
            this.#acceptUnpaid(channel, details.receipts);
            break;
          case "top_up_required":
            channel.noteReserved(readAmount(details.reserved_stroops));
            requiredReserve = readAmount(details.required_reserved_stroops);
            break;
          case "top_up_rejected":
            if (details.reason === "insufficient_available") {
              throw new InsufficientFundsError(ceiling, "The deposit does not cover the top-up. Ask the wallet operator to check the available balance and existing locks.");
            }
            if (!["channel_expired", "channel_not_active", "channel_not_found"].includes(String(details.reason))) throw err;
            replace(channel, err);
            break;
          case "reserve_required":
            minReserve = readAmount(details.min_reserve_stroops);
            channel.markUnopened();
            break;
          case "reserve_rejected":
            channel.retire("retired");
            if (details.reason === "insufficient_available") {
              throw new InsufficientFundsError(ceiling, "The deposit does not cover the reserve. Ask the wallet operator to check the available balance and existing locks.");
            }
            if (details.reason === "module_not_approved" && !(await this.#isApproved())) {
              throw new SettlementError(
                "module_not_approved",
                "The wallet operator must review and approve the channels contract before it can reserve this deposit.",
              );
            }
            if (details.reason === "below_minimum") {
              const asked = readAmount(details.min_reserve_stroops);
              if (asked <= channel.reservedStroops) throw err;
              minReserve = asked;
            } else if (!["deadline_passed", "nonce_too_low", "channel_exists"].includes(String(details.reason))) {
              throw err;
            }
            replace(channel, err);
            break;
          case "channel_closed":
            replace(channel, err);
            break;
          default:
            throw err;
        }
      } finally {
        if (topUp) channel.endTopUp(null);
        if (!running) {
          channel.turnEnded(canonical.request_id);
          channel.leave();
        }
      }
    }
  }

  /** Asks the ledger. A seller's word is no reason to blame the buyer, nor is an RPC server that is down. */
  #isApproved(): Promise<boolean> {
    return this.channels.isApproved().catch(() => true);
  }

  #noteSuspicions(sellerId: string, suspicions: string[]): void {
    for (const what of suspicions) {
      this.breaker.recordSuspicion(sellerId);
      this.#log(`Seller ${sellerId.slice(0, 12)} is ranked lower after an unlikely bill: ${what}.`);
    }
  }

  #acceptUnpaid(channel: BuyerChannel, receipts: unknown): void {
    try {
      this.#noteSuspicions(channel.state.seller_id, channel.acceptUnpaid(receipts));
    } catch (err) {
      if (err instanceof ReceiptError) channel.retire("disputed");
      throw err;
    }
  }

  /** Passes a reply on while hashing it, and releases its end once the receipt matches. */
  async *#follow(
    channel: BuyerChannel,
    connection: SellerConnection,
    request: CanonicalInferRequest,
    call: InferCall,
    events: AsyncGenerator<StreamEvent>,
    strict?: Progress["strict"],
  ): AsyncGenerator<ReplyEvent> {
    const requestId = request.request_id;
    const requestHash = hashHex(call.body);
    const hasher = new ResponseHasher(call.e2ee?.hashKey);
    const delivered = { visible: 0, reasoning: 0 };
    const toolCalls = new Set<number>();
    // Whoever reads this may keep all of it until the end.
    const maxBytes = Math.max(MIN_REPLY_BYTES, request.max_output_tokens * MAX_REPLY_BYTES_PER_TOKEN);
    let bytes = 0;
    let done = false;
    let first = true;
    try {
      for await (const event of events) {
        if (done && event.type !== "receipt" && event.type !== "error") {
          throw new ReplyError("bad_stream", "The seller went on after the end of its reply");
        }
        bytes += EVENT_BYTES;
        if (event.type === "delta") {
          const { visible, reasoning } = deliveredBytes(event);
          delivered.visible += visible;
          delivered.reasoning += reasoning;
          bytes += visible + reasoning;
          if ("reasoning_signature" in event) bytes += event.reasoning_signature.length;
          if ("tool_call" in event) {
            const { index, id = "" } = event.tool_call;
            bytes += id.length;
            if (!toolCalls.has(index)) delivered.visible += TOOL_CALL_WRAPPER_BYTES;
            toolCalls.add(index);
          }
        }
        if (bytes > maxBytes) {
          throw new ReplyError("reply_too_long", "The seller sent far more than was asked for");
        }
        switch (event.type) {
          case "delta":
            hasher.add(event);
            if (strict && first && !isEmpty(event)) {
              first = false;
              strict.journal.delta(requestId);
            }
            yield event;
            break;
          case "usage":
            yield event;
            break;
          case "done":
            done = true;
            channel.noteResponse(requestId, hasher.digestHex(), delivered);
            break;
          case "error":
            if (!strict) channel.forgetTurn(requestId);
            throw new ReplyError(event.error.code, event.error.message);
          case "receipt": {
            const { receipt } = event;
            if (!done || receipt.request_id !== requestId) {
              throw new ReceiptError("The receipt does not belong to this reply");
            }
            channel.checkReply(receipt, requestHash, hasher.digestHex(), delivered);
            this.#noteSuspicions(channel.state.seller_id, channel.acceptReceipt(receipt));
            this.channels.pay(channel, connection);
            if (receipt.finish_reason === "error" || receipt.finish_reason === "cancelled") {
              throw new ReplyError("upstream_error", "The seller did not finish its reply");
            }
            yield { type: "usage", ...receipt.usage };
            // Signed, unlike the one in `done`.
            yield { type: "done", finish_reason: receipt.finish_reason };
            return;
          }
        }
      }
      throw new ReplyError("cut_off", "The reply ended without a receipt, so it may be incomplete");
    } catch (err) {
      if (err instanceof ReceiptError) channel.retire("disputed");
      throw err;
    } finally {
      channel.turnEnded(requestId);
      channel.leave();
      await events.return(undefined).catch(() => {});
    }
  }
}

function offeringKey(candidate: SellerCandidate): string {
  return `${candidate.seller_id}/${candidate.offering.service_id}`;
}

function lowest(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined || b === undefined) return a ?? b;
  return Math.min(a, b);
}

function isEmpty(event: DeltaEvent): boolean {
  if ("text" in event) return event.text === "";
  if ("reasoning" in event) return event.reasoning === "";
  return false;
}

/** The size of a prompt without its images, which are billed by size and not by their bytes. */
export function promptBytes(prompt: RouteRequest["prompt"]): number {
  const text = JSON.stringify(prompt, (key, value: unknown) =>
    key === "data" && typeof value === "string" && value.length > 1_024 ? "" : value,
  );
  return Buffer.byteLength(text);
}
