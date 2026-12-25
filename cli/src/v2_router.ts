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
  InsufficientFundsError,
  ReceiptError,
  errorText,
  hashHex,
  newRequestId,
  readAmount,
} from "./v2_channel.js";
import {
  type CanonicalInferRequest,
  type DeltaEvent,
  type DoneEvent,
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
  type Usage,
  ZERO_USAGE,
  nanodollarsToStroopsCeil,
  readArray,
  readRecord,
  turnCeilingNanodollars,
  turnNanodollars,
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
  /** The base URL of a seller's three operations. */
  endpointOf(candidate: SellerCandidate): string;
}

export class DirectoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DirectoryError";
  }
}

const DIRECTORY_TIMEOUT_MS = 15_000;
const MAX_DIRECTORY_REPLY_BYTES = 32 * 1024 * 1024;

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
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(filter)) {
      if (value !== undefined) params.set(name, String(value));
    }
    let reply: unknown;
    try {
      const response = await fetch(`${this.#baseUrl}/v1/offerings?${params}`, {
        headers: { accept: "application/json", "user-agent": "starcast-cli" },
        redirect: "error",
        signal: AbortSignal.timeout(DIRECTORY_TIMEOUT_MS),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body ?? []) {
        size += chunk.length;
        if (size > MAX_DIRECTORY_REPLY_BYTES) throw new Error("the reply is too long");
        chunks.push(chunk);
      }
      reply = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch (err) {
      throw new DirectoryError(`The seller directory ${this.#baseUrl} did not answer: ${errorText(err)}`);
    }
    const options = {
      nowUnix: Math.floor(Date.now() / 1000),
      allowLocalEndpoints: this.options.allowLocalEndpoints ?? false,
    };
    return readArray(readRecord(reply, "offerings reply").offerings, "offerings", 10_000).flatMap(
      (entry) => readCandidate(entry, options) ?? [],
    );
  }

  endpointOf(candidate: SellerCandidate): string {
    const direct = candidate.manifest.endpoint_url;
    return direct ? `${direct}/v1` : `${this.#baseUrl}/v1/route/${candidate.seller_id}`;
  }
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
  /** Most nanodollars per token. */
  maxPriceInputNusd?: number;
  maxPriceOutputNusd?: number;
  needsTools?: boolean;
  /** Whether a channel to the seller is open, which saves the time and cost of opening one. */
  hasChannel?: (sellerId: string) => boolean;
}

/** Time to answer that is assumed for a seller nobody has measured. */
const UNKNOWN_TTFT_MS = 5_000;
const UNKNOWN_TOKENS_PER_SEC = 10;
const UNKNOWN_QUALITY = 0.5;

function expectedMs(candidate: SellerCandidate, expected: Usage): number {
  const tokensPerSec = Math.max(candidate.tokens_per_sec ?? UNKNOWN_TOKENS_PER_SEC, 0.1);
  return (candidate.ttft_ms ?? UNKNOWN_TTFT_MS) + (expected.output_tokens / tokensPerSec) * 1_000;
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
  const eligible = candidates.flatMap((candidate) => {
    const { offering } = candidate;
    const { pricing_nusd: pricing } = offering;
    const long =
      pricing.long_context && expected.input_tokens > pricing.long_context_threshold
        ? pricing.long_context
        : pricing;
    if (mode === "tee_only" && offering.verification_tier !== "tee_e2ee") return [];
    if (options.needsTools && offering.supports_tools === false) return [];
    if (expected.input_tokens > offering.context_length) return [];
    if (maxPriceInputNusd !== undefined && long.input > maxPriceInputNusd) return [];
    if (maxPriceOutputNusd !== undefined && long.output > maxPriceOutputNusd) return [];
    return [
      {
        candidate,
        cost: Number(turnNanodollars(expected, pricing)),
        ms: expectedMs(candidate, expected),
        quality: candidate.quality_score ?? UNKNOWN_QUALITY,
        open: options.hasChannel?.(candidate.seller_id) ? 1 : 0,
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
    .map((e) => ({ ...e, score: score(e) }))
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

/** Remembers which sellers failed, from real requests only. */
export class CircuitBreaker {
  readonly #sellers = new Map<string, { failures: number; blockedUntilMs: number }>();
  readonly #banned = new Set<string>();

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

export type ReplyEvent = DeltaEvent | UsageEvent | DoneEvent;

export interface RoutedReply {
  sellerId: string;
  serviceId: string;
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
  maxPriceInputNusd?: number;
  maxPriceOutputNusd?: number;
  /**
   * Checks a `tee_e2ee` seller's attestation. Without it, `tee_only` refuses every request: a
   * seller's own word is no reason to send it a private prompt.
   */
  verifyAttestation?: (candidate: SellerCandidate) => Promise<boolean>;
  breaker?: CircuitBreaker;
  connection?: SellerConnectionOptions;
  log?: (line: string) => void;
}

const MAX_SELLERS_PER_REQUEST = 5;
/** Steps to agree on payment with one seller, such as paying an old bill or topping up. */
const MAX_PAYMENT_STEPS = 6;
const OFFERINGS_CACHE_MS = 10_000;
/** Sent when the client set no limit. The whole amount must fit into the reserve. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;
/** Common for text and code. Only used to compare sellers, never to pay. */
const BYTES_PER_TOKEN = 4;
const EXPECTED_OUTPUT_TOKENS = 1_024;

export class V2Router {
  readonly channels: BuyerChannels;
  readonly breaker: CircuitBreaker;
  readonly #options: V2RouterOptions;
  readonly #log: (line: string) => void;
  readonly #cache = new Map<string, { readAtMs: number; candidates: SellerCandidate[] }>();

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
  async offerings(): Promise<SellerCandidate[]> {
    return this.#lookUp(undefined);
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

  async #ranked(request: RouteRequest, expected: Usage, fresh: boolean): Promise<SellerCandidate[]> {
    const mode = request.mode ?? this.#options.mode ?? "balanced";
    let found = await this.#lookUp(request.model, fresh);
    if (found.length === 0 && this.#options.defaultModel) {
      found = await this.#lookUp(this.#options.defaultModel, fresh);
    }
    if (found.length === 0) {
      throw new RouteError(404, "model_not_found", `No seller offers the model "${request.model}" right now.`);
    }
    const maxPriceInputNusd = lowest(request.maxPriceInputNusd, this.#options.maxPriceInputNusd);
    const maxPriceOutputNusd = lowest(request.maxPriceOutputNusd, this.#options.maxPriceOutputNusd);
    let ranked = rankCandidates(found, {
      mode,
      expected,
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

  /**
   * Resolves with the first token of the first seller that delivers one. Until then a failure moves
   * on to the next seller; after it, the client has part of a reply, so a failure is reported.
   */
  async infer(request: RouteRequest, signal?: AbortSignal): Promise<RoutedReply> {
    const expected: Usage = {
      ...ZERO_USAGE,
      input_tokens: Math.ceil(promptBytes(request.prompt) / BYTES_PER_TOKEN),
      output_tokens: Math.min(request.maxOutputTokens ?? Infinity, EXPECTED_OUTPUT_TOKENS),
    };
    const failures: SellerFailure[] = [];
    const tried = new Set<string>();
    let fresh = false;
    let repriced = false;
    let lastError: unknown = null;
    while (tried.size < MAX_SELLERS_PER_REQUEST) {
      const ranked = await this.#ranked(request, expected, fresh);
      fresh = false;
      const next = ranked.find((c) => !tried.has(offeringKey(c)));
      if (!next) break;
      tried.add(offeringKey(next));
      try {
        return await this.#tryDelivery(next, request, signal);
      } catch (err) {
        if (signal?.aborted) throw err;
        if (err instanceof SettlementError) {
          // Our own ledger access or deposit, not the seller.
          throw new RouteError(err.code === "buyer_not_found" ? 402 : 503, err.code, err.message);
        }
        if (err instanceof SellerResponseError && [400, 413].includes(err.status)) {
          // The next seller would say the same, after reading the same prompt.
          throw new RouteError(err.status, err.code, err.message);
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
    if (failures.length > 0 && failures.every((f) => f.code === "insufficient_funds")) {
      throw new RouteError(402, "insufficient_funds", errorText(lastError), failures);
    }
    throw new RouteError(
      503,
      "all_sellers_failed",
      failures.length === 0
        ? `No trusted seller is left for "${request.model}".`
        : `${failures.length} seller(s) failed. The last one: ${errorText(lastError)}`,
      failures,
    );
  }

  /** Counts a failure against the seller if it was the seller's, and names it. */
  #noteFailure(sellerId: string, err: unknown): string {
    if (err instanceof InsufficientFundsError) return "insufficient_funds";
    if (err instanceof ReceiptError) {
      this.breaker.ban(sellerId);
      return "wrong_receipt";
    }
    const code =
      err instanceof SellerResponseError || err instanceof ReplyError ? err.code : "connection_failed";
    if (code !== "price_changed") this.breaker.recordFailure(sellerId);
    return code;
  }

  async #tryDelivery(
    candidate: SellerCandidate,
    request: RouteRequest,
    signal: AbortSignal | undefined,
  ): Promise<RoutedReply> {
    const events = await this.#open(candidate, request, signal);
    const early: ReplyEvent[] = [];
    let usage: Usage = ZERO_USAGE;
    for (;;) {
      const next = await events.next();
      if (next.done) throw new ReplyError("cut_off", "The seller ended the reply without a word");
      early.push(next.value);
      if (next.value.type === "usage") usage = next.value;
      if (next.value.type === "done" || (next.value.type === "delta" && !isEmpty(next.value))) break;
    }
    return {
      sellerId: candidate.seller_id,
      serviceId: candidate.offering.service_id,
      usage,
      events: this.#rest(candidate.seller_id, early, events, signal),
      cancel: async () => {
        // Closing a stream that was aborted throws the reason of the abort once more.
        await events.return(undefined).catch(() => {});
      },
    };
  }

  async *#rest(
    sellerId: string,
    early: ReplyEvent[],
    events: AsyncGenerator<ReplyEvent>,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<ReplyEvent> {
    try {
      yield* early;
      yield* events;
      this.breaker.recordSuccess(sellerId);
    } catch (err) {
      if (!signal?.aborted) {
        const code = this.#noteFailure(sellerId, err);
        this.#log(`Seller ${sellerId.slice(0, 12)} failed during its reply (${code}): ${errorText(err)}`);
      }
      throw err;
    }
  }

  /** Agrees on payment with one seller and starts the reply. */
  async #open(
    candidate: SellerCandidate,
    request: RouteRequest,
    signal: AbortSignal | undefined,
  ): Promise<AsyncGenerator<ReplyEvent>> {
    const { offering, manifest } = candidate;
    const baseUrl = this.#options.discovery.endpointOf(candidate);
    const connection = this.connect(baseUrl);
    const seller = { sellerId: candidate.seller_id, sellerAddress: manifest.seller_address, baseUrl };
    const maxOutputTokens = Math.min(
      request.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS,
      offering.max_output_tokens,
    );
    let minReserve = 0n;
    let requiredReserve = 0n;
    for (let step = 1; ; step += 1) {
      const canonical: CanonicalInferRequest = {
        request_id: newRequestId(),
        service_id: offering.service_id,
        ...request.prompt,
        max_output_tokens: maxOutputTokens,
      };
      const ceiling = nanodollarsToStroopsCeil(
        turnCeilingNanodollars(
          Buffer.byteLength(JSON.stringify(canonical)),
          maxOutputTokens,
          offering.pricing_nusd,
        ),
      );
      const channel = await this.channels.acquire(seller, ceiling, minReserve);
      await channel.enter(signal);
      if (channel.state.use !== "open") {
        // It was closed while this request waited for a place on it.
        channel.leave();
        if (step === MAX_PAYMENT_STEPS) throw new ReplyError("channel_closed", "The channel keeps closing");
        continue;
      }
      let running = false;
      try {
        const topUp = await this.channels.topUpToFit(channel, ceiling, requiredReserve);
        const call = channel.prepare(canonical, offering.pricing_nusd, topUp);
        const events = await connection.infer({ ...call, ...(signal ? { signal } : {}) });
        channel.markOpened();
        running = true;
        return this.#follow(channel, connection, canonical.request_id, hashHex(call.body), events);
      } catch (err) {
        if (!(err instanceof SellerResponseError)) throw err;
        // After a 5xx or a dropped connection, the turn may have run and may still be billed.
        if (err.status < 500) channel.forgetTurn(canonical.request_id);
        if (step === MAX_PAYMENT_STEPS) throw err;
        const { details } = err;
        switch (err.code) {
          case "voucher_required":
            this.#acceptUnpaid(channel, details.receipts);
            break;
          case "top_up_required":
            channel.noteReserved(readAmount(details.reserved_stroops));
            requiredReserve = readAmount(details.required_reserved_stroops);
            break;
          case "top_up_rejected":
            if (details.reason === "insufficient_available") {
              throw new InsufficientFundsError(ceiling, "The deposit does not cover the top-up. Add to it with \"starcast v2-vault deposit\".");
            }
            if (!["channel_expired", "channel_not_active", "channel_not_found"].includes(String(details.reason))) throw err;
            channel.retire("retired");
            break;
          case "reserve_required":
            minReserve = readAmount(details.min_reserve_stroops);
            channel.markUnopened();
            break;
          case "reserve_rejected":
            channel.retire("retired");
            if (details.reason === "insufficient_available") {
              throw new InsufficientFundsError(ceiling, "The deposit does not cover the reserve. Add to it with \"starcast v2-vault deposit\".");
            }
            if (details.reason === "below_minimum") {
              const asked = readAmount(details.min_reserve_stroops);
              if (asked <= channel.reservedStroops) throw err;
              minReserve = asked;
            } else if (!["deadline_passed", "nonce_too_low", "channel_exists"].includes(String(details.reason))) {
              throw err;
            }
            break;
          case "channel_closed":
            channel.retire("retired");
            break;
          default:
            throw err;
        }
      } finally {
        if (!running) {
          channel.turnEnded(canonical.request_id);
          channel.leave();
        }
      }
    }
  }

  #acceptUnpaid(channel: BuyerChannel, receipts: unknown): void {
    try {
      channel.acceptUnpaid(receipts);
    } catch (err) {
      if (err instanceof ReceiptError) channel.retire("disputed");
      throw err;
    }
  }

  /** Passes a reply on while hashing it, and releases its end once the receipt matches. */
  async *#follow(
    channel: BuyerChannel,
    connection: SellerConnection,
    requestId: string,
    requestHash: string,
    events: AsyncGenerator<StreamEvent>,
  ): AsyncGenerator<ReplyEvent> {
    const hasher = new ResponseHasher();
    let done = false;
    try {
      for await (const event of events) {
        if (done && event.type !== "receipt" && event.type !== "error") {
          throw new ReplyError("bad_stream", "The seller went on after the end of its reply");
        }
        switch (event.type) {
          case "delta":
            hasher.add(event);
            yield event;
            break;
          case "usage":
            yield event;
            break;
          case "done":
            done = true;
            channel.noteResponse(requestId, hasher.digestHex());
            break;
          case "error":
            channel.forgetTurn(requestId);
            throw new ReplyError(event.error.code, event.error.message);
          case "receipt": {
            const { receipt } = event;
            if (!done || receipt.request_id !== requestId) {
              throw new ReceiptError("The receipt does not belong to this reply");
            }
            channel.checkReply(receipt, requestHash, hasher.digestHex());
            channel.acceptReceipt(receipt);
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
