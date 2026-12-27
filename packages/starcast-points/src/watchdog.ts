/** Ends a process that still answers requests but whose rounds have stopped, so that it is started again. */

import { performance } from "node:perf_hooks";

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
