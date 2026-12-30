/**
 * Files of the points service, all JSON:
 *
 *   cursor.json              the network, and how far each channels contract has been read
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
  rmSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { Networks } from "@stellar/stellar-sdk";
import { epochAt, epochById } from "./epochs.js";
import type { EventPage } from "./indexer.js";
import { StateOwner } from "./state_owner.js";
import {
  ValidationError,
  canonicalHashHex,
  readArray,
  readInteger,
  readRecord,
  readString,
} from "./json.js";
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

const NOTHING_READ: IndexerCursor = { cursor: null, indexed_through_unix: 0, history_start_unix: null };

/** The directory belongs to another network or contract. Going on would mix up or lose settlements. */
export class DataDirError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DataDirError";
  }
}

/** A channel settles at most once per transaction, so this names one settlement. */
const eventKey = (event: SettledChannelEvent) => `${event.txHash}:${event.channelIdHex}`;
/** Without the status, which can change between two probes. */
const sampleKey = (sample: SellerQualitySample) =>
  JSON.stringify({ ...qualitySampleToJson(sample), status: undefined });

const DIRECTORIES = ["events", "quality", "audits", "epochs"] as const;
type Directory = (typeof DIRECTORIES)[number];

export class PointsStore {
  #owner: StateOwner | undefined;
  readonly #events = new Map<string, Map<string, SettledChannelEvent>>();
  readonly #samples = new Map<string, Map<string, SellerQualitySample>>();
  readonly #audits = new Map<string, EpochAudit>();
  readonly #epochs = new Map<string, EpochRecord>();
  /** By channels contract. */
  #cursors = new Map<string, IndexerCursor>();
  #contracts: readonly string[] = [];
  /** From a version that kept one cursor and did not write down which contract and network it was for. */
  #legacyCursor: IndexerCursor | null = null;

  /** Reads everything that is there. Throws if a file is damaged or the directory is another network's. */
  constructor(
    private readonly dataDir: string,
    readonly networkPassphrase: string = Networks.TESTNET,
  ) {
    if (existsSync(join(dataDir, "cursor.json"))) {
      for (const name of DIRECTORIES) {
        if (!existsSync(join(dataDir, name))) throw new DataDirError("Missing state directory " + name);
      }
    }
    for (const path of [dataDir, ...DIRECTORIES.map((name) => join(dataDir, name))]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
      chmodSync(path, 0o700);
    }
    this.#loadCursors();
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
      const record = readRecord(value, "epoch") as unknown as EpochRecord;
      if (record.epoch_id !== epochId || !Array.isArray(record.sellers) || !Array.isArray(record.buyers) ||
          !["active", "provisional", "finalized"].includes(record.status)) {
        throw new DataDirError("Invalid epoch record");
      }
      if (record.status === "finalized" && this.#audits.get(epochId)?.auditHashHex !== record.audit_hash) {
        throw new DataDirError("Finalized points and audit do not match");
      }
      // Older files do not have the field.
      const finalization_blocked_reason = record.finalization_blocked_reason ?? null;
      this.#epochs.set(epochId, { ...record, finalization_blocked_reason });
    });
  }

  /** Services hold this for their whole lifetime. Offline readers can inspect an isolated copy. */
  static openWriter(dataDir: string, networkPassphrase: string = Networks.TESTNET, requireState = false): PointsStore {
    if (requireState && !existsSync(join(dataDir, "cursor.json"))) {
      throw new DataDirError("Missing points checkpoint. Restore before startup");
    }
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    const owner = new StateOwner(join(dataDir, ".writer"));
    try {
      const store = new PointsStore(dataDir, networkPassphrase);
      store.#owner = owner;
      return store;
    } catch (error) {
      owner.release();
      throw error;
    }
  }

  assertWriter(): void {
    if (this.#owner) this.#owner.assertCurrent();
    else if (existsSync(join(this.dataDir, ".writer"))) throw new DataDirError("Another writer owns this state");
  }

  close(): void {
    this.#owner?.release();
  }

  /** Explicit offline initialization. Never rebuild a lost cursor over prior records. */
  initializeCheckpoint(): void {
    this.assertWriter();
    const path = join(this.dataDir, "cursor.json");
    if (existsSync(path)) {
      if (this.#legacyCursor) throw new DataDirError("Recover the legacy points cursor before initialization");
      return;
    }
    if (!this.#contracts.length || DIRECTORIES.some((name) => readdirSync(join(this.dataDir, name)).length) ||
        existsSync(join(this.dataDir, "lifecycle"))) {
      throw new DataDirError("Missing points cursor in existing state. Restore the original checkpoint");
    }
    writeJson(path, {
      network_passphrase: this.networkPassphrase,
      cursors: Object.fromEntries(this.#contracts.map((id) => [id, NOTHING_READ])),
    });
  }

  // --- Cursors ---------------------------------------------------------------

  /**
   * Names every channels contract that is going to be read. One that was read before cannot be left
   * out: its settlements would stay, but the later ones of the same epoch would be missing.
   */
  useContracts(contractIds: readonly string[]): void {
    if (contractIds.length === 0) throw new ValidationError("There must be a channels contract to read");
    if (new Set(contractIds).size < contractIds.length) {
      throw new ValidationError("A channels contract is named twice");
    }
    const left = [...this.#cursors.keys()].filter((id) => !contractIds.includes(id));
    if (left.length > 0) {
      throw new DataDirError(
        `${this.dataDir} holds settlements of the channels contract ${left.join(" and ")}. ` +
          "Name it as well, or use another data directory",
      );
    }
    this.#contracts = [...contractIds];
  }

  contractCursor(contractId: string): Readonly<IndexerCursor> {
    return this.#cursors.get(contractId) ?? NOTHING_READ;
  }

  /** What holds for all contracts together, with the `cursor` of the one furthest behind. */
  get cursor(): Readonly<IndexerCursor> {
    const all = [...new Set([...this.#contracts, ...this.#cursors.keys()])].map((id) => this.contractCursor(id));
    if (all.length === 0) return NOTHING_READ;
    const behind = all.reduce((a, b) => (b.indexed_through_unix < a.indexed_through_unix ? b : a));
    const starts = all.map((cursor) => cursor.history_start_unix).filter((start) => start !== null);
    return { ...behind, history_start_unix: starts.length < all.length ? null : Math.max(...starts) };
  }

  /** Whether everything must be read again with `adoptLegacy`, because `cursor.json` is of the old kind. */
  get hasLegacyCursor(): boolean {
    return this.#legacyCursor !== null;
  }

  // --- Events and quality ----------------------------------------------------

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
  commitPage(contractId: string, page: EventPage): number {
    if (this.#legacyCursor) throw new Error("The old cursor.json has to be replaced first");
    return this.#commit(new Map([[contractId, page]]));
  }

  /**
   * Replaces an old `cursor.json`. It may belong to another contract than the ones read now, so its
   * position is not used. Instead `scans` has all that the RPC remembers of each contract, from the
   * oldest event to the newest. An event that is here, but that none of the contracts emitted, shows
   * that the directory is not theirs. Returns how many events were new.
   */
  adoptLegacy(scans: ReadonlyMap<string, EventPage>): number {
    const legacy = this.#legacyCursor;
    if (!legacy) throw new Error("There is no old cursor.json to replace");
    const known = new Map([...this.#events.values()].flatMap((events) => [...events]));
    const emitted = new Set([...scans.values()].flatMap((page) => page.events.map(eventKey)));
    const spans = [...scans.values()].map((page) => ({
      startUnix: readInteger(page.historyStartUnix, "historyStartUnix"),
      endUnix: readInteger(page.indexedThroughUnix, "indexedThroughUnix"),
    }));
    const startUnix = Math.max(...spans.map((span) => span.startUnix));
    const endUnix = Math.min(...spans.map((span) => span.endUnix));
    const isForeign = ([key, { ledgerClosedAtUnix: at }]: [string, SettledChannelEvent]) =>
      at > startUnix && at <= endUnix && !emitted.has(key);
    const foreign = [...known].find(isForeign);
    if (foreign) {
      throw new DataDirError(
        `${this.dataDir} holds settlements that ${[...scans.keys()].join(" and ")} did not make, such as ` +
          `the one in transaction ${foreign[1].txHash}. Name their channels contract as well, or use ` +
          "another data directory",
      );
    }
    const pages = [...scans].map(([contractId, page]): [string, EventPage] => {
      // Only for the contract that the old cursor was for does its history go back further.
      const isSame = page.events.some((event) => known.has(eventKey(event)));
      const start = page.historyStartUnix!;
      const isSeamless = isSame && legacy.history_start_unix !== null && start <= legacy.indexed_through_unix;
      return [
        contractId,
        { ...page, historyStartUnix: isSeamless ? Math.min(start, legacy.history_start_unix!) : start },
      ];
    });
    return this.#commit(new Map(pages));
  }

  #commit(pages: ReadonlyMap<string, EventPage>): number {
    this.assertWriter();
    const before = this.eventCount;
    const added = [...pages.values()].flatMap((page) => page.events);
    for (const [id, events] of mergeByEpoch(this.#events, added, eventKey, (e) => e.ledgerClosedAtUnix)) {
      this.#write("events", id, [...events.values()].map(settledEventToJson));
      this.#events.set(id, events);
    }
    const cursors = new Map(this.#cursors);
    for (const [contractId, page] of pages) {
      const last = this.contractCursor(contractId);
      cursors.set(contractId, {
        cursor: page.cursor,
        indexed_through_unix: page.indexedThroughUnix ?? last.indexed_through_unix,
        history_start_unix: page.historyStartUnix ?? last.history_start_unix,
      });
    }
    writeJson(join(this.dataDir, "cursor.json"), {
      network_passphrase: this.networkPassphrase,
      cursors: Object.fromEntries(cursors),
    });
    this.#cursors = cursors;
    this.#legacyCursor = null;
    return this.eventCount - before;
  }

  /** Skips samples of finalized epochs, or the stored ones would no longer match the audit's hash. */
  addQualitySamples(samples: readonly SellerQualitySample[]): void {
    const open = samples.filter((s) => this.#epochs.get(epochAt(s.timestampUnix).id)?.status !== "finalized");
    for (const [id, merged] of mergeByEpoch(this.#samples, open, sampleKey, (s) => s.timestampUnix)) {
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

  #loadCursors(): void {
    const path = join(this.dataDir, "cursor.json");
    if (!existsSync(path)) return;
    try {
      const file = readRecord(readJson(path), "cursor.json");
      if (file.cursors === undefined) {
        this.#legacyCursor = readCursor(file);
        return;
      }
      const network = readString(file.network_passphrase, "network_passphrase");
      if (network !== this.networkPassphrase) {
        throw new DataDirError(`It is for the network "${network}", not "${this.networkPassphrase}"`);
      }
      const cursors = Object.entries(readRecord(file.cursors, "cursors"));
      this.#cursors = new Map(cursors.map(([contractId, cursor]) => [contractId, readCursor(cursor)]));
    } catch (err) {
      const message = `Cannot use ${path}: ${err instanceof Error ? err.message : String(err)}`;
      throw err instanceof DataDirError ? new DataDirError(message) : new Error(message);
    }
  }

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
    this.assertWriter();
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

function readCursor(value: unknown): IndexerCursor {
  const raw = readRecord(value, "cursor");
  const { cursor, history_start_unix: start } = raw;
  return {
    cursor: cursor === null ? null : readString(cursor, "cursor"),
    indexed_through_unix: readInteger(raw.indexed_through_unix, "indexed_through_unix"),
    history_start_unix: start === null ? null : readInteger(start, "history_start_unix"),
  };
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function writeJson(path: string, value: unknown): void {
  const temporary = `${path}.${randomBytes(8).toString("hex")}.tmp`;
  const file = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(file, JSON.stringify(value));
      fsyncSync(file);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  // The rename itself is only safe once the directory is flushed too.
  const directory = openSync(dirname(path), "r");
  try {
    fsyncSync(directory);
  } finally {
    closeSync(directory);
  }
}
