/** Work that a device has signed. The contract can ask about it long after the job. */
import { type Cheat, type Engine, type Kept, type Session, WORK, sameBytes } from "./engine.ts";
import { type Time, isPast } from "./time.ts";

/** One message of work. */
export interface Signed {
  readonly from: number;
  readonly input: Uint32Array | Int32Array;
  readonly asked: number;
  readonly until: number;
  /** What the device sent for each position. See `WORK`. */
  readonly works: Uint8Array;
  /** What is left of each position. Null if the device has to do all of it again when somebody asks. */
  kept: readonly Kept[] | null;
  /** How many of the trail's lies the device had been told by then. */
  readonly lies: number;
}

/** All work of one job. */
export class Trail {
  readonly session: Session;
  readonly model: Uint8Array;
  readonly lo: number;
  readonly hi: number;
  /** Nobody but the owner of the device has seen what it signed here, so nobody else can ask about it. */
  readonly isPrivate: boolean;
  /** Dropped positions are in here too. */
  log: Signed[] = [];
  /** What the device was told to do wrong. Whoever asks later has to see the same wrong numbers again. */
  readonly lies: Cheat[] = [];

  constructor(session: Session, model: Uint8Array, lo: number, hi: number, isPrivate: boolean) {
    this.session = session;
    this.model = model;
    this.lo = lo;
    this.hi = hi;
    this.isPrivate = isPrivate;
  }

  /** Numbers that go in for each position: a token, or a row. */
  get width(): number {
    return this.lo === 0 ? 1 : new Uint32Array(this.model.slice(0, 4).buffer)[0];
  }

  /** The messages that led to this work. Null if the device never signed for it. */
  wayTo(engine: Engine, position: number, work: Uint8Array): Signed[] | null {
    // The same position may have been signed many times, for texts that were dropped again.
    const last = this.log.findIndex(({ from, works }) => {
      const at = WORK * (position - from);
      return at >= 0 && at < works.length && sameBytes(engine.digest(works.subarray(at, at + 96)), work);
    });
    return last < 0 ? null : standing(this.log.slice(0, last + 1));
  }

  /** Forgets what nobody can ask about any more and later work does not build on. */
  tidy(time: Time): void {
    const recent = this.log.findIndex(({ until }) => !isPast(time, until));
    const past = recent < 0 ? this.log.length : recent;
    this.log = [...standing(this.log.slice(0, past)), ...this.log.slice(past)];
  }

  isPast(time: Time): boolean {
    return this.log.every(({ until }) => isPast(time, until));
  }

  /** Bytes of memory that it takes. */
  get bytes(): number {
    return this.log.reduce((sum, { input, works, kept }) => {
      const each = kept ? kept[0].opening.length + kept[0].memory.length : 0;
      return sum + input.byteLength + works.length + each * (works.length / WORK);
    }, 0);
  }
}

/** Leaves out messages whose positions were all dropped again later. */
export function standing(log: Signed[]): Signed[] {
  let start = Infinity;
  const kept = [...log].reverse().filter(({ from }) => {
    const stands = from < start;
    start = Math.min(start, from);
    return stands;
  });
  return kept.reverse();
}

/** The first of these messages that a slice has to do again, after `log`, to have a position as it was. Or -1. */
export function firstGap(way: Signed[], log: Signed[], position: number): number {
  const common = way.filter((message, i) => message === log[i]).length;
  // What the slice did after that may have taken the place of some positions.
  const intact = Math.min(...log.slice(common).map(({ from }) => from));
  return way.findIndex((message, i) => i >= common || Math.min(endOf(message), position + 1) > intact);
}

/** The first position after a message. */
const endOf = ({ from, works }: Signed) => from + works.length / WORK;
