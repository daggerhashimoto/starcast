/** Runs the whole service: index, audit, score, and close each epoch once it is over. */

import { type AuditOptions, auditEpoch, collectTransferGraph } from "./audit.js";
import { type Epoch, epochAt, epochById } from "./epochs.js";
import { type DirectoryTelemetrySource, type EventSource, Indexer } from "./indexer.js";
import { scoreEpoch, summarizeQuality } from "./scoring.js";
import type { PointsStore } from "./store.js";
import type { TransferGraphSource } from "./transfers.js";
import type { EpochRecord } from "./types.js";

export interface PointsEngineOptions {
  store: PointsStore;
  events: EventSource;
  transfers: TransferGraphSource;
  /** Without it no seller's quality is known, and all count as 1.0x. */
  telemetry?: DirectoryTelemetrySource;
  audit: AuditOptions;
  /** How often the provisional scores of a running epoch are worked out again. */
  auditIntervalSec?: number;
  /** Wait after the end of an epoch, so that Horizon has seen all of it too. */
  finalizeDelaySec?: number;
  now?: () => number;
  log?: (message: string) => void;
}

const RETRY_SEC = 60;
/** The directory probes an offering a few times an hour. */
const TELEMETRY_INTERVAL_SEC = 300;

export class PointsEngine {
  readonly #indexer: Indexer;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  /** Epochs whose last audit failed, and when to try again. */
  readonly #retryAt = new Map<string, number>();
  #telemetryAt = 0;

  constructor(private readonly options: PointsEngineOptions) {
    this.#indexer = new Indexer(options.store, options.events, options.telemetry ?? null);
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    this.#log = options.log ?? (() => {});
  }

  /** One round. A step that fails is logged and tried again later, and does not stop the others. */
  async tick(): Promise<void> {
    await this.#attempt("Reading events", () => this.#indexer.syncEvents());
    if (this.#now() >= this.#telemetryAt) {
      const done = await this.#attempt("Reading the directory", () => this.#indexer.collectTelemetry());
      this.#telemetryAt = this.#now() + (done ? TELEMETRY_INTERVAL_SEC : RETRY_SEC);
    }
    for (const epoch of this.#dueEpochs()) {
      const done = await this.#attempt(`Auditing ${epoch.id}`, () => this.evaluate(epoch));
      if (done) this.#retryAt.delete(epoch.id);
      else this.#retryAt.set(epoch.id, this.#now() + RETRY_SEC);
    }
  }

  /** Audits and scores one epoch from what is in the store, and finalizes it if it is over. */
  async evaluate(epoch: Epoch): Promise<EpochRecord> {
    const { store, transfers, audit: auditOptions } = this.options;
    const status = this.#isOver(epoch) ? "finalized" : "active";
    const events = store.events(epoch.id);
    const quality = summarizeQuality(store.qualitySamples(epoch.id));
    const graph = await collectTransferGraph(transfers, epoch, events, auditOptions);
    const audit = auditEpoch({ epoch, events, graph, quality, options: auditOptions });
    const { sellers, buyers } = scoreEpoch({ events, audit: audit.report, quality });
    const total = (scores: { points: number }[]) => scores.reduce((points, score) => points + score.points, 0);
    const historyStart = store.cursor.history_start_unix;

    const record: EpochRecord = {
      epoch_id: epoch.id,
      start_unix: epoch.startUnix,
      end_unix: epoch.endUnix,
      status,
      history_complete: historyStart !== null && historyStart <= epoch.startUnix,
      computed_at_unix: this.#now(),
      audit_hash: audit.auditHashHex,
      summary: { ...audit.report.summary, seller_points: total(sellers), buyer_points: total(buyers) },
      sellers,
      buyers,
    };
    store.saveEpoch(record, audit);
    if (status === "finalized") this.#log(`Finalized ${epoch.id}, audit ${audit.auditHashHex}`);
    return record;
  }

  /** The epoch has ended, Horizon had time to catch up, and every event of it is in the store. */
  #isOver(epoch: Epoch): boolean {
    return (
      this.#now() > epoch.endUnix + (this.options.finalizeDelaySec ?? 3_600) &&
      this.options.store.cursor.indexed_through_unix > epoch.endUnix
    );
  }

  #dueEpochs(): Epoch[] {
    const { store, auditIntervalSec = 900 } = this.options;
    const now = this.#now();
    const current = epochAt(now).id;
    return [...new Set([...store.openEpochIds(), current])]
      .sort()
      .map(epochById)
      .filter((epoch) => {
        if (now < (this.#retryAt.get(epoch.id) ?? 0)) return false;
        const last = store.epoch(epoch.id);
        return !last || this.#isOver(epoch) || now >= last.computed_at_unix + auditIntervalSec;
      });
  }

  async #attempt(what: string, step: () => Promise<unknown>): Promise<boolean> {
    try {
      await step();
      return true;
    } catch (err) {
      this.#log(`${what} failed: ${err instanceof Error ? err.message : String(err)}`);
      return false;
    }
  }
}
