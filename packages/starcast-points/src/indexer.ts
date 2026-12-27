/** Copies settled channels from the chain, and seller quality from the directory, into the store. */

import { StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { DEFAULT_CALL_TIMEOUT_MS, within } from "./deadline.js";
import { epochAt } from "./epochs.js";
import {
  HttpStatusError,
  type JsonRecord,
  MAX_I128,
  USER_AGENT,
  ValidationError,
  fetchJson,
  isLoopbackUrl,
  readAddress,
  readArray,
  readBoolean,
  readHex32,
  readInteger,
  readOneOf,
  readRatio,
  readRecord,
  readServiceUrl,
  readString,
  readTime,
} from "./json.js";
import type { PointsStore } from "./store.js";
import {
  type SellerQualitySample,
  type SettledChannelEvent,
  OFFERING_STATUSES,
  VERIFICATION_TIERS,
} from "./types.js";

// ---------------------------------------------------------------------------
// Event sources
// ---------------------------------------------------------------------------

export interface EventPage {
  events: SettledChannelEvent[];
  /** Pass it to the next call to go on from here. */
  cursor: string;
  /** Nothing newer exists yet. */
  caughtUp: boolean;
  /** Every event up to this time has been handed out. Null while there are more pages. */
  indexedThroughUnix: number | null;
  /**
   * Set on a page that does not follow on from the cursor: the time it starts at. Events before
   * that time may be missing. 0 means that there were none.
   */
  historyStartUnix: number | null;
}

/** The settlements of one channels contract. */
export interface EventSource {
  readonly contractId: string;
  /** `cursor` is null on the very first call. Nobody waits any more once `signal` is aborted. */
  fetchEvents(cursor: string | null, signal?: AbortSignal): Promise<EventPage>;
}

export interface MemoryEventSourceOptions {
  contractId?: string;
  pageSize?: number;
  indexedThroughUnix?: number;
  historyStartUnix?: number;
}

export class MemoryEventSource implements EventSource {
  readonly contractId: string;
  indexedThroughUnix: number;

  constructor(
    readonly events: SettledChannelEvent[] = [],
    private readonly options: MemoryEventSourceOptions = {},
  ) {
    this.contractId = options.contractId ?? "memory";
    this.indexedThroughUnix = options.indexedThroughUnix ?? 0;
  }

  async fetchEvents(cursor: string | null): Promise<EventPage> {
    const start = cursor === null ? 0 : Number(cursor);
    const events = this.events.slice(start, start + (this.options.pageSize ?? 100));
    const caughtUp = start + events.length >= this.events.length;
    return {
      events,
      cursor: String(start + events.length),
      caughtUp,
      indexedThroughUnix: caughtUp ? this.indexedThroughUnix : null,
      historyStartUnix: cursor === null ? (this.options.historyStartUnix ?? 0) : null,
    };
  }
}

export interface SorobanEventSourceOptions {
  rpcUrl: string;
  /** `starcast-channels` */
  channelsContractId: string;
  /** The ledger in which the contract was deployed, if known. Nothing can have settled before it. */
  startLedger?: number;
  /** For each request. */
  timeoutMs?: number;
  pageSize?: number;
}

/** How much later than ours the timeout of the SDK is. It closes the connection of a request given up on. */
const SDK_TIMEOUT_SLACK_MS = 1_000;
const SETTLED_TOPIC = xdr.ScVal.scvSymbol("channel_settled").toXDR("base64");

/** An event cursor starts with a 64-bit position whose upper half is the ledger. */
function ledgerOf(cursor: string): number {
  const position = /^(\d+)-\d+$/.exec(cursor)?.[1];
  if (!position) throw new ValidationError(`The RPC sent a cursor that is not one: ${cursor}`);
  return Number(BigInt(position) >> 32n);
}

/**
 * Polls `getEvents`. A call looks through about 10_000 ledgers and then returns, so an empty page
 * does not mean that the end has been reached. The RPC forgets events after about a week.
 */
export class SorobanEventSource implements EventSource {
  readonly contractId: string;
  readonly #server: rpc.Server;
  readonly #filters: rpc.Api.EventFilter[];
  readonly #timeoutMs: number;

  constructor(private readonly options: SorobanEventSourceOptions) {
    const rpcUrl = readServiceUrl(options.rpcUrl, "RPC URL");
    if (!StrKey.isValidContract(options.channelsContractId)) {
      throw new ValidationError("The channels contract must be a contract address (C...)");
    }
    this.contractId = options.channelsContractId;
    this.#filters = [
      { type: "contract", contractIds: [options.channelsContractId], topics: [[SETTLED_TOPIC]] },
    ];
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#server = new rpc.Server(rpcUrl, {
      allowHttp: isLoopbackUrl(rpcUrl),
      timeout: this.#timeoutMs + SDK_TIMEOUT_SLACK_MS,
      headers: { "User-Agent": USER_AGENT },
    });
  }

  async fetchEvents(cursor: string | null, signal?: AbortSignal): Promise<EventPage> {
    if (cursor === null) return this.#fetchFromOldest(signal);
    try {
      return await this.#fetch({ cursor }, signal);
    } catch (err) {
      // After a long stop the RPC no longer has the ledger that the cursor points to.
      const { oldestLedger } = await this.#call("getHealth", () => this.#server.getHealth(), signal);
      if (ledgerOf(cursor) >= oldestLedger) throw err;
      return this.#fetchFromOldest(signal);
    }
  }

  /** The SDK takes no signal, so a request given up on goes on until the timeout of the SDK. */
  #call<T>(method: string, request: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
    return within(request, { ms: this.#timeoutMs, what: `Soroban RPC ${method}`, signal });
  }

  async #fetchFromOldest(signal: AbortSignal | undefined): Promise<EventPage> {
    const { oldestLedger } = await this.#call("getHealth", () => this.#server.getHealth(), signal);
    const deployed = this.options.startLedger ?? 0;
    const startLedger = Math.max(oldestLedger, deployed);
    return this.#fetch({ startLedger }, signal, deployed >= oldestLedger);
  }

  async #fetch(
    from: { cursor: string } | { startLedger: number },
    signal: AbortSignal | undefined,
    isComplete = false,
  ): Promise<EventPage> {
    const limit = this.options.pageSize ?? 1_000;
    const ask = () => this.#server.getEvents({ filters: this.#filters, limit, ...from });
    const reply = await this.#call("getEvents", ask, signal);
    const caughtUp = reply.events.length < limit && ledgerOf(reply.cursor) >= reply.latestLedger;
    const closeTime = (value: unknown, label: string) => readInteger(Number(value), label, 1);
    return {
      events: reply.events.map(decodeChannelSettled),
      cursor: reply.cursor,
      caughtUp,
      indexedThroughUnix: caughtUp ? closeTime(reply.latestLedgerCloseTime, "latestLedgerCloseTime") : null,
      historyStartUnix:
        "cursor" in from
          ? null
          : isComplete
            ? 0
            : closeTime(reply.oldestLedgerCloseTime, "oldestLedgerCloseTime"),
    };
  }
}

/** The event has one topic, its name, and a map of all its fields as data. */
export function decodeChannelSettled(event: rpc.Api.EventResponse): SettledChannelEvent {
  const data = readRecord(scValToNative(event.value), "ChannelSettled");
  const hash = (name: string) =>
    readHex32(Buffer.from(data[name] as Uint8Array).toString("hex"), `ChannelSettled.${name}`);
  const amount = (name: string) => {
    const value = data[name];
    if (typeof value !== "bigint" || value < 0n || value > MAX_I128) {
      throw new ValidationError(`ChannelSettled.${name} must be a non-negative integer`);
    }
    return value;
  };
  return {
    ledger: event.ledger,
    ledgerClosedAtUnix: readTime(event.ledgerClosedAt, "ledgerClosedAt"),
    txHash: readHex32(event.txHash, "txHash"),
    channelIdHex: hash("channel_id"),
    buyer: readAddress(data.buyer, "ChannelSettled.buyer"),
    seller: readAddress(data.seller, "ChannelSettled.seller"),
    seq: amount("seq"),
    spentStroops: amount("spent_stroops"),
    sellerPayoutStroops: amount("seller_payout"),
    protocolFeeStroops: amount("protocol_fee"),
    usageHashHex: hash("usage_hash"),
    receiptHashHex: hash("receipt_hash"),
  };
}

// ---------------------------------------------------------------------------
// Directory telemetry
// ---------------------------------------------------------------------------

/** The sellers measured so far in the epoch that a time belongs to. */
export type MeasuredSellers = (unix: number) => ReadonlySet<string>;

export interface DirectoryTelemetrySource {
  /** The latest measurement of every offering, failing ones included. */
  fetchSamples(measured?: MeasuredSellers, signal?: AbortSignal): Promise<SellerQualitySample[]>;
}

export class MemoryTelemetrySource implements DirectoryTelemetrySource {
  constructor(public samples: SellerQualitySample[] = []) {}

  async fetchSamples(): Promise<SellerQualitySample[]> {
    return [...this.samples];
  }
}

/** The most that a directory returns, and what is asked for. */
const OFFERINGS_LIMIT = 1_000;
/** As far apart as probes of a listed offering are at most, so that absence weighs no more than they do. */
const MISSING_SAMPLE_SEC = 1_800;

/** A seller is paid at the Stellar account of the same key. */
const readSeller = (value: unknown) =>
  StrKey.encodeEd25519PublicKey(Buffer.from(readHex32(value, "seller_id"), "hex"));

/**
 * Reads what `starcast-directory` measured. The directory is trusted with that.
 *
 * `GET /v1/telemetry/quality` has every offering that was ever probed. A directory without it, which
 * answers with 404, only has `GET /v1/offerings`, the list for buyers. A seller that fails is taken
 * off that list, so there a seller that was measured before and is gone counts as failing.
 */
export class HttpDirectoryTelemetrySource implements DirectoryTelemetrySource {
  readonly #url: string;

  constructor(
    directoryUrl: string,
    private readonly timeoutMs = 15_000,
  ) {
    this.#url = readServiceUrl(directoryUrl, "directory URL");
  }

  async fetchSamples(
    measured: MeasuredSellers = () => new Set(),
    signal?: AbortSignal,
  ): Promise<SellerQualitySample[]> {
    let reply: unknown;
    try {
      reply = await fetchJson(`${this.#url}/v1/telemetry/quality`, this.timeoutMs, signal);
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 404) return this.#fetchListed(measured, signal);
      throw err;
    }
    return readArray(readRecord(reply, "telemetry reply").offerings, "offerings").flatMap(readTelemetry);
  }

  async #fetchListed(
    measured: MeasuredSellers,
    signal: AbortSignal | undefined,
  ): Promise<SellerQualitySample[]> {
    const url = `${this.#url}/v1/offerings?limit=${OFFERINGS_LIMIT}`;
    const reply = readRecord(await fetchJson(url, this.timeoutMs, signal), "offerings reply");
    const candidates = readArray(reply.offerings, "offerings").map((value) => readRecord(value, "candidate"));
    const samples = candidates.flatMap(readCandidate);
    // An empty list says more about the directory than about its sellers, and a full one is cut off.
    if (candidates.length === 0 || candidates.length >= OFFERINGS_LIMIT) return samples;
    const now = readInteger(reply.generated_at_unix, "generated_at_unix");
    const listed = new Set(candidates.map((candidate) => readSeller(candidate.seller_id)));
    const missing = [...measured(now)].filter((seller) => !listed.has(seller));
    // Rounded, so that asking more often does not add samples.
    const timestampUnix = now - (now % MISSING_SAMPLE_SEC);
    return [...samples, ...missing.map((seller) => missingSample(seller, timestampUnix))];
  }
}

/** One entry of `GET /v1/telemetry/quality`. */
function readTelemetry(value: unknown): SellerQualitySample[] {
  const raw = readRecord(value, "telemetry entry");
  // Not probed yet, which says nothing about it.
  if (raw.probes_total === 0) return [];
  const seller = readSeller(raw.seller_id);
  if (raw.seller_address !== undefined && raw.seller_address !== seller) {
    throw new ValidationError(`seller_address of ${String(raw.seller_id)} must be ${seller}`);
  }
  const probesTotal = readInteger(raw.probes_total, "probes_total", 1);
  return [
    {
      seller,
      serviceId: readString(raw.service_id, "service_id"),
      timestampUnix: readInteger(raw.last_probe_at_unix, "last_probe_at_unix"),
      status: readOneOf(raw.status, "status", OFFERING_STATUSES),
      probesTotal,
      probesPassed: readInteger(raw.probes_passed, "probes_passed", 0, probesTotal),
      qualityScore: readRatio(raw.quality_score, "quality_score"),
      passRate: readRatio(raw.pass_rate, "pass_rate"),
      uptimeRatio: readRatio(raw.uptime_ratio, "uptime_ratio"),
      fingerprintFailed: readBoolean(raw.fingerprint_failed, "fingerprint_failed"),
      verificationTier: readOneOf(raw.verification_tier, "verification_tier", VERIFICATION_TIERS),
    },
  ];
}

/**
 * One entry of `GET /v1/offerings`. Directories send one number there, `quality_score`: the mean score
 * of recent probes, where a pass counts 1 and a failure 0 to 0.8. That stands in for the pass rate,
 * which it can only overstate.
 */
function readCandidate(raw: JsonRecord): SellerQualitySample[] {
  const { quality_score: score, last_probe_at_unix: probedAt, pass_rate: passRate, uptime_ratio: uptime } = raw;
  // Listed without having been probed.
  if (typeof score !== "number" || typeof probedAt !== "number") return [];
  const qualityScore = readRatio(score, "quality_score");
  const offering = readRecord(raw.offering, "candidate.offering");
  return [
    {
      seller: readSeller(raw.seller_id),
      serviceId: readString(offering.service_id, "service_id"),
      timestampUnix: readInteger(probedAt, "last_probe_at_unix"),
      status: "listed",
      probesTotal: null,
      probesPassed: null,
      qualityScore,
      passRate: typeof passRate === "number" ? readRatio(passRate, "pass_rate") : qualityScore,
      uptimeRatio: typeof uptime === "number" ? readRatio(uptime, "uptime_ratio") : null,
      fingerprintFailed: raw.fingerprint_failed === true,
      verificationTier: offering.verification_tier === "tee_e2ee" ? "tee_e2ee" : "community",
    },
  ];
}

const missingSample = (seller: string, timestampUnix: number): SellerQualitySample => ({
  seller,
  serviceId: null,
  timestampUnix,
  status: "missing",
  probesTotal: null,
  probesPassed: null,
  qualityScore: 0,
  passRate: 0,
  uptimeRatio: null,
  fingerprintFailed: false,
  verificationTier: "community",
});

// ---------------------------------------------------------------------------
// Indexer
// ---------------------------------------------------------------------------

/** Enough to read a week of ledgers many times over, but not to loop forever on a broken RPC. */
const MAX_PAGES_PER_SYNC = 10_000;

export class Indexer {
  readonly #sources: readonly EventSource[];

  /** Throws a `DataDirError` if the store has been used with a contract that is not in `events`. */
  constructor(
    private readonly store: PointsStore,
    events: EventSource | readonly EventSource[],
    private readonly telemetry: DirectoryTelemetrySource | null = null,
    /** For each call to a source, which may be several requests. */
    private readonly callTimeoutMs = DEFAULT_CALL_TIMEOUT_MS,
  ) {
    this.#sources = [events].flat();
    store.useContracts(this.#sources.map((source) => source.contractId));
  }

  /** Reads events until there are no newer ones. Returns how many were new. */
  async syncEvents(signal?: AbortSignal): Promise<number> {
    if (this.store.hasLegacyCursor) return this.#replaceLegacyCursor(signal);
    let added = 0;
    const errors: unknown[] = [];
    for (const source of this.#sources) {
      const { contractId } = source;
      try {
        for await (const page of this.#readPages(source, this.store.contractCursor(contractId).cursor, signal)) {
          added += this.store.commitPage(contractId, page);
        }
      } catch (err) {
        // One contract that cannot be read should not hold up the others.
        errors.push(err);
      }
    }
    if (errors.length > 0) throw errors[0];
    return added;
  }

  async collectTelemetry(signal?: AbortSignal): Promise<void> {
    const { telemetry } = this;
    if (!telemetry) return;
    const measured: MeasuredSellers = (unix) =>
      new Set(this.store.qualitySamples(epochAt(unix).id).map((sample) => sample.seller));
    const samples = await within((s) => telemetry.fetchSamples(measured, s), {
      ms: this.callTimeoutMs,
      what: "The directory",
      signal,
    });
    this.store.addQualitySamples(samples);
  }

  /** Nothing is stored before everything has been read, so a crash just leads to another try. */
  async #replaceLegacyCursor(signal: AbortSignal | undefined): Promise<number> {
    const scans = new Map<string, EventPage>();
    for (const source of this.#sources) {
      const pages: EventPage[] = [];
      for await (const page of this.#readPages(source, null, signal)) pages.push(page);
      const last = pages.at(-1)!;
      if (!last.caughtUp) throw new Error(`The RPC has no end of events of ${source.contractId}`);
      scans.set(source.contractId, {
        ...last,
        events: pages.flatMap((page) => page.events),
        historyStartUnix: pages[0]!.historyStartUnix,
      });
    }
    return this.store.adoptLegacy(scans);
  }

  /** A page that comes after its deadline is dropped, so nobody writes it behind a later round's back. */
  async *#readPages(
    source: EventSource,
    from: string | null,
    signal: AbortSignal | undefined,
  ): AsyncGenerator<EventPage> {
    let cursor = from;
    for (let pages = 0; pages < MAX_PAGES_PER_SYNC; pages++) {
      const page = await within((s) => source.fetchEvents(cursor, s), {
        ms: this.callTimeoutMs,
        what: "Soroban RPC",
        signal,
      });
      yield page;
      if (page.caughtUp) return;
      cursor = page.cursor;
    }
  }
}
