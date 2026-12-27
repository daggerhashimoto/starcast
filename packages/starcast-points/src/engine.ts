/** Runs the whole service: index, audit, score, and close each epoch once it is over. */

import { type AuditOptions, auditEpoch, collectTransferGraph } from "./audit.js";
import { DEFAULT_CALL_TIMEOUT_MS, DEFAULT_ROUND_TIMEOUT_MS, DeadlineError, within } from "./deadline.js";
import { type Epoch, epochAt, epochById } from "./epochs.js";
import { type DirectoryTelemetrySource, type EventSource, Indexer } from "./indexer.js";
import { scoreEpoch } from "./scoring.js";
import { DataDirError, type PointsStore } from "./store.js";
import type { TransferGraphSource } from "./transfers.js";
import type { EpochRecord, FinalizationBlockedReason } from "./types.js";

export interface PointsEngineOptions {
  store: PointsStore;
  /** One for every channels contract. */
  events: EventSource | readonly EventSource[];
  transfers: TransferGraphSource;
  /** Without it no seller's quality is known, and all count as 1.0x. */
  telemetry?: DirectoryTelemetrySource;
  audit: AuditOptions;
  /** Finalizes also with gaps in the settlements, or without any quality samples. */
  allowIncompleteFinalization?: boolean;
  /** How often the provisional scores of a running epoch are worked out again. */
  auditIntervalSec?: number;
  /** Wait after the end of an epoch, so that Horizon has seen all of it too. */
  finalizeDelaySec?: number;
  /** For each call to the RPC, Horizon or the directory. */
  callTimeoutMs?: number;
  /** For a whole round. An audit that needs longer than this never gets done. */
  roundTimeoutMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/** For the health check. */
export interface SyncStatus {
  /** Whether a first try to read the events has ended, well or not. */
  hasTried: boolean;
  /** Null after a try that went well. */
  lastSyncError: string | null;
  consecutiveSyncErrors: number;
  /** Epochs whose last audit failed. One that never went well has no record that could say so. */
  failedAudits: readonly string[];
}

const RETRY_SEC = 60;
/** The directory probes an offering a few times an hour. */
const TELEMETRY_INTERVAL_SEC = 300;
/** A round that is given up on stops at once. Should it not, the next one does not wait for it. */
const UNWIND_MS = 1_000;

export class PointsEngine {
  readonly #indexer: Indexer;
  readonly #now: () => number;
  readonly #log: (message: string) => void;
  readonly #callTimeoutMs: number;
  readonly #roundTimeoutMs: number;
  /** Epochs whose last audit failed, and when to try again. */
  readonly #retryAt = new Map<string, number>();
  #telemetryAt = 0;
  #status: Omit<SyncStatus, "failedAudits"> = { hasTried: false, lastSyncError: null, consecutiveSyncErrors: 0 };

  constructor(private readonly options: PointsEngineOptions) {
    this.#callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
    this.#roundTimeoutMs = options.roundTimeoutMs ?? DEFAULT_ROUND_TIMEOUT_MS;
    this.#indexer = new Indexer(options.store, options.events, options.telemetry ?? null, this.#callTimeoutMs);
    this.#now = options.now ?? (() => Math.floor(Date.now() / 1_000));
    this.#log = options.log ?? (() => {});
  }

  get status(): Readonly<SyncStatus> {
    return { ...this.#status, failedAudits: [...this.#retryAt.keys()] };
  }

  /**
   * One round. A step that fails is logged and tried again later, and does not stop the others. Only
   * a data directory that belongs to something else makes it throw.
   *
   * It always ends: what is not done at the deadline is given up on, and left to the next round.
   */
  async tick(): Promise<void> {
    const what = "The round";
    let round: Promise<void> = Promise.resolve();
    try {
      await within((signal) => (round = this.#round(signal)), { ms: this.#roundTimeoutMs, what });
    } catch (err) {
      if (!(err instanceof DeadlineError)) throw err;
      this.#log(`${err.message}. The next one goes on from here`);
      // So that it has noted what failed before the next round looks at that.
      await within(() => round, { ms: UNWIND_MS, what }).catch(() => {});
    }
  }

  async #round(signal: AbortSignal): Promise<void> {
    const syncError = await this.#attempt("Reading events", () => this.#indexer.syncEvents(signal));
    this.#status = {
      hasTried: true,
      lastSyncError: syncError,
      consecutiveSyncErrors: syncError === null ? 0 : this.#status.consecutiveSyncErrors + 1,
    };
    signal.throwIfAborted();
    if (this.#now() >= this.#telemetryAt) {
      const error = await this.#attempt("Reading the directory", () => this.#indexer.collectTelemetry(signal));
      this.#telemetryAt = this.#now() + (error === null ? TELEMETRY_INTERVAL_SEC : RETRY_SEC);
      signal.throwIfAborted();
    }
    for (const epoch of this.#dueEpochs()) {
      const error = await this.#attempt(`Auditing ${epoch.id}`, () => this.evaluate(epoch, signal));
      if (error !== null) this.#retryAt.set(epoch.id, this.#now() + RETRY_SEC);
      signal.throwIfAborted();
    }
  }

  /** Audits and scores one epoch from what is in the store, and finalizes it if nothing is in the way. */
  async evaluate(epoch: Epoch, signal?: AbortSignal): Promise<EpochRecord> {
    return this.#evaluate(epoch, this.options.allowIncompleteFinalization ?? false, signal);
  }

  /**
   * For an operator who has looked into what is missing: finalizes one epoch that is over although
   * its settlements have gaps or its sellers were never measured. Horizon must still have all of it.
   */
  async forceFinalizeEpoch(epochId: string): Promise<EpochRecord> {
    const epoch = epochById(epochId);
    const known = this.options.store.epoch(epoch.id);
    if (known?.status === "finalized") return known;
    if (!this.#isOver(epoch)) throw new Error(`${epoch.id} is not over, or not indexed to its end`);
    const record = await this.#evaluate(epoch, true);
    if (record.status === "finalized") return record;
    throw new Error(`${epoch.id} cannot be finalized: ${record.finalization_blocked_reason}`);
  }

  async #evaluate(epoch: Epoch, allowIncomplete: boolean, signal?: AbortSignal): Promise<EpochRecord> {
    const { store, transfers, audit: auditOptions } = this.options;
    const isOver = this.#isOver(epoch);
    // Before the transfers are read, so that Horizon had all of the epoch when they were.
    const blocked = isOver
      ? (this.#missingInput(epoch, allowIncomplete) ?? (await this.#horizonProblem(epoch, signal)))
      : null;
    try {
      const events = store.events(epoch.id);
      const samples = store.qualitySamples(epoch.id);
      const graph = await within((s) => collectTransferGraph(transfers, epoch, events, auditOptions, s), {
        ms: this.#roundTimeoutMs,
        what: "Reading transfers from Horizon",
        signal,
      });
      const audit = auditEpoch({ epoch, events, graph, samples, options: auditOptions });
      const { sellers, buyers } = scoreEpoch({ events, audit: audit.report });
      const total = (scores: { points: number }[]) => scores.reduce((points, score) => points + score.points, 0);
      const record: EpochRecord = {
        epoch_id: epoch.id,
        start_unix: epoch.startUnix,
        end_unix: epoch.endUnix,
        status: !isOver ? "active" : blocked ? "provisional" : "finalized",
        finalization_blocked_reason: blocked,
        history_complete: this.#isHistoryComplete(epoch),
        computed_at_unix: this.#now(),
        audit_hash: audit.auditHashHex,
        summary: { ...audit.report.summary, seller_points: total(sellers), buyer_points: total(buyers) },
        sellers,
        buyers,
      };
      store.saveEpoch(record, audit);
      this.#retryAt.delete(epoch.id);
      if (blocked) this.#log(`${epoch.id} is over but stays provisional: ${blocked}`);
      if (record.status === "finalized") this.#log(`Finalized ${epoch.id}, audit ${audit.auditHashHex}`);
      return record;
    } catch (err) {
      // A reason that waits for an operator would keep the audit from being tried again.
      if (isOver) this.#holdBack(epoch, blocked && !isForOperator(blocked) ? blocked : "audit_failed");
      throw err;
    }
  }

  /** Says on the last record of an epoch why it is not final, when there is no new one to say it on. */
  #holdBack(epoch: Epoch, reason: FinalizationBlockedReason): void {
    const { store } = this.options;
    const last = store.epoch(epoch.id);
    if (!last || last.status === "finalized" || last.finalization_blocked_reason === reason) return;
    store.saveEpoch(
      { ...last, status: "provisional", finalization_blocked_reason: reason },
      store.audit(epoch.id)!,
    );
  }

  /** What only an operator can let pass, because waiting does not bring it back. */
  #missingInput(epoch: Epoch, allowIncomplete: boolean): FinalizationBlockedReason | null {
    if (allowIncomplete) return null;
    if (!this.#isHistoryComplete(epoch)) return "history_incomplete";
    const { store, telemetry } = this.options;
    return telemetry && store.qualitySamples(epoch.id).length === 0 ? "no_quality_samples" : null;
  }

  async #horizonProblem(
    epoch: Epoch,
    signal: AbortSignal | undefined,
  ): Promise<FinalizationBlockedReason | null> {
    const { transfers, store } = this.options;
    try {
      const health = await within((s) => transfers.getNetworkHealth(s), {
        ms: this.#callTimeoutMs,
        what: "Horizon",
        signal,
      });
      if (health.networkPassphrase !== store.networkPassphrase) return "horizon_wrong_network";
      return health.latestLedgerClosedAtUnix < epoch.endUnix ? "horizon_behind" : null;
    } catch (err) {
      this.#log(`Asking Horizon how far it is failed: ${messageOf(err)}`);
      return "horizon_unavailable";
    }
  }

  #isHistoryComplete(epoch: Epoch): boolean {
    const start = this.options.store.cursor.history_start_unix;
    return start !== null && start <= epoch.startUnix;
  }

  /** The epoch has ended, Horizon had time to catch up, and every event of it is in the store. */
  #isOver(epoch: Epoch): boolean {
    return (
      this.#now() > epoch.endUnix + (this.options.finalizeDelaySec ?? 3_600) &&
      this.options.store.cursor.indexed_through_unix > epoch.endUnix
    );
  }

  #dueEpochs(): Epoch[] {
    const { store } = this.options;
    const current = epochAt(this.#now()).id;
    return [...new Set([...store.openEpochIds(), current])]
      .sort()
      .map(epochById)
      .filter((epoch) => this.#isDue(epoch));
  }

  #isDue(epoch: Epoch): boolean {
    const { store, auditIntervalSec = 900, allowIncompleteFinalization = false } = this.options;
    if (this.#now() < (this.#retryAt.get(epoch.id) ?? 0)) return false;
    const last = store.epoch(epoch.id);
    if (!last) return true;
    if (this.#isOver(epoch)) {
      if (last.status === "active") return true;
      // It waits for an operator. Until then another audit would only find the same.
      const missing = this.#missingInput(epoch, allowIncompleteFinalization);
      if (missing !== null && missing === last.finalization_blocked_reason) return false;
      if (missing === null && isForOperator(last.finalization_blocked_reason)) return true;
      if (last.finalization_blocked_reason === "audit_failed") return true;
    }
    return this.#now() >= last.computed_at_unix + auditIntervalSec;
  }

  /** Null if it went well, or else what went wrong. */
  async #attempt(what: string, step: () => Promise<unknown>): Promise<string | null> {
    try {
      await step();
      return null;
    } catch (err) {
      if (err instanceof DataDirError) throw err;
      this.#log(`${what} failed: ${messageOf(err)}`);
      return messageOf(err);
    }
  }
}

const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

const isForOperator = (reason: FinalizationBlockedReason | null) =>
  reason === "history_incomplete" || reason === "no_quality_samples";
