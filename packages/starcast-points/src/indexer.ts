/** Copies settled channels from the chain, and seller quality from the directory, into the store. */

import { StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  MAX_I128,
  USER_AGENT,
  ValidationError,
  fetchJson,
  isLoopbackUrl,
  readAddress,
  readArray,
  readHex32,
  readInteger,
  readRatio,
  readRecord,
  readServiceUrl,
  readTime,
} from "./json.js";
import type { PointsStore } from "./store.js";
import type { SellerQualitySample, SettledChannelEvent } from "./types.js";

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

export interface EventSource {
  /** `cursor` is null on the very first call. */
  fetchEvents(cursor: string | null): Promise<EventPage>;
}

export interface MemoryEventSourceOptions {
  pageSize?: number;
  indexedThroughUnix?: number;
  historyStartUnix?: number;
}

export class MemoryEventSource implements EventSource {
  indexedThroughUnix: number;

  constructor(
    readonly events: SettledChannelEvent[] = [],
    private readonly options: MemoryEventSourceOptions = {},
  ) {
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
  timeoutMs?: number;
  pageSize?: number;
}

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
  readonly #server: rpc.Server;
  readonly #filters: rpc.Api.EventFilter[];

  constructor(private readonly options: SorobanEventSourceOptions) {
    const rpcUrl = readServiceUrl(options.rpcUrl, "RPC URL");
    if (!StrKey.isValidContract(options.channelsContractId)) {
      throw new ValidationError("The channels contract must be a contract address (C...)");
    }
    this.#filters = [
      { type: "contract", contractIds: [options.channelsContractId], topics: [[SETTLED_TOPIC]] },
    ];
    this.#server = new rpc.Server(rpcUrl, {
      allowHttp: isLoopbackUrl(rpcUrl),
      timeout: options.timeoutMs ?? 15_000,
      headers: { "User-Agent": USER_AGENT },
    });
  }

  async fetchEvents(cursor: string | null): Promise<EventPage> {
    if (cursor === null) return this.#fetchFromOldest();
    try {
      return await this.#fetch({ cursor });
    } catch (err) {
      // After a long stop the RPC no longer has the ledger that the cursor points to.
      const { oldestLedger } = await this.#server.getHealth();
      if (ledgerOf(cursor) >= oldestLedger) throw err;
      return this.#fetchFromOldest();
    }
  }

  async #fetchFromOldest(): Promise<EventPage> {
    const { oldestLedger } = await this.#server.getHealth();
    const deployed = this.options.startLedger ?? 0;
    return this.#fetch({ startLedger: Math.max(oldestLedger, deployed) }, deployed >= oldestLedger);
  }

  async #fetch(from: { cursor: string } | { startLedger: number }, isComplete = false): Promise<EventPage> {
    const limit = this.options.pageSize ?? 1_000;
    const reply = await this.#server.getEvents({ filters: this.#filters, limit, ...from });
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

export interface DirectoryTelemetrySource {
  /** The latest measurement of every offering. */
  fetchSamples(): Promise<SellerQualitySample[]>;
}

export class MemoryTelemetrySource implements DirectoryTelemetrySource {
  constructor(public samples: SellerQualitySample[] = []) {}

  async fetchSamples(): Promise<SellerQualitySample[]> {
    return [...this.samples];
  }
}

/**
 * Reads `GET /v1/offerings` of `starcast-directory`. The directory is trusted with what it measures.
 *
 * Today it publishes one number per offering, `quality_score`: the mean score of its recent probes,
 * where a pass counts 1 and a failure 0 to 0.8. That stands in for the pass rate, which it can only
 * overstate. `pass_rate`, `uptime_ratio` and `fingerprint_failed` are used once a directory sends them.
 */
export class HttpDirectoryTelemetrySource implements DirectoryTelemetrySource {
  readonly #url: string;

  constructor(
    directoryUrl: string,
    private readonly timeoutMs = 15_000,
  ) {
    this.#url = `${readServiceUrl(directoryUrl, "directory URL")}/v1/offerings?limit=1000`;
  }

  async fetchSamples(): Promise<SellerQualitySample[]> {
    const reply = readRecord(await fetchJson(this.#url, this.timeoutMs), "offerings reply");
    return readArray(reply.offerings, "offerings").flatMap((value) => {
      const candidate = readRecord(value, "candidate");
      const { quality_score: score, last_probe_at_unix: probedAt } = candidate;
      // Listed without having been probed.
      if (typeof score !== "number" || typeof probedAt !== "number") return [];
      const qualityScore = readRatio(score, "quality_score");
      const uptime = candidate.uptime_ratio;
      const offering = readRecord(candidate.offering, "candidate.offering");
      return [
        {
          // A seller is paid at the Stellar account of the same key.
          seller: StrKey.encodeEd25519PublicKey(Buffer.from(readHex32(candidate.seller_id, "seller_id"), "hex")),
          timestampUnix: readInteger(probedAt, "last_probe_at_unix"),
          qualityScore,
          passRate:
            typeof candidate.pass_rate === "number"
              ? readRatio(candidate.pass_rate, "pass_rate")
              : qualityScore,
          uptimeRatio: typeof uptime === "number" ? readRatio(uptime, "uptime_ratio") : null,
          fingerprintFailed: candidate.fingerprint_failed === true,
          verificationTier: offering.verification_tier === "tee_e2ee" ? "tee_e2ee" : "community",
        } satisfies SellerQualitySample,
      ];
    });
  }
}

// ---------------------------------------------------------------------------
// Indexer
// ---------------------------------------------------------------------------

/** Enough to read a week of ledgers many times over, but not to loop forever on a broken RPC. */
const MAX_PAGES_PER_SYNC = 10_000;

export class Indexer {
  constructor(
    private readonly store: PointsStore,
    private readonly events: EventSource,
    private readonly telemetry: DirectoryTelemetrySource | null = null,
  ) {}

  /** Reads events until there are no newer ones. Returns how many were new. */
  async syncEvents(): Promise<number> {
    let added = 0;
    for (let pages = 0; pages < MAX_PAGES_PER_SYNC; pages++) {
      const page = await this.events.fetchEvents(this.store.cursor.cursor);
      added += this.store.commitPage(page);
      if (page.caughtUp) break;
    }
    return added;
  }

  async collectTelemetry(): Promise<void> {
    if (this.telemetry) this.store.addQualitySamples(await this.telemetry.fetchSamples());
  }
}
