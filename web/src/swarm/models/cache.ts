/**
 * What this browser keeps of the models. All its workers and tabs share it: what one of them fetches,
 * the others wait for and find here.
 */
import { Missing, either } from "./download.ts";
import type { Place, Report } from "./source.ts";

/** Name of the cache. Deleting it frees the space of all models. */
export const CACHE = "swarm-models";
/** The one that fetches gives a sign of life this often, in milliseconds. */
const BEAT = 1000;
/** If there is none for this long or half as long again, its tab probably sleeps, and somebody else goes on. */
const PATIENCE = 10_000;

/** Null where there is none, or where the browser does not allow it. */
export async function openCache(): Promise<Cache | null> {
  try {
    return await caches.open(CACHE);
  } catch {
    return null;
  }
}

/** The cache wants addresses. Nobody is ever asked for this one. */
export const cacheKey = (hash: string) => `https://${CACHE}.invalid/${hash}`;

/** What is in the cache already. */
export function cached(cache: Cache, hash: string, bytes: number): Place {
  const address = cacheKey(hash);
  return {
    kind: "cache",
    address,
    async *read(report) {
      const hit = await cache.match(address);
      if (!hit?.body) throw new Missing(hash);
      try {
        const reader = hit.body.getReader();
        let at = 0;
        for (let next; !(next = await reader.read()).done; ) {
          report((at += next.value.length));
          yield next.value;
        }
        if (at === bytes) return;
      } catch {
        // Then it is of no use either.
      }
      // If a tab is closed while it writes a copy, Firefox keeps what there is of it.
      await cache.delete(address);
      throw new Missing(`the rest of ${hash}`);
    },
  };
}

/**
 * What another worker of this browser is fetching right now. This waits for it, tells how far it is, and
 * then looks into the cache. If nothing is there, it is our turn to fetch, and the others wait for us
 * until `end`.
 */
export class Turn implements Place {
  readonly kind = "cache";
  /** Also the name of the lock and of the channel. */
  readonly address: string;
  /** Whether the one before us had no connection when it gave up. */
  wasBroken = false;
  readonly #cached: Place;
  readonly #signal?: AbortSignal;
  #channel?: BroadcastChannel;
  #beat?: ReturnType<typeof setInterval>;
  #last?: { loaded: number; waiting: boolean };
  #release = () => {};

  /** `name` stands for a download. Everything that is made from it has the same. */
  constructor(name: string, cached: Place, signal?: AbortSignal) {
    this.address = `${cacheKey(name)}/turn`;
    this.#cached = cached;
    this.#signal = signal;
  }

  async *read(report: Report, patience: number): AsyncGenerator<Uint8Array> {
    if (globalThis.navigator?.locks) await this.#wait(report);
    yield* this.#cached.read(report, patience);
  }

  /** Tells those who wait how far we are. */
  tell(loaded: number, waiting: boolean): void {
    this.#last = { loaded, waiting };
    this.#channel?.postMessage(this.#last);
  }

  end(): void {
    clearInterval(this.#beat);
    this.#channel?.close();
    this.#release();
  }

  async #wait(report: Report): Promise<void> {
    const silence = new AbortController();
    // If all lost their patience at once, all would fetch. Like this, they hear the first one who does.
    const patience = PATIENCE * (1 + Math.random() / 2);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listen = () => {
      clearTimeout(timer);
      timer = setTimeout(() => silence.abort(), patience);
    };
    const channel = new BroadcastChannel(this.address);
    this.#channel = channel;
    channel.onmessage = ({ data: { loaded, waiting } }) => {
      listen();
      this.wasBroken = waiting;
      report(loaded, waiting);
    };
    listen();
    try {
      // A browser releases the lock of a worker that ends, however it ends.
      await this.#take({ signal: either(silence.signal, this.#signal) });
    } catch {
      this.#signal?.throwIfAborted();
      await this.#take({ steal: true });
    } finally {
      clearTimeout(timer);
      channel.onmessage = null;
    }
    this.tell(0, this.wasBroken);
    this.#beat = setInterval(() => channel.postMessage(this.#last), BEAT);
  }

  #take(options: LockOptions): Promise<void> {
    return new Promise((resolve, reject) => {
      const hold = () =>
        new Promise<void>((release) => {
          this.#release = release;
          resolve();
        });
      navigator.locks.request(this.address, options, hold).catch(reject);
    });
  }
}

/** Puts something into the cache that nobody has asked for yet. */
export async function store(cache: Cache, hash: string, pieces: Iterable<Uint8Array>): Promise<void> {
  const copy = new Copy(cache, hash);
  try {
    for (const piece of pieces) await copy.add(piece);
    await copy.keep();
  } finally {
    await copy.drop();
  }
}

/** A copy on its way into the cache. If the cache has no room for it, the model is used but not kept. */
export class Copy {
  readonly #writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly #stored: Promise<void>;
  #over = false;

  constructor(cache: Cache, hash: string) {
    const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
    this.#writer = writable.getWriter();
    this.#writer.closed.catch(() => {});
    const end = () => {
      this.#over = true;
    };
    this.#stored = cache.put(cacheKey(hash), new Response(readable)).then(end, end);
  }

  async add(piece: Uint8Array): Promise<void> {
    await this.#orStored(() => this.#writer.write(piece));
  }

  async keep(): Promise<void> {
    await this.#orStored(() => this.#writer.close());
    await this.#stored;
  }

  /** The browser stores nothing when the stream breaks. After `keep` this changes nothing. */
  async drop(): Promise<void> {
    await this.#orStored(() => this.#writer.abort());
    await this.#stored;
  }

  /** Does not wait for a cache that has given up. */
  async #orStored(work: () => Promise<void>): Promise<void> {
    if (!this.#over) await Promise.race([work().catch(() => {}), this.#stored]);
  }
}
