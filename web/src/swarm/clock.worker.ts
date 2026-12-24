/** Nothing but a clock. */
import { type Wire, connect } from "./calls.ts";

const own = { sleep: (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)) };
export type ClockWorker = typeof own;

connect(self as unknown as Wire, own);
