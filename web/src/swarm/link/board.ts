/**
 * The board where devices that have never met leave each other short notes.
 *
 * In the real swarm it is the Stellar contract, whose `say` stores nothing and only emits an event. So
 * a post takes about five seconds, costs a small fee, stays public for ever, may arrive late or twice,
 * and may have been written by anybody.
 */

export interface Post {
  /** 32 bytes. Zeros mean everyone. */
  to: Uint8Array;
  data: Uint8Array;
  /** Seconds since 1970, from the ledger. */
  at: number;
}

export interface Board {
  /**
   * Seconds since 1970 by the ledger's clock. A device's own clock may be minutes off. It has to be right
   * after a sleep too, and `performance.now()` stands still while some devices sleep.
   */
  now(): number;
  /**
   * Resolves once the post is on the ledger. Others have to see it within ten seconds from then on,
   * because the side that answers a call does not knock for much longer.
   */
  say(to: Uint8Array, data: Uint8Array): Promise<void>;
  /** Hands out the posts of the last `HISTORY` seconds, then every new one, until the returned function is called. */
  listen(onpost: (post: Post) => void): () => void;
  /**
   * Gets a post ready that can go out while the page is closed, when nothing can be signed any more. The
   * returned function sends it. It counts until `until`, in seconds by the ledger's clock.
   */
  prepare?(to: Uint8Array, data: Uint8Array, until: number): Promise<() => void>;
  /** Waits so many ms. Browsers slow down the timers of a hidden page, so a board may bring its own. */
  sleep?(ms: number): Promise<void>;
}

export const EVERYONE: Uint8Array = new Uint8Array(32);
/** Seconds. Whoever wants to be found by newcomers has to post more often than this. */
export const HISTORY = 300;
/** Bytes. Nothing that devices tell each other here is longer, so a board may refuse what is. */
export const LONGEST_POST = 4096;

/** A board inside one page. */
export class MemoryBoard implements Board {
  readonly #delay: number;
  readonly #listeners = new Set<(post: Post) => void>();
  #posts: Post[] = [];

  /** `delay` is how long a post takes, in milliseconds. */
  constructor(delay = 0) {
    this.#delay = delay;
  }

  get posts(): readonly Post[] {
    return this.#posts;
  }

  now(): number {
    return Date.now() / 1000;
  }

  async say(to: Uint8Array, data: Uint8Array): Promise<void> {
    if (to.length !== 32 || data.length > LONGEST_POST) throw new RangeError("The board does not take this post.");
    const [address, copy] = [to.slice(), data.slice()];
    await new Promise((resolve) => setTimeout(resolve, this.#delay));
    this.add({ to: address, data: copy, at: Math.floor(this.now()) });
  }

  add(post: Post): void {
    this.#posts = [...this.#posts.filter(({ at }) => at > this.now() - HISTORY), post];
    for (const listener of [...this.#listeners]) listener(post);
  }

  listen(onpost: (post: Post) => void): () => void {
    this.#listeners.add(onpost);
    const missed = this.#posts;
    queueMicrotask(() => missed.forEach((post) => this.#listeners.has(onpost) && onpost(post)));
    return () => this.#listeners.delete(onpost);
  }
}

interface Note {
  id: string;
  post: Post;
}

/** A board for the tabs of one browser, to try things out without a ledger. */
export class TabBoard implements Board {
  readonly #channel: BroadcastChannel;
  readonly #memory = new MemoryBoard();
  readonly #notes = new Map<string, Note>();

  constructor(name: string) {
    this.#channel = new BroadcastChannel(name);
    this.#channel.onmessage = ({ data }: MessageEvent<Note | "what did I miss?">) => {
      if (data !== "what did I miss?") return this.#add(data);
      for (const note of this.#notes.values()) this.#channel.postMessage(note);
    };
    this.#channel.postMessage("what did I miss?");
  }

  now(): number {
    return this.#memory.now();
  }

  async say(to: Uint8Array, data: Uint8Array): Promise<void> {
    const post = { to: to.slice(), data: data.slice(), at: Math.floor(this.now()) };
    const note = { id: crypto.randomUUID(), post };
    this.#add(note);
    this.#channel.postMessage(note);
  }

  listen(onpost: (post: Post) => void): () => void {
    return this.#memory.listen(onpost);
  }

  close(): void {
    this.#channel.close();
  }

  #add(note: Note): void {
    const start = this.now() - HISTORY;
    for (const [id, { post }] of this.#notes) if (post.at <= start) this.#notes.delete(id);
    if (note.post.at <= start || this.#notes.has(note.id)) return;
    this.#notes.set(note.id, note);
    this.#memory.add(note.post);
  }
}
