/** A separate read model for v2 channel and deposit history. It cannot sign or change an audit. */

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Networks } from "@stellar/stellar-sdk";
import { activity, readAttribution } from "./activity.js";
import { projectChannel, reconcile } from "./channel_projection.js";
import { within } from "./deadline.js";
import {
  ValidationError, canonicalHashHex, readAddress, readArray, readHex32, readInteger, readRecord,
} from "./json.js";
import { LedgerArchive, type LedgerPage } from "./ledger_archive.js";
import { type ChannelEvent, type LedgerSource, contractId } from "./ledger_events.js";
import type { CurrentChannel, LifecycleSource } from "./lifecycle_rpc.js";
import { StateOwner } from "./state_owner.js";
import { DataDirError, writeJson } from "./store.js";
import { ledgerAlerts } from "./watchdog.js";

interface Observation {
  ledger: number;
  at: number;
  record: CurrentChannel | undefined;
}

interface ContractHealth {
  failedAt?: number;
  lastRecoverySec?: number;
  instance?: { ledger: number; instanceTtl: number | null; codeTtl: number | null };
  checks: Map<string, Observation>;
  next: number;
}

export interface LifecycleOptions {
  directory: string;
  networkPassphrase: string;
  contracts: readonly LedgerSource[];
  providers?: readonly LifecycleSource[];
  activityFiles?: readonly string[];
  maxStaleSec?: number;
  now?: () => number;
  log?: (line: string) => void;
  requireState?: boolean;
}

const READ_PER_ROUND = 32;

export class LifecycleIndex {
  readonly #now: () => number;
  readonly #staleSec: number;
  readonly #archives = new Map<string, LedgerArchive>();
  readonly #health = new Map<string, ContractHealth>();
  readonly #owner: StateOwner;
  readonly network: string;
  #running: Promise<void> | undefined;

  constructor(private readonly options: LifecycleOptions) {
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1000));
    this.#staleSec = options.maxStaleSec ?? 600;
    this.network = options.networkPassphrase === Networks.TESTNET ? "stellar-testnet" :
      options.networkPassphrase === Networks.PUBLIC ? "stellar-mainnet" : "network-" + canonicalHashHex(options.networkPassphrase);
    const { directory, contracts } = options;
    if (new Set(contracts.map((c) => c.contract)).size !== contracts.length || !contracts.length) {
      throw new ValidationError("List each lifecycle contract once");
    }
    const path = join(directory, "sources.json");
    if (options.requireState && !existsSync(path)) throw new DataDirError("Missing lifecycle state");
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.#owner = new StateOwner(join(directory, ".writer"));
    try {
      if (existsSync(path)) {
        const saved = readRecord(JSON.parse(readFileSync(path, "utf8")), "sources");
        if (saved.network !== this.network || saved.version !== 1) throw new DataDirError("Wrong lifecycle network or version");
        for (const value of readArray(saved.contracts, "sources")) {
          const previous = readRecord(value, "source");
          const id = contractId(previous.contract);
          const source = contracts.find((c) => c.contract === id);
          if (!source || source.kind !== previous.kind || !existsSync(join(directory, id, "checkpoint.json"))) {
            throw new DataDirError("Missing configured lifecycle contract or its checkpoint");
          }
          if (previous.startLedger && previous.startLedger !== source.startLedger) {
            throw new DataDirError("Changed lifecycle start ledger. Rebuild from a verified source");
          }
        }
      }
      for (const source of contracts) {
        this.#archives.set(source.contract, new LedgerArchive(directory, this.network, source, () => this.#owner.assertCurrent()));
        this.#health.set(source.contract, { checks: new Map(), next: 0 });
      }
      writeJson(path, { version: 1, network: this.network, contracts });
    } catch (error) {
      this.#owner.release();
      throw error;
    }
  }

  close(): void {
    this.#owner.release();
  }

  archive(contract: string): LedgerArchive {
    const archive = this.#archives.get(contractId(contract));
    if (!archive) throw new ValidationError("Unconfigured lifecycle contract");
    return archive;
  }

  replay(directory: string): number {
    if (this.#running) throw new Error("Stop indexing before replay");
    let added = 0;
    let found = false;
    for (const [id, archive] of this.#archives) {
      if (!existsSync(join(directory, id))) continue;
      found = true;
      added += archive.replay(directory);
      this.#health.get(id)!.checks.clear();
    }
    if (!found) throw new DataDirError("No matching lifecycle archive to replay");
    return added;
  }

  /** One owner per round. Each contract may make progress while another provider is unavailable. */
  sync(timeoutMs = 60_000): Promise<void> {
    this.#running ??= Promise.all([...this.#archives.values()].map(async (archive) => {
      const health = this.#health.get(archive.source.contract)!;
      try {
        await within((signal) => this.#syncOne(archive, signal), { ms: timeoutMs, what: "Lifecycle scan" });
        if (health.failedAt !== undefined) {
          health.lastRecoverySec = Math.max(0, this.#now() - health.failedAt);
          health.failedAt = undefined;
        }
      } catch {
        health.failedAt ??= this.#now();
        this.options.log?.("Lifecycle source unavailable for " + archive.source.contract + ". Check RPC, archive and state ownership");
      }
      const status = this.#status(archive);
      if (status.alerts.length) this.options.log?.("Lifecycle " + archive.source.contract + " " + status.alerts.join(", "));
    })).then(() => {}).finally(() => { this.#running = undefined; });
    return this.#running;
  }

  async #syncOne(archive: LedgerArchive, signal: AbortSignal): Promise<void> {
    const providers = this.options.providers ?? [];
    if (!providers.length) throw new Error("No lifecycle RPC");
    for (let i = 0; i < 10_000; i++) {
      let provider: LifecycleSource | undefined;
      let closest: { source: LifecycleSource; page: LedgerPage } | undefined;
      for (const source of providers) {
        try {
          const page = await source.scan(archive, signal);
          signal.throwIfAborted();
          const needed = archive.progress.indexedThroughLedger + 1;
          if ("startLedger" in page.from && page.from.startLedger > Math.max(archive.source.startLedger ?? 1, needed)) {
            // The primary may have already discarded a page that another provider still retains.
            if (!closest || page.oldest < closest.page.oldest) closest = { source, page };
            continue;
          }
          archive.accept(page);
          provider = source;
          break;
        } catch {
          signal.throwIfAborted();
        }
      }
      if (!provider && closest) {
        archive.accept(closest.page);
        provider = closest.source;
      }
      if (!provider) throw new Error("No current ledger source");
      if (archive.progress.indexedThroughLedger < archive.progress.latest) continue;
      const id = archive.source.contract;
      const health = this.#health.get(id)!;
      const ids = this.#selection(archive, health);
      for (const source of [provider, ...providers.filter((entry) => entry !== provider)]) {
        try {
          const state = await source.inspect(id, ids, signal);
          signal.throwIfAborted();
          if (state.ledger < archive.progress.indexedThroughLedger) throw new Error("Delayed current state");
          health.instance = { ledger: state.ledger, instanceTtl: state.instance_live_until, codeTtl: state.code_live_until };
          for (const key of ids) {
            health.checks.set(key, { at: this.#now(), ledger: state.ledger, record: state.channels.get(key) });
          }
          return;
        } catch {
          signal.throwIfAborted();
        }
      }
      throw new Error("Current state unavailable");
    }
    throw new Error("Unbounded RPC scan");
  }

  #selection(archive: LedgerArchive, health: ContractHealth): string[] {
    const channels = [...archive.channels];
    const pending = channels.filter(([, events]) => {
      const type = events.at(-1)!.type;
      return type === "channel_opened" || type === "channel_topped_up" || type === "channel_close_requested";
    }).sort(([a], [b]) => (health.checks.get(a)?.at ?? 0) - (health.checks.get(b)?.at ?? 0));
    const ids = new Set(pending.slice(0, READ_PER_ROUND / 2).map(([id]) => id));
    for (let i = 0; i < channels.length && ids.size < READ_PER_ROUND; i++) {
      ids.add(channels[health.next % channels.length]![0]);
      health.next = (health.next + 1) % channels.length;
    }
    return [...ids];
  }

  #stale(archive: LedgerArchive): boolean {
    const p = archive.progress;
    const age = this.#now() - p.indexedThroughUnix;
    return !this.#owner.active() || !p.cursor || this.#health.get(archive.source.contract)!.failedAt !== undefined ||
      p.indexedThroughLedger !== p.latest || age > this.#staleSec || age < -60;
  }

  #channelArchive(network: string, contract: string) {
    if (network !== this.network) throw new ValidationError("Unexpected network");
    const archive = this.archive(contract);
    if (archive.source.kind !== "channels") throw new ValidationError("Expected a channels contract");
    return archive;
  }

  #treasury(settled: Extract<ChannelEvent, { type: "channel_settled" }>, contract: string): boolean | null {
    const deposits = [...this.#archives.values()].filter((a) => a.source.kind === "deposits");
    if (deposits.some((a) => a.deferred(settled, contract))) return true;
    return deposits.length > 0 && deposits.every((a) => a.covers(settled.ledger, settled.ledger)) ? false : null;
  }

  #assessment(archive: LedgerArchive, events: readonly ChannelEvent[]) {
    const first = events[0]!;
    const last = events.at(-1)!;
    const p = archive.progress;
    const covered = first.type === "channel_opened" && p.indexedThroughLedger >= last.ledger &&
      archive.covers(first.ledger, p.indexedThroughLedger);
    const projection = projectChannel(events, covered);
    const check = this.#health.get(archive.source.contract)!.checks.get(first.channel_id);
    const current = check && check.ledger >= last.ledger && this.#now() - check.at <= this.#staleSec ? check : null;
    const reconciliation = reconcile(events, projection, current?.record);
    return {
      projection, reconciliation, reconciled_at_ledger: current?.ledger ?? null,
      history_complete: covered && projection.consistent && reconciliation !== "mismatch",
    };
  }

  channel(network: string, contract: string, channel: string) {
    const archive = this.#channelArchive(network, contract);
    const events = archive.channels.get(readHex32(channel, "channel_id"));
    if (!events) return null;
    const first = events[0]!;
    const p = archive.progress;
    const { projection, ...assessment } = this.#assessment(archive, events);
    return {
      network, contract, channel_id: channel, buyer: first.buyer, seller: first.seller,
      ...assessment, stale: this.#stale(archive),
      indexed_through_ledger: p.indexedThroughLedger, indexed_through_unix: p.indexedThroughUnix, latest_ledger: p.latest,
      status: projection.status, reserved_stroops: projection.reserved_stroops,
      released_stroops: projection.released_stroops, unlock_ledger: projection.unlock_ledger,
      events: events.map(({ channel_id, buyer, seller, ...event }) => event.type === "channel_settled" ?
        { ...event, treasury_deferred: this.#treasury({ ...event, channel_id, buyer, seller }, contract) } : event),
    };
  }

  account(network: string, contract: string, address: string, role: "buyer" | "seller", limit: number, after?: string) {
    const archive = this.#channelArchive(network, contract);
    readAddress(address, "address");
    readInteger(limit, "limit", 1, 100);
    if (after !== undefined) readHex32(after, "after");
    const ids = [...archive.channels].filter(([id, entries]) =>
      entries[0]![role] === address && (!after || id > after)).map(([id]) => id).sort();
    const page = ids.slice(0, limit);
    return {
      network, contract, address, role, stale: this.#stale(archive), history_complete: this.#complete(archive),
      channels: page.map((id) => this.channel(network, contract, id)!),
      next_after: ids.length > limit ? page.at(-1)! : null,
    };
  }

  accountEvents(network: string, contract: string, address: string, limit: number, after?: string) {
    if (network !== this.network) throw new ValidationError("Unexpected network");
    const archive = this.archive(contract);
    if (archive.source.kind !== "deposits") throw new ValidationError("Expected a deposits contract");
    readAddress(address, "address");
    readInteger(limit, "limit", 1, 100);
    const events = archive.events().filter((event) => "buyer" in event && event.buyer === address);
    const start = after === undefined ? 0 : events.findIndex((event) => event.event_id === after) + 1;
    if (after !== undefined && !start) throw new ValidationError("Unknown event cursor");
    const page = events.slice(start, start + limit);
    return { network, contract, address, stale: this.#stale(archive), history_complete: this.#complete(archive),
      events: page, next_after: start + limit < events.length ? page.at(-1)!.event_id : null };
  }

  activity(network: string, contract: string) {
    const archive = this.#channelArchive(network, contract);
    const metadata = readAttribution(this.options.activityFiles ?? [], network, contract, [...this.#archives.values()]
      .filter((a) => a.source.kind === "channels").map((a) => a.source.contract));
    return {
      network, contract, stale: this.#stale(archive), history_complete: this.#complete(archive),
      indexed_through_unix: archive.progress.indexedThroughUnix,
      ...activity(archive, metadata, (events) => this.#assessment(archive, events).history_complete),
    };
  }

  #complete(archive: LedgerArchive) {
    return archive.covers(archive.source.startLedger ?? 1, archive.progress.indexedThroughLedger);
  }

  status() {
    return { network: this.network, generated_at_unix: this.#now(), sources: [...this.#archives.values()].map((a) => this.#status(a)) };
  }

  #status(archive: LedgerArchive) {
    const p = archive.progress;
    const health = this.#health.get(archive.source.contract)!;
    const current = health.instance;
    const gaps = archive.gaps();
    const ttls = [current?.instanceTtl, current?.codeTtl];
    let mismatch = 0;
    let holds = 0;
    let late = 0;
    let oldest = 0;
    for (const [id, events] of archive.channels) {
      const { projection, reconciliation } = this.#assessment(archive, events);
      if (reconciliation === "mismatch") mismatch++;
      const check = health.checks.get(id);
      if (projection.terminal && !check) continue;
      ttls.push(check && this.#now() - check.at <= this.#staleSec ? check.record?.live_until : null);
      if (projection.terminal) continue;
      if (reconciliation !== "matched") holds++;
      if (projection.unlock_ledger !== null && p.latest >= projection.unlock_ledger) {
        late++;
        oldest = Math.max(oldest, p.latest - projection.unlock_ledger);
      }
    }
    const known = ttls.filter((n): n is number => n != null);
    const signals = {
      stale: this.#stale(archive), lag_ledgers: p.latest - p.indexedThroughLedger, missing_ranges: gaps.length,
      unknown_events: archive.unknownCount, mismatch, unresolved_holds: holds, late_closes: late,
      oldest_overdue_ledgers: oldest, missing_ttl: ttls.length - known.length,
      min_ttl_ledgers: known.length ? known.reduce((a, b) => Math.min(a, b)) - p.latest : null,
      recovery_seconds: health.failedAt === undefined ? 0 : Math.max(0, this.#now() - health.failedAt),
    };
    return {
      contract: archive.source.contract, kind: archive.source.kind, history_complete: this.#complete(archive) && !mismatch,
      oldest_ledger: p.oldest, latest_ledger: p.latest, indexed_through_ledger: p.indexedThroughLedger,
      indexed_through_unix: p.indexedThroughUnix, cursor: p.cursor, indexed_events: p.count, gaps,
      reconciled_at_ledger: current?.ledger ?? null, instance_live_until: current?.instanceTtl ?? null,
      code_live_until: current?.codeTtl ?? null, last_recovery_seconds: health.lastRecoverySec ?? null,
      ...signals, alerts: ledgerAlerts(signals),
    };
  }
}
