/** Deadlines that end a wait whatever the code that is waited for does. */

/** For one call to the RPC, Horizon or the directory, with all its retries. */
export const DEFAULT_CALL_TIMEOUT_MS = 45_000;
/** For one round of the engine. */
export const DEFAULT_ROUND_TIMEOUT_MS = 180_000;

export class DeadlineError extends Error {
  constructor(what: string, ms: number) {
    super(`${what}: timeout after ${ms / 1_000} s`);
    this.name = "DeadlineError";
  }
}

export interface Deadline {
  ms: number;
  /** Named in the error. */
  what: string;
  /** Ends the wait early, with its own reason. */
  signal?: AbortSignal | undefined;
}

/**
 * Settles with `start`, or rejects at the deadline even if `start` ignores the signal it is given.
 * `AbortSignal.timeout` alone cannot promise that: it only asks, and Node holds such a signal weakly,
 * so its timer can be lost.
 */
export async function within<T>(
  start: (signal: AbortSignal) => Promise<T>,
  { ms, what, signal: outer }: Deadline,
): Promise<T> {
  outer?.throwIfAborted();
  const controller = new AbortController();
  let giveUp!: (reason: unknown) => void;
  const givenUp = new Promise<never>((_resolve, reject) => {
    giveUp = (reason) => {
      reject(reason);
      controller.abort(reason);
    };
  });
  const timer = setTimeout(() => giveUp(new DeadlineError(what, ms)), ms);
  const onAbort = () => giveUp(outer!.reason);
  outer?.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([start(controller.signal), givenUp]);
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onAbort);
  }
}
