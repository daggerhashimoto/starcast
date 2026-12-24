import { connect } from "./calls.ts";
import type { ClockWorker } from "./clock.worker.ts";

/** Waits that also work while the page is hidden. Browsers slow down its own timers then, but not those of a worker. */
export function startClock(): (ms: number) => Promise<void> {
  const thread = new Worker(new URL("./clock.worker.ts", import.meta.url), { type: "module" });
  return connect<ClockWorker>(thread, {}).sleep;
}
