/** Ends a process that still answers requests but whose rounds have stopped, so that it is started again. */

import { performance } from "node:perf_hooks";

/** Aggregate public alerts only. Never publish an outstanding authorization or a probe identity. */
export interface LedgerSignals {
  stale: boolean;
  lag_ledgers: number;
  missing_ranges: number;
  unknown_events: number;
  mismatch: number;
  unresolved_holds: number;
  late_closes: number;
  oldest_overdue_ledgers: number;
  min_ttl_ledgers: number | null;
  missing_ttl: number;
  recovery_seconds: number;
}

export function ledgerAlerts(signals: LedgerSignals): string[] {
  const alerts: string[] = [];
  if (signals.stale || signals.lag_ledgers > 0) alerts.push("ledger_lag");
  if (signals.missing_ranges > 0) alerts.push("history_gap");
  if (signals.unknown_events > 0) alerts.push("unknown_event");
  if (signals.mismatch > 0) alerts.push("state_mismatch");
  if (signals.unresolved_holds > 0) alerts.push("unresolved_hold");
  if (signals.late_closes > 0) alerts.push("late_close");
  if (signals.missing_ttl > 0 || signals.min_ttl_ledgers === null) alerts.push("ttl_unknown");
  // One day of ledgers at the five-second reference cadence. No automatic extension transaction.
  if (signals.min_ttl_ledgers !== null && signals.min_ttl_ledgers <= 17_280) alerts.push("expiry_near");
  if (signals.recovery_seconds >= 600) alerts.push("recovery_delayed");
  return alerts;
}

const MIN_STALL_SEC = 300;
const MAX_CHECK_INTERVAL_MS = 30_000;

/**
 * How long no round may end before the process counts as stuck. A pause between rounds and a round
 * that runs into its deadline are no reason, however short `maxStaleSec` is.
 */
export function stallLimitSec(times: { maxStaleSec: number; pollSec: number; roundTimeoutSec: number }): number {
  return Math.max(MIN_STALL_SEC, 2 * times.maxStaleSec, times.pollSec + 2 * times.roundTimeoutSec);
}

export interface StallWatchdogOptions {
  limitSec: number;
  log?: (message: string) => void;
  /** `process.exit`, unless a test wants to know instead. */
  exit?: (code: number) => void;
  /** In milliseconds. It must not jump, or setting the system's clock would look like a stall. */
  now?: () => number;
}

export class StallWatchdog {
  readonly #limitMs: number;
  readonly #log: (message: string) => void;
  readonly #exit: (code: number) => void;
  readonly #now: () => number;
  #lastRoundAt = 0;
  #timer: NodeJS.Timeout | undefined;

  constructor(options: StallWatchdogOptions) {
    this.#limitMs = options.limitSec * 1_000;
    this.#log = options.log ?? ((message) => console.error(message));
    this.#exit = options.exit ?? ((code) => process.exit(code));
    this.#now = options.now ?? (() => performance.now());
  }

  /** Counts from now, so call it before the first round. */
  start(): void {
    this.stop();
    this.roundDone();
    this.#timer = setInterval(() => this.check(), Math.min(this.#limitMs / 4, MAX_CHECK_INTERVAL_MS));
    this.#timer.unref();
  }

  stop(): void {
    clearInterval(this.#timer);
  }

  /** A round has ended. One that failed counts too: it shows that the loop still runs. */
  roundDone(): void {
    this.#lastRoundAt = this.#now();
  }

  check(): void {
    const idleMs = this.#now() - this.#lastRoundAt;
    if (idleMs <= this.#limitMs) return;
    this.stop();
    this.#log(
      `FATAL: no round has ended for ${Math.floor(idleMs / 1_000)} s (limit ${this.#limitMs / 1_000} s). Exiting, to be started again`,
    );
    this.#exit(1);
  }
}
