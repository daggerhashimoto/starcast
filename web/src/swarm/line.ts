/**
 * A line of devices that runs a whole model, slice by slice.
 *
 * Every stage of the line is one slice. Several devices can run it at the same time: the first result
 * is used, so a slow or vanished device costs nothing, and all of them sign what they got. When two
 * devices disagree, `settle` finds out which one was wrong, and the line goes on without it from the
 * last word that was right.
 */
import { type Caught, settle } from "./dispute.ts";
import { sameBytes, u32 } from "./engine.ts";
import type { Matter } from "./judge.ts";
import { later } from "./later.ts";
import { type Input, Lost, type Member, type Passed, Seat, type Terms } from "./member.ts";

/** Positions that travel together when there is a lot to read. */
const TOGETHER = 16;
/**
 * So many of these are under way to a device that catches up. It wants to be paid for its first ones
 * before it has done them all.
 */
const AHEAD = 8;
const ZERO = new Uint8Array(32);
/** How long an answer waits for a second device to sign for it, in milliseconds. */
const PATIENCE = 10_000;

/** One position of a stage. */
interface Place {
  readonly input: Input;
  /** Hash of what went in. */
  readonly into: Uint8Array;
  /** Whether a next token was wanted here. */
  readonly asked: boolean;
  /** The device whose result was used, and the hash of it. */
  by: Seat | null;
  out: Uint8Array;
  /** What each device did: `in`, `out` and the sum. */
  signed: { seat: Seat; work: Uint8Array }[];
}

export interface Stage {
  readonly lo: number;
  readonly hi: number;
  /** Devices that work, and devices that still load their layers, in the order in which they were hired. */
  seats: Seat[];
  coming: Seat[];
}

/** Two devices signed different results, and nobody knows yet who is wrong. */
export interface Doubt {
  position: number;
  /** Whose result was used, and who did the same work. */
  ran: Seat;
  checked: Seat;
}

export interface LineEvents {
  /** Rows go from one device to the next. `null` is the person who asks. */
  light?(position: number, from: Member | null, to: Member | null, rows: Input): void;
  /** A second device got the same result. */
  checked?(position: number, by: Seat, of: Seat): void;
  /** A device signed for some more positions. */
  signed?(seat: Seat, positions: number): void;
  /** The line goes on without a device: it is gone or refuses, or it was wrong. */
  out?(member: Member, why: "gone" | "wrong", caught: Caught | null): void;
  /** Null once it is clear who was wrong. After `unsolved`, somebody else has to find that out. */
  doubted?(doubt: Doubt | null): void;
  /** Devices signed different results, and somebody who was wrong got away without a proof. */
  unsolved?(matter: Matter): void;
  /** Somebody came, left or loaded something. */
  changed?(): void;
}

/** What was under way is worthless. */
class Broken extends Error {}

class Track implements Stage {
  readonly lo: number;
  readonly hi: number;
  seats: Seat[] = [];
  coming: Seat[] = [];
  places: Place[] = [];
  /** Two devices disagree, and it is not clear yet who is wrong. */
  dispute = false;

  constructor(lo: number, hi: number) {
    this.lo = lo;
    this.hi = hi;
  }
}

export class Line {
  readonly terms: Terms;
  readonly #stages: readonly Track[];
  readonly #events: LineEvents;
  /** Every device that ever had a place here, also those that are out. */
  readonly seats: Seat[] = [];
  /** How long the devices worked on what was used, one stage after the other, in ms. */
  worked = 0;
  /** What went through all stages, and the next token after each position, where it was asked for. */
  #tokens: number[] = [];
  #picks: (number | undefined)[] = [];
  /** Fails when something under way turns out to be wrong. */
  #broken = later<never>();
  /** Resolves when somebody came, left, signed or was judged. */
  #news = later();
  #closed = false;

  /** `cuts` are the layers at which the model is cut, with 0 first and the number of layers last. */
  constructor(terms: Terms, cuts: readonly number[], events: LineEvents = {}) {
    this.terms = terms;
    this.#events = events;
    this.#stages = cuts.slice(1).map((hi, i) => new Track(cuts[i], hi));
  }

  get stages(): readonly Stage[] {
    return this.#stages;
  }

  /** Whether somebody can work on every stage right now. */
  get complete(): boolean {
    return this.#stages.every(({ seats }) => seats.length > 0);
  }

  /** Gives a device a place. It loads its layers, catches up and then works along. */
  async add(stage: Stage, member: Member): Promise<void> {
    const track = stage as Track;
    const changed = () => this.#events.changed?.();
    const seat = new Seat(this.terms, member, stage.lo, stage.hi, changed);
    track.coming.push(seat);
    this.seats.push(seat);
    changed();
    try {
      await seat.ready;
      await this.#catchUp(track, seat);
    } finally {
      track.coming = track.coming.filter((other) => other !== seat);
      changed();
      this.#tell();
    }
  }

  /** Goes on without a device. If it was wrong, its signatures count for nothing, even if it left before. */
  drop({ id }: Member, wrong = false): void {
    const others = (seat: Seat) => seat.member.id !== id;
    for (const track of this.#stages) {
      for (const seat of [...track.seats, ...track.coming]) if (!others(seat)) seat.leave();
      track.seats = track.seats.filter(others);
      track.coming = track.coming.filter(others);
      if (wrong) for (const place of track.places) place.signed = place.signed.filter(({ seat }) => others(seat));
      this.#review(track);
    }
    this.#events.changed?.();
    this.#tell();
  }

  /**
   * Reads a conversation and returns the next token after every position from `asked` on. What the line
   * has read before is not read again. Waits as long as a stage has nobody.
   *
   * What comes back is not final: if a device turns out to be wrong, the next `read` returns something
   * else from there on.
   */
  async read(tokens: readonly number[], asked: number): Promise<number[]> {
    for (;;) {
      await this.#ready();
      let from = 0;
      while (from < this.#tokens.length && this.#tokens[from] === tokens[from]) from++;
      for (let t = from - 1; t >= asked; t--) if (this.#picks[t] === undefined) from = t;
      if (from >= tokens.length) return this.#picks.slice(asked, tokens.length) as number[];
      this.#forget(from);
      try {
        await this.#pass(tokens.slice(from), from, asked);
      } catch (error) {
        if (!(error instanceof Broken)) throw error;
      }
    }
  }

  /**
   * Like `read`, but waits until the results have been signed for and nobody disagrees. A second device
   * should have signed too, if there is one. If it is far behind, it is not waited for: it goes on
   * checking, and what it finds is still reported.
   */
  async confirm(tokens: readonly number[], asked: number): Promise<number[]> {
    for (;;) {
      const picks = await this.read(tokens, asked);
      const patience = later();
      const timer = setTimeout(patience.resolve, PATIENCE);
      let isPatient = true;
      void patience.promise.then(() => (isPatient = false));
      while (!this.#closed && !this.#isSettled(isPatient)) await Promise.race([this.#news.promise, patience.promise]);
      clearTimeout(timer);
      if (this.#closed) throw new Error("This line has been closed.");
      if (this.#tokens.length >= tokens.length) return picks;
    }
  }

  /** Whether every position has the signature of a device, or of two if there are two, and nobody disagrees. */
  #isSettled(wantsTwo: boolean): boolean {
    return this.#stages.every(({ dispute, places, seats }) => {
      const wanted = wantsTwo && seats.length > 1 ? 2 : 1;
      return !dispute && places.every(({ signed }) => signed.length >= wanted);
    });
  }

  #tell(): void {
    this.#news.resolve();
    this.#news = later();
  }

  close(): void {
    this.#closed = true;
    for (const track of this.#stages) {
      for (const seat of [...track.seats, ...track.coming]) seat.leave();
      track.seats = [];
      track.coming = [];
    }
    this.#broken.reject(new Broken());
    this.#tell();
  }

  /** Waits until no dispute is open and every stage has somebody. */
  async #ready(): Promise<void> {
    while (!this.#closed) {
      if (this.complete && this.#stages.every(({ dispute }) => !dispute)) return;
      await this.#news.promise;
    }
    throw new Error("This line has been closed.");
  }

  /** Sends tokens through the line, many at a time if there are many. */
  async #pass(tokens: number[], from: number, asked: number): Promise<void> {
    const flows: Promise<void>[] = [];
    const most = this.#stages.length + 1;
    const broken = this.#broken.promise;
    const passed: (Promise<unknown> | undefined)[] = [];
    for (let at = 0; at < tokens.length; at += TOGETHER) {
      if (flows.length >= most) await flows[flows.length - most];
      const flow = this.#flow(tokens.slice(at, at + TOGETHER), from + at, asked, broken, passed);
      flow.catch(() => undefined);
      flows.push(flow);
    }
    await Promise.all(flows);
  }

  /** Takes some tokens through all stages. `passed` tells for every stage when the ones before are through it. */
  async #flow(
    tokens: number[],
    from: number,
    asked: number,
    broken: Promise<never>,
    passed: (Promise<unknown> | undefined)[],
  ): Promise<void> {
    const { engine } = this.terms;
    const count = tokens.length;
    let input: Input = Uint32Array.from(tokens);
    let hashes = tokens.map((token) => engine.digest(u32(token)));
    let last: Seat | null = null;
    for (const [i, track] of this.#stages.entries()) {
      const width = input.length / count;
      const places = hashes.map((into, i): Place => {
        const own = input.subarray(i * width, (i + 1) * width);
        return { input: own, into, asked: from + i >= asked, by: null, out: ZERO, signed: [] };
      });
      if (track.places.length !== from) throw new Error("Positions got out of order.");
      track.places.push(...places);
      this.#events.light?.(from, last?.member ?? null, track.seats[0]?.member ?? null, input);
      const found = this.#fastest(track, places, from, input, asked);
      found.catch(() => undefined);
      // A device that has just come can be quicker than the one that has the tokens before.
      const inTurn = Promise.resolve(passed[i]).then(() => found);
      passed[i] = inTurn;
      const { seat, rows, outs, spent }: Passed & { seat: Seat } = await Promise.race([inTurn, broken]);
      this.worked += spent;
      places.forEach((place, i) => {
        place.by = seat;
        place.out = outs[i];
      });
      this.#review(track, from, from + count);
      input = rows;
      hashes = outs;
      last = seat;
    }
    this.#events.light?.(from, last?.member ?? null, null, input);
    this.#tokens.push(...tokens);
    const quiet = Math.min(Math.max(asked - from, 0), count);
    this.#picks.push(...new Array<undefined>(quiet).fill(undefined), ...input);
  }

  /** Has every device of a stage run the same positions, and returns the first result. */
  async #fastest(track: Track, places: Place[], from: number, input: Input, asked: number) {
    const runs = track.seats.map((seat) => {
      const { passed } = this.#run(track, seat, places, from, input, asked);
      return passed.then((passed) => ({ ...passed, seat }));
    });
    try {
      return await Promise.any(runs);
    } catch {
      this.#break(from);
      throw new Broken();
    }
  }

  /** Has one device run some positions, and takes down what it signs for them. `noted` never fails. */
  #run(track: Track, seat: Seat, places: Place[], from: number, input: Input, asked: number) {
    const into = places.map(({ into }) => into);
    const { passed, signed } = seat.run(from, input, into, asked);
    const noted = signed.then(
      (works) => this.#note(track, seat, places, from, works),
      (error: unknown) => {
        if (!isHere(track, seat)) return;
        const isGone = error instanceof Lost;
        console.debug(`${seat.member} failed at layers ${track.lo} to ${track.hi}:`, error);
        this.drop(seat.member, !isGone);
        this.#events.out?.(seat.member, isGone ? "gone" : "wrong", null);
      },
    );
    return { passed, noted };
  }

  /** Lets a device that just came run what its stage has run so far. Once it has got all of it, it works along. */
  async #catchUp(track: Track, seat: Seat): Promise<void> {
    const done: Place[] = [];
    const runs: Promise<void>[] = [];
    while (track.coming.includes(seat)) {
      // The stage goes on in the meantime, or goes back.
      const { places } = track;
      const back = done.findIndex((place, i) => places[i] !== place);
      if (back >= 0) done.length = back;
      const from = done.length;
      if (from === places.length) {
        track.coming = track.coming.filter((other) => other !== seat);
        track.seats = [...track.seats, seat].sort((a, b) => a.job - b.job);
        return;
      }
      const { part, input, asked } = together(track, from);
      const { passed, noted } = this.#run(track, seat, part, from, input, asked);
      passed.catch(() => undefined);
      done.push(...part);
      runs.push(noted);
      if (runs.length >= AHEAD) await runs[runs.length - AHEAD];
    }
  }

  /** Takes down what a device signed, and compares it with what the others did. */
  #note(track: Track, seat: Seat, places: Place[], from: number, works: Uint8Array[]): void {
    if (!isHere(track, seat)) return;
    for (const [i, place] of places.entries()) {
      // Guesses that were wrong have been dropped by now.
      if (track.places[from + i] !== place) break;
      const other = place.signed[0];
      place.signed.push({ seat, work: works[i] });
      if (other && sameBytes(other.work, works[i])) {
        this.#events.checked?.(from + i, seat, other.seat);
      }
    }
    this.#events.signed?.(seat, places.length);
    this.#review(track, from, from + places.length);
    this.#tell();
  }

  /** Looks for positions where two devices disagree, or where nobody signs for what was passed on. */
  #review(track: Track, from = 0, to = Infinity): void {
    if (track.dispute || this.#closed) return;
    for (let t = from; t < Math.min(to, track.places.length); t++) {
      const { signed, by, out } = track.places[t];
      const other = signed.find(({ work }) => !sameBytes(work, signed[0].work));
      if (other) return this.#settle(track, t, signed[0].seat, other.seat);
      if (!by || signed.some(({ work }) => sameBytes(work.subarray(32, 64), out))) continue;
      const isOpen = track.seats.some((seat) => signed.every((other) => other.seat !== seat));
      if (!isOpen) return this.#break(t);
    }
  }

  /** Two devices disagree. Nothing new starts until it is clear who was wrong. */
  #settle(track: Track, position: number, a: Seat, b: Seat): void {
    track.dispute = true;
    const [ran, checked] = track.places[position].by === b ? [b, a] : [a, b];
    this.#events.doubted?.({ position, ran, checked });
    const matter = this.#matter(track, position, a, b);
    void settle(this.terms, position, a, b).then(({ wrong, caught, isOpen }) => {
      track.dispute = false;
      for (const { member } of wrong) {
        this.drop(member, true);
        this.#events.out?.(member, "wrong", caught.find(({ liar }) => liar === member) ?? null);
      }
      const suspects = matter.suspects.filter(({ id }) => !caught.some(({ liar }) => liar.id === id));
      if (isOpen) this.#events.unsolved?.({ ...matter, suspects });
      else this.#events.doubted?.(null);
      this.#review(track);
      this.#tell();
    });
  }

  /** Everything that it takes to find out later who was wrong. */
  #matter(track: Track, position: number, ...seats: Seat[]): Matter {
    const messages: Matter["messages"] = [];
    for (let from = 0; from <= position; ) {
      const { part, input, asked } = together(track, from);
      messages.push({ from, input, asked });
      from += part.length;
    }
    const suspects = seats.map((seat) => ({
      id: seat.member.id,
      key: seat.member.key,
      statement: seat.statement!,
      works: seat.hashes,
    }));
    const { lo, hi } = track;
    return { model: this.terms.model, lo, hi, position, messages, suspects };
  }

  /** Everything from this position on has to be done again. */
  #break(position: number): void {
    const { reject } = this.#broken;
    this.#broken = later<never>();
    this.#forget(position);
    reject(new Broken());
  }

  #forget(from: number): void {
    for (const list of [this.#tokens, this.#picks, ...this.#stages.map(({ places }) => places)]) {
      list.length = Math.min(list.length, from);
    }
  }
}

/** Positions from `from` on that can be done together, and what goes into them. */
function together({ lo, places }: Track, from: number): { part: Place[]; input: Input; asked: number } {
  const { asked, input } = places[from];
  let to = from + 1;
  while (to < places.length && to < from + TOGETHER && places[to].asked === asked) to++;
  const part = places.slice(from, to);
  const all = lo === 0 ? new Uint32Array(part.length) : new Int32Array(input.length * part.length);
  part.forEach((place, i) => all.set(place.input, i * input.length));
  return { part, input: all, asked: asked ? from : to };
}

/** Whether a device still has its place, also if it is catching up. */
const isHere = ({ seats, coming }: Stage, seat: Seat) => seats.includes(seat) || coming.includes(seat);
