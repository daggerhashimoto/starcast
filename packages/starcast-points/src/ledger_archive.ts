/** Content-addressed event batches. A checkpoint is the single commit point, including empty scans. */

import { existsSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { canonicalHashHex, readArray, readHex32, readInteger, readRecord, ValidationError } from "./json.js";
import {
  type ChannelEvent, type LedgerEvent, type LedgerSource, type RawEvent, contractId, decodeEvent, ledgerNumber, position,
} from "./ledger_events.js";
import { DataDirError, writeJson } from "./store.js";

export interface LedgerPage {
  from: { startLedger: number } | { cursor: string };
  cursor: string;
  oldest: number;
  latest: number;
  latestClosedAtUnix: number;
  limit: number;
  events: RawEvent[];
}

export interface LedgerRange {
  from: number;
  through: number;
}

interface Progress {
  head: string | null;
  cursor: string | null;
  oldest: number;
  latest: number;
  indexedThroughLedger: number;
  indexedThroughUnix: number;
  coverage: LedgerRange[];
  count: number;
}

const empty = (): Progress => ({
  head: null, cursor: null, oldest: 0, latest: 0, indexedThroughLedger: 0, indexedThroughUnix: 0, coverage: [], count: 0,
});

export function coalesce(ranges: LedgerRange[]): LedgerRange[] {
  const result: LedgerRange[] = [];
  for (const range of ranges.slice().sort((a, b) => a.from - b.from)) {
    const last = result.at(-1);
    if (last && range.from <= last.through + 1) last.through = Math.max(last.through, range.through);
    else result.push({ ...range });
  }
  return result;
}

interface Archived {
  raw: RawEvent;
  event: LedgerEvent;
}

export class LedgerArchive {
  readonly #dir: string;
  readonly #checkpoint: string;
  readonly #network: string;
  readonly #events = new Map<string, Archived>();
  readonly #channels = new Map<string, ChannelEvent[]>();
  #recent: ChannelEvent[] = [];
  readonly #unknown = new Set<number>();
  readonly #deferred = new Map<string, string>();
  #progress = empty();

  constructor(
    directory: string,
    network: string,
    readonly source: LedgerSource,
    private readonly assertWriter?: () => void,
  ) {
    const id = contractId(source.contract);
    if (source.startLedger !== undefined) ledgerNumber(source.startLedger, "start ledger");
    this.#network = network;
    this.#dir = join(directory, id);
    this.#checkpoint = join(this.#dir, "checkpoint.json");
    if (!existsSync(this.#checkpoint)) {
      if (!assertWriter || (existsSync(this.#dir) && readdirSync(this.#dir).length > 0)) {
        throw new DataDirError("Missing lifecycle checkpoint for " + id);
      }
      this.#writeGuard();
      mkdirSync(this.#dir, { recursive: true, mode: 0o700 });
      this.#commit([], this.#progress);
    } else this.#restore();
  }

  get progress(): Readonly<Progress> {
    return this.#progress;
  }

  get channels(): ReadonlyMap<string, readonly ChannelEvent[]> {
    return this.#channels;
  }

  get recentChannelEvents(): readonly ChannelEvent[] {
    return this.#recent;
  }

  get unknownCount(): number {
    return this.#unknown.size;
  }

  events(): LedgerEvent[] {
    return [...this.#events.values()].map(({ event }) => event).sort(byPosition);
  }

  deferred(event: Extract<ChannelEvent, { type: "channel_settled" }>, contract: string): boolean {
    const amount = this.#deferred.get([contract, event.channel_id, event.tx_hash].join("/"));
    if (amount !== undefined && amount !== event.protocol_fee_stroops) {
      throw new ValidationError("Deferred treasury amount disagrees with the settlement");
    }
    return amount !== undefined;
  }

  /** Coverage means every matching event, including empty ledgers. A full page can split a ledger. */
  covers(from: number, through: number): boolean {
    if (through < from) return false;
    for (const ledger of this.#unknown) if (ledger >= from && ledger <= through) return false;
    return this.#progress.coverage.some((r) => r.from <= from && r.through >= through);
  }

  gaps(): LedgerRange[] {
    const ranges: LedgerRange[] = [];
    let expected = this.source.startLedger ?? 1;
    for (const { from, through } of this.#progress.coverage) {
      if (from > expected) ranges.push({ from: expected, through: from - 1 });
      expected = Math.max(expected, through + 1);
    }
    return ranges;
  }

  next(oldest: number): LedgerPage["from"] {
    const { cursor } = this.#progress;
    return cursor && position(cursor).ledger >= oldest ? { cursor } :
      { startLedger: Math.max(this.source.startLedger ?? 1, oldest) };
  }

  /** A duplicate is safe, but a source that rewrites an event or silently moves the cursor isn't. */
  accept(page: LedgerPage): number {
    const oldest = ledgerNumber(page.oldest, "oldest");
    const latest = ledgerNumber(page.latest, "latest");
    const latestClosed = readInteger(page.latestClosedAtUnix, "close time", 1);
    const limit = readInteger(page.limit, "limit", 1, 1000);
    const after = position(page.cursor);
    const from = "cursor" in page.from ? position(page.from.cursor).ledger : page.from.startLedger;
    const existing = this.#progress;
    if (oldest > latest || from < oldest || from > latest || latest < existing.latest ||
        page.events.length > limit || after.ledger < from || after.ledger > latest) {
      throw new ValidationError("Inconsistent or delayed RPC window");
    }
    const changes = this.#validate(page.events);
    if (existing.cursor && page.cursor === existing.cursor && changes.length === 0 && existing.latest === latest) {
      // Retrying an already committed page is harmless. A fresh scan that still has work must move.
      if (!("cursor" in page.from) || page.from.cursor !== page.cursor || existing.indexedThroughLedger === latest) return 0;
    }
    if (canonicalHashHex(this.next(oldest)) !== canonicalHashHex(page.from)) {
      throw new ValidationError("RPC page does not continue from this checkpoint");
    }
    if ("cursor" in page.from && position(page.from.cursor).order >= after.order) {
      throw new ValidationError("RPC cursor did not advance");
    }
    let previous = "cursor" in page.from ? position(page.from.cursor).order : -1n;
    for (const { event } of changes) {
      const order = position(event.event_id).order;
      if (event.ledger < from || event.ledger <= existing.indexedThroughLedger || order <= previous ||
          order > after.order || event.ledger_closed_at_unix > latestClosed) {
        throw new ValidationError("Event outside the RPC scan");
      }
      previous = order;
    }
    const through = page.events.length < limit ? after.ledger : after.ledger - 1;
    const coverage = through >= from ? coalesce([...existing.coverage, { from, through }]) : existing.coverage;
    if (through === latest && latestClosed < existing.indexedThroughUnix) {
      throw new ValidationError("RPC ledger clock moved backwards");
    }
    const progress = {
      ...existing, oldest, latest, cursor: page.cursor, coverage,
      indexedThroughLedger: Math.max(existing.indexedThroughLedger, through),
      indexedThroughUnix: through === latest ? latestClosed : existing.indexedThroughUnix,
    };
    this.#commit(changes, progress);
    return changes.length;
  }

  /** Import only fully scanned historical ledgers. Live cursor, network and contract stay pinned. */
  replay(directory: string): number {
    const archive = new LedgerArchive(directory, this.#network, this.source);
    if (!this.#progress.cursor) throw new DataDirError("Read the current RPC window before replay");
    const boundary = this.#progress.indexedThroughLedger;
    const recovered = archive.progress.coverage
      .filter(({ from }) => from <= boundary)
      .map(({ from, through }) => ({ from, through: Math.min(through, boundary) }));
    const rows = [...archive.#events.values()].filter(({ event }) =>
      recovered.some((range) => range.from <= event.ledger && event.ledger <= range.through));
    const changes = this.#validate(rows.map(({ raw }) => raw));
    const coverage = coalesce([...this.#progress.coverage, ...recovered]);
    this.#commit(changes, { ...this.#progress, coverage });
    return changes.length;
  }

  #validate(raws: RawEvent[]): Archived[] {
    const newRows = new Map<string, Archived>();
    for (const raw of raws) {
      const event = decodeEvent(this.source, raw);
      const existing = this.#events.get(event.event_id) ?? newRows.get(event.event_id);
      if (!existing) newRows.set(event.event_id, { raw, event });
      else if (canonicalHashHex(existing.raw) !== canonicalHashHex(raw)) {
        throw new ValidationError("Conflicting data for an existing event ID");
      }
    }
    return [...newRows.values()];
  }

  #writeGuard(): void {
    if (!this.assertWriter) throw new DataDirError("Cannot write to a replay source");
    this.assertWriter();
  }

  #commit(rows: Archived[], next: Progress): void {
    this.#writeGuard();
    const identity = { version: 1, network: this.#network, contract: this.source.contract, kind: this.source.kind };
    let head = next.head;
    if (rows.length) {
      const batch = { ...identity, previous: head, rows };
      head = canonicalHashHex(batch);
      const path = join(this.#dir, head + ".json");
      if (!existsSync(path)) writeJson(path, batch);
      else readHashed(path, head);
    }
    const progress = { ...next, head, count: this.#events.size + rows.length };
    const checkpoint = { ...identity, progress };
    this.#writeGuard();
    writeJson(this.#checkpoint, { checkpoint, hash: canonicalHashHex(checkpoint) });
    this.#progress = progress;
    this.#index(rows);
  }

  #index(rows: Archived[]): void {
    const changed = new Set<string>();
    for (const row of rows) {
      const { event } = row;
      this.#events.set(event.event_id, row);
      if (event.type === "unknown") this.#unknown.add(event.ledger);
      if (event.type === "treasury_fee_deferred") {
        this.#deferred.set([event.channel_mod, event.channel_id, event.tx_hash].join("/"), event.amount_stroops);
      }
      if (!("seller" in event)) continue;
      this.#recent.push(event);
      const list = this.#channels.get(event.channel_id) ?? [];
      list.push(event);
      this.#channels.set(event.channel_id, list);
      changed.add(event.channel_id);
    }
    for (const id of changed) this.#channels.get(id)!.sort(byPosition);
    // Replays can add older events. Maintain a bounded feed at ingest, not on every GET.
    if (changed.size) this.#recent = this.#recent.sort((a, b) => byPosition(b, a)).slice(0, 24);
  }

  #restore(): void {
    const wrapper = readRecord(JSON.parse(readFileSync(this.#checkpoint, "utf8")), "checkpoint file");
    const saved = readRecord(wrapper.checkpoint, "ledger checkpoint");
    const check = (value: typeof saved) => {
      if (value.network !== this.#network || value.version !== 1 ||
          value.contract !== this.source.contract || value.kind !== this.source.kind) {
        throw new DataDirError("Wrong lifecycle network, contract or version");
      }
    };
    check(saved);
    if (canonicalHashHex(saved) !== wrapper.hash) throw new DataDirError("Damaged ledger checkpoint");
    const p = readRecord(saved.progress, "progress");
    const ledger = (v: unknown) => readInteger(v, "ledger", 0, 0xffff_ffff);
    const cursor = p.cursor === null ? null : String(p.cursor);
    const latest = ledger(p.latest);
    const oldest = ledger(p.oldest);
    const indexedThroughLedger = ledger(p.indexedThroughLedger);
    const coverage = readArray(p.coverage, "coverage").map((range) => {
      const raw = readRecord(range, "ledger range");
      const from = ledgerNumber(raw.from, "from");
      return { from, through: readInteger(raw.through, "through", from, indexedThroughLedger) };
    });
    if (latest < oldest || indexedThroughLedger > latest || (cursor && position(cursor).ledger > latest) ||
        (!cursor && (latest || p.head !== null || coverage.length > 0)) ||
        canonicalHashHex(coalesce(coverage)) !== canonicalHashHex(coverage)) {
      throw new DataDirError("Invalid ledger checkpoint");
    }
    this.#progress = {
      head: p.head === null ? null : readHex32(p.head, "head"), cursor, latest, oldest, coverage,
      indexedThroughLedger, indexedThroughUnix: readInteger(p.indexedThroughUnix, "indexed through"),
      count: readInteger(p.count, "event count"),
    };
    const visited = new Set<string>();
    let head = this.#progress.head;
    const history: Archived[][] = [];
    while (head !== null) {
      if (visited.has(head)) throw new DataDirError("Cyclic event archive");
      visited.add(head);
      const batch = readHashed(join(this.#dir, head + ".json"), head);
      check(batch);
      const rows = readArray(batch.rows, "ledger rows").map((value) => {
        const row = readRecord(value, "ledger row");
        const raw = row.raw as RawEvent;
        const event = decodeEvent(this.source, raw);
        if (canonicalHashHex(row.event) !== canonicalHashHex(event) || event.ledger > latest) {
          throw new DataDirError("Archived event does not match its source");
        }
        return { raw, event };
      });
      history.push(rows);
      head = batch.previous === null ? null : readHex32(batch.previous, "previous batch");
    }
    for (const rows of history.reverse()) this.#index(rows);
    if (this.#progress.count !== this.#events.size) throw new DataDirError("Incomplete ledger archive");
  }
}

function readHashed(path: string, expected: string) {
  const data = readRecord(JSON.parse(readFileSync(path, "utf8")), "ledger batch");
  if (canonicalHashHex(data) !== expected) throw new DataDirError("Damaged ledger archive");
  return data;
}

export function byPosition(a: LedgerEvent, b: LedgerEvent): number {
  const left = position(a.event_id).order;
  const right = position(b.event_id).order;
  return left === right ? 0 : left < right ? -1 : 1;
}
