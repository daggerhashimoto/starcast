/**
 * Files of the points service, all JSON:
 *
 *   cursor.json              how far the chain has been read
 *   events/<epoch>.json      settled channels
 *   quality/<epoch>.json     what the directory measured
 *   audits/<epoch>.json      the audit report and its hash
 *   epochs/<epoch>.json      scores; a finalized one is never written again
 *
 * Each file is replaced as a whole: written next to the old one, flushed, and renamed over it. So a
 * crash leaves the old file or the new one. Only one process may use a directory at a time.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { epochAt, epochById } from "./epochs.js";
import type { EventPage } from "./indexer.js";
import { canonicalHashHex, readArray, readRecord } from "./json.js";
import {
  type EpochAudit,
  type EpochAuditReport,
  type EpochRecord,
  type SellerQualitySample,
  type SettledChannelEvent,
  qualitySampleFromJson,
  qualitySampleToJson,
  settledEventFromJson,
  settledEventToJson,
} from "./types.js";

export interface IndexerCursor {
  cursor: string | null;
  /** Every event up to this time is in the store. */
  indexed_through_unix: number;
  /** Events before this time may be missing. Null until the first page. */
  history_start_unix: number | null;
}

/** A channel settles at most once per transaction, so this names one settlement. */
const eventKey = (event: SettledChannelEvent) => `${event.txHash}:${event.channelIdHex}`;
const sampleKey = (sample: SellerQualitySample) => JSON.stringify(qualitySampleToJson(sample));

const DIRECTORIES = ["events", "quality", "audits", "epochs"] as const;
type Directory = (typeof DIRECTORIES)[number];

export class PointsStore {
  readonly #events = new Map<string, Map<string, SettledChannelEvent>>();
  readonly #samples = new Map<string, Map<string, SellerQualitySample>>();
  readonly #audits = new Map<string, EpochAudit>();
  readonly #epochs = new Map<string, EpochRecord>();
  #cursor: IndexerCursor = { cursor: null, indexed_through_unix: 0, history_start_unix: null };

  /** Reads everything that is there. Throws if a file is damaged. */
  constructor(private readonly dataDir: string) {
    for (const path of [dataDir, ...DIRECTORIES.map((name) => join(dataDir, name))]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chmodSync(path, 0o700);
    }
    this.#load("events", (epochId, value) => {
      const events = readArray(value, "events").map(settledEventFromJson);
      this.#events.set(epochId, new Map(events.map((event) => [eventKey(event), event])));
    });
    this.#load("quality", (epochId, value) => {
      const samples = readArray(value, "quality").map(qualitySampleFromJson);
      this.#samples.set(epochId, new Map(samples.map((sample) => [sampleKey(sample), sample])));
    });
    this.#load("audits", (epochId, value) => {
      const { audit_hash: auditHashHex, report } = readRecord(value, "audit");
      if (canonicalHashHex(report) !== auditHashHex) throw new Error("The report does not match its hash");
      this.#audits.set(epochId, { report: report as EpochAuditReport, auditHashHex });
    });
    this.#load("epochs", (epochId, value) => {
      this.#epochs.set(epochId, readRecord(value, "epoch") as unknown as EpochRecord);
    });
    const cursorPath = join(dataDir, "cursor.json");
    if (existsSync(cursorPath)) {
      this.#cursor = readRecord(readJson(cursorPath), "cursor") as unknown as IndexerCursor;
    }
  }

  // --- Events and quality ----------------------------------------------------

  get cursor(): Readonly<IndexerCursor> {
    return this.#cursor;
  }

  get eventCount(): number {
    return [...this.#events.values()].reduce((total, events) => total + events.size, 0);
  }

  events(epochId: string): SettledChannelEvent[] {
    return [...(this.#events.get(epochId)?.values() ?? [])];
  }

  qualitySamples(epochId: string): SellerQualitySample[] {
    return [...(this.#samples.get(epochId)?.values() ?? [])];
  }

  /**
   * Adds a page of events, skipping those already here, and then moves the cursor. After a crash in
   * between, the same page comes again and changes nothing. Returns how many events were new.
   */
  commitPage(page: EventPage): number {
    const before = this.eventCount;
    for (const [id, events] of mergeByEpoch(this.#events, page.events, eventKey, (e) => e.ledgerClosedAtUnix)) {
      this.#write("events", id, [...events.values()].map(settledEventToJson));
      this.#events.set(id, events);
    }
    const next: IndexerCursor = {
      cursor: page.cursor,
      indexed_through_unix: page.indexedThroughUnix ?? this.#cursor.indexed_through_unix,
      history_start_unix: page.historyStartUnix ?? this.#cursor.history_start_unix,
    };
    writeJson(join(this.dataDir, "cursor.json"), next);
    this.#cursor = next;
    return this.eventCount - before;
  }

  addQualitySamples(samples: readonly SellerQualitySample[]): void {
    for (const [id, merged] of mergeByEpoch(this.#samples, samples, sampleKey, (s) => s.timestampUnix)) {
      this.#write("quality", id, [...merged.values()].map(qualitySampleToJson));
      this.#samples.set(id, merged);
    }
  }

  // --- Results ---------------------------------------------------------------

  /** Epochs with events or provisional scores that are not finalized yet. */
  openEpochIds(): string[] {
    return [...new Set([...this.#events.keys(), ...this.#epochs.keys()])].filter(
      (id) => this.#epochs.get(id)?.status !== "finalized",
    );
  }

  /** Newest first. */
  epochs(): EpochRecord[] {
    return [...this.#epochs.values()].sort((a, b) => b.start_unix - a.start_unix);
  }

  epoch(epochId: string): EpochRecord | undefined {
    return this.#epochs.get(epochId);
  }

  audit(epochId: string): EpochAudit | undefined {
    return this.#audits.get(epochId);
  }

  /** The audit goes first, because the epoch file is what marks an epoch as done. */
  saveEpoch(record: EpochRecord, audit: EpochAudit): void {
    if (this.#epochs.get(record.epoch_id)?.status === "finalized") {
      throw new Error(`Epoch ${record.epoch_id} is finalized and cannot change`);
    }
    this.#write("audits", record.epoch_id, { audit_hash: audit.auditHashHex, report: audit.report });
    this.#write("epochs", record.epoch_id, record);
    this.#audits.set(record.epoch_id, audit);
    this.#epochs.set(record.epoch_id, record);
  }

  // --- Files -----------------------------------------------------------------

  #load(directory: Directory, accept: (epochId: string, value: unknown) => void): void {
    for (const name of readdirSync(join(this.dataDir, directory))) {
      // Anything else is what a crash left behind.
      if (!name.endsWith(".json")) continue;
      const path = join(this.dataDir, directory, name);
      try {
        accept(epochById(name.slice(0, -".json".length)).id, readJson(path));
      } catch (err) {
        throw new Error(`Cannot read ${path}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  #write(directory: Directory, epochId: string, value: unknown): void {
    writeJson(join(this.dataDir, directory, `${epochById(epochId).id}.json`), value);
  }
}

/**
 * The epochs that `items` change, each with its old and new items. `epochs` itself stays as it is
 * until the caller has written the result, so that a failed write is tried again and not forgotten.
 */
function mergeByEpoch<T>(
  epochs: ReadonlyMap<string, ReadonlyMap<string, T>>,
  items: readonly T[],
  keyOf: (item: T) => string,
  unixOf: (item: T) => number,
): Map<string, Map<string, T>> {
  const changed = new Map<string, Map<string, T>>();
  for (const item of items) {
    const { id } = epochAt(unixOf(item));
    const key = keyOf(item);
    if ((changed.get(id) ?? epochs.get(id))?.has(key)) continue;
    const merged = changed.get(id) ?? new Map(epochs.get(id));
    changed.set(id, merged.set(key, item));
  }
  return changed;
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.tmp`;
  const file = openSync(temporary, "w", 0o600);
  try {
    writeFileSync(file, JSON.stringify(value));
    fsyncSync(file);
  } finally {
    closeSync(file);
  }
  renameSync(temporary, path);
  // The rename itself is only safe once the directory is flushed too.
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
