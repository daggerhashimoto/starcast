/** The board of the swarm: devices leave each other notes in transactions, and nobody runs a server for it. */
import { type Later, later } from "../later.ts";
import { type Board, LONGEST_POST, type Post } from "../link/board.ts";
import type { Chain, Note } from "./chain.ts";

/** Everybody listens in the same room. */
const ROOM = new Uint8Array(32);
/** Notes and bytes that fit into one transaction. */
const MOST = 32;
const MOST_BYTES = 8_192;
/** Notes that are written within this time share a transaction, in ms. */
const TOGETHER = 50;

interface Waiting extends Note {
  sent: Later<void>;
}

export class LedgerBoard implements Board {
  readonly #chain: Chain;
  readonly #payer: Chain;
  #waiting: Waiting[] = [];
  #isBusy = false;

  /** `payer` has the accounts that pay for the notes, if they are not those of the page. */
  constructor(chain: Chain, payer = chain) {
    this.#chain = chain;
    this.#payer = payer;
  }

  now(): number {
    return this.#chain.now();
  }

  async say(to: Uint8Array, data: Uint8Array): Promise<void> {
    if (to.length !== 32 || data.length > LONGEST_POST) throw new RangeError("The board does not take this post.");
    const sent = later();
    this.#waiting.push({ to: to.slice(), data: data.slice(), sent });
    if (!this.#isBusy) void this.#work();
    return sent.promise;
  }

  prepare(to: Uint8Array, data: Uint8Array, until: number): Promise<() => void> {
    return this.#payer.prepare(ROOM, [{ to, data }], until);
  }

  sleep(ms: number): Promise<void> {
    return this.#chain.sleep(ms);
  }

  listen(onpost: (post: Post) => void): () => void {
    return this.#chain.watch((event) => {
      if (event.name === "said") onpost({ to: event.to, data: event.data, at: event.at });
    });
  }

  /** Sends what is there. What comes in meanwhile goes along with the next transaction. */
  async #work(): Promise<void> {
    this.#isBusy = true;
    await this.#chain.sleep(TOGETHER);
    while (this.#waiting.length > 0) {
      let bytes = 0;
      const rest = this.#waiting.findIndex(({ data }, i) => i === MOST || (bytes += data.length) > MOST_BYTES);
      const batch = this.#waiting.splice(0, rest < 0 ? this.#waiting.length : rest);
      try {
        await this.#payer.say(ROOM, batch);
        for (const { sent } of batch) sent.resolve();
      } catch (error) {
        for (const { sent } of batch) sent.reject(error);
      }
    }
    this.#isBusy = false;
  }
}
