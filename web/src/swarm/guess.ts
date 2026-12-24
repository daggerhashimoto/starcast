/**
 * Guesses how an answer goes on, so that several words share one trip to the devices and back.
 *
 * A small model writes ahead, and words that came before are copied. The devices run all guesses at once,
 * and what the big model says shows how many were right. So the answer is always its own, and a wrong guess
 * only costs work.
 *
 * It learns from every trip how often a guess is right and what it costs, and only makes those that pay
 * off. If the devices are close, there are none.
 */
import { later } from "./later.ts";
import type { Line } from "./line.ts";

/** The most guesses in a trip. With the word before them, they fill one message. */
const MOST = 15;
/** How often the small model is right, and its time for a word in ms, until that is known. */
const HITS = 0.7;
const PACE = 30;
/** A small model is worth its download if a word takes this share of the time with it. */
const WORTH = 0.8;
/** The small model writes on until its next word is needed this rarely. */
const RARE = 0.1;
/** How often a copied word is right, by how many words in front of it are the same. */
const COPIED = [0, 0.2, 0.4, 0.5, 0.5, 0.55, 0.6, 0.8, 0.85, 0.9, 0.95];

/** What the small model runs on. It has the same words as the big one. */
export type Small = Pick<Line, "read">;

/** How a trip went. */
export interface Trip {
  /** How many guesses went along, and how many of them were right. */
  guesses: number;
  right: number;
  /** How long it took, and how much of that the devices worked, in ms. The rest was the way. */
  ms: number;
  work: number;
}

/**
 * What a word takes if a small model guesses, in ms: `way` is that of a trip, `work` what the devices need
 * for a word.
 */
export function withGuesses(way: number, work: number): number {
  let [best, words] = [Infinity, 0];
  for (let guesses = 0, chance = 1; guesses <= MOST; guesses++, chance *= HITS) {
    words += chance;
    best = Math.min(best, (way + work * (1 + guesses)) / words);
  }
  return best;
}

export class Guesser {
  small: Small | null;
  /** The text, and what the small model wrote after it. */
  #text: number[] = [];
  /** How much of this the small model has read, and how long it should get. */
  #read = 0;
  #goal = 0;
  /** When the small model began with what it does now, and how long that should take, in ms. */
  #job: { start: number; ms: number } | null = null;
  #news = later();

  #hits = HITS;
  #pace = PACE;
  /** What a word costs the devices, and how long a trip is on the way, in ms. Null before the first trip. */
  #cost: number | null = null;
  #way = 0;
  /** Words that come back in a ms. */
  #rate = 0;
  /** Whether the newest guesses are copies, and how long it took to make them, in ms. */
  #copied = false;
  #waited = 0;

  constructor(small: Small | null = null) {
    this.small = small;
  }

  /** The devices are so far away that a small model would save a good part of the time. */
  get isFar(): boolean {
    return this.#cost !== null && withGuesses(this.#way, this.#cost) < WORTH * (this.#way + this.#cost);
  }

  /** The devices start to read this text. The small model reads it too. */
  follow(tokens: readonly number[]): void {
    const same = matching(tokens, this.#text);
    if (same < tokens.length) this.#text = [...tokens];
    this.#read = Math.min(this.#read, same);
    const ahead = Math.floor(Math.log(RARE) / Math.log(this.#hits));
    this.#goal = this.#hits > this.#price() ? tokens.length + Math.min(ahead, 2 * MOST) : 0;
    if (!this.#job) void this.#write();
  }

  /** What probably comes after `tokens`. */
  async guess(tokens: readonly number[]): Promise<number[]> {
    this.follow(tokens);
    // The first trip shows how far away the devices are.
    if (this.#cost === null) return [];
    const start = performance.now();
    const text = [...tokens];
    const { from, match } = before(tokens);
    const copies = (more: number) => COPIED[Math.min(match + more, COPIED.length - 1)];
    this.#copied = !this.small || copies(0) > this.#hits;
    let chance = 1;
    for (let i = 0; i < MOST; i++) {
      chance *= this.#copied ? copies(i) : this.#hits;
      // A guess has to be worth more than the words that would come back in the same time without it.
      const isWorth = (wait: number) => chance > this.#price(wait);
      while (!this.#copied && text.length === this.#text.length && isWorth(this.#left())) await this.#next();
      const token = this.#copied ? text[from + i] : this.#text[text.length];
      if (token === undefined || !isWorth(0)) break;
      text.push(token);
    }
    this.#waited = performance.now() - start;
    return text.slice(tokens.length);
  }

  learn({ guesses, right, ms, work }: Trip): void {
    // The devices had done all of this before.
    if (work === 0) return;
    const cost = work / (guesses + 1);
    const way = Math.max(0, ms - work);
    const rate = (right + 1) / (ms + this.#waited);
    if (this.#cost === null) [this.#cost, this.#way, this.#rate] = [cost, way, rate];
    this.#cost = mix(this.#cost, cost);
    this.#way = mix(this.#way, way);
    this.#rate = mix(this.#rate, rate);
    // Without guesses, it slowly forgets that they were bad.
    if (guesses === 0) this.#hits = mix(this.#hits, HITS, 0.01);
    else if (!this.#copied) {
      for (let i = 0; i < Math.min(guesses, right + 1); i++) this.#hits = mix(this.#hits, i < right ? 0.98 : 0.02, 0.1);
    }
  }

  /** How many words come back in the time that one more guess takes, if it has to be waited for `wait` ms. */
  #price(wait = 0): number {
    return this.#rate * ((this.#cost ?? 0) + wait);
  }

  // ------------------------------------------------------------------ the small model

  /** Until the small model has its next word, in ms. If it is late, nobody knows. */
  #left(): number {
    if (!this.#job) return Infinity;
    const left = this.#job.start + this.#job.ms - performance.now();
    return left > -this.#job.ms ? Math.max(0, left) : Infinity;
  }

  /** Waits for the small model's next word, but not much longer than it should take. */
  async #next(): Promise<void> {
    const late = later();
    const timer = setTimeout(late.resolve, 2 * this.#left() + 1);
    await Promise.race([this.#news.promise, late.promise]);
    clearTimeout(timer);
  }

  /** Has the small model read what is new, and write on. */
  async #write(): Promise<void> {
    while (this.small && this.#text.length < this.#goal) {
      const text = [...this.#text];
      const fresh = text.length - this.#read;
      const start = performance.now();
      this.#job = { start, ms: fresh * this.#pace };
      try {
        const [token] = await this.small.read(text, text.length - 1);
        if (fresh === 1) this.#pace = mix(this.#pace, performance.now() - start);
        // In the meantime, the big model may have said something else.
        this.#read = matching(text, this.#text);
        if (this.#read === text.length && this.#text.length === text.length) this.#text.push(token);
      } catch {
        // The device that ran it is gone.
        this.small = null;
      }
      this.#job = null;
      this.#news.resolve();
      this.#news = later();
    }
  }
}

/** Where the text went on after the last place that ends like it, and how many words are the same there. */
function before(tokens: readonly number[]): { from: number; match: number } {
  const best = { from: tokens.length, match: 0 };
  for (let end = tokens.length - 1; end > 0; end--) {
    let match = 0;
    while (match < COPIED.length && match < end && tokens[end - 1 - match] === tokens[tokens.length - 1 - match]) match++;
    if (match > best.match) [best.from, best.match] = [end, match];
  }
  return best;
}

/** Old experience, and a little of the new one. */
const mix = (old: number, now: number, share = 0.2) => (1 - share) * old + share * now;

/** How many tokens two lists have in common from the start. */
export function matching(a: readonly number[], b: readonly number[]): number {
  let count = 0;
  while (count < a.length && count < b.length && a[count] === b[count]) count++;
  return count;
}
