/** Who comes first when a device has a lot to do. */
import { later } from "./later.ts";

/** Work can go on for so long before whatever has arrived in the meantime is heard, in ms. */
const BREATH = 10;

let rested = 0;

/** Lets everything in that has arrived: messages, timers, answers of the graphics card. Does nothing if that was just now. */
export async function breathe(): Promise<void> {
  if (Math.abs(performance.now() - rested) < BREATH) return;
  await new Promise<void>((resolve) => {
    // Browsers let a timer wait for 4 ms or more, but not a message.
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => (port1.close(), resolve());
    port2.postMessage(null);
  });
  rested = performance.now();
}

/** Does one thing after the other. What is urgent comes before everything else that waits, even if it came last. */
export class Turns {
  readonly #urgent: (() => Promise<void>)[] = [];
  readonly #others: (() => Promise<void>)[] = [];
  #isBusy = false;

  /** Settles as `work` does. */
  add<T>(work: () => Promise<T>, isUrgent = false): Promise<T> {
    const done = later<T>();
    (isUrgent ? this.#urgent : this.#others).push(() => work().then(done.resolve, done.reject));
    if (!this.#isBusy) void this.#go();
    return done.promise;
  }

  async #go(): Promise<void> {
    this.#isBusy = true;
    for (let next; (next = this.#urgent.shift() ?? this.#others.shift()); await breathe()) await next();
    this.#isBusy = false;
  }
}
