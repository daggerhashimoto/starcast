/** Two devices got different results from the same input. This finds out who is wrong. */
import { type Verdict, accusation, join, judged, sameBytes, sumIn } from "./engine.ts";
import type { Member, Seat, Terms } from "./member.ts";

/** A device that was wrong, and the case that proves it to the contract. */
export interface Caught {
  liar: Member;
  finder: Member;
  verdict: Verdict;
  evidence: Uint8Array;
  /** The finder's bytes for the row with the wrong number, if a number in a row was wrong. */
  row: Uint8Array | null;
}

export interface Settled {
  /** Devices to go on without. */
  wrong: Seat[];
  /** Those of them that can be proven wrong. */
  caught: Caught[];
  /** Some of the others could be proven wrong by whoever does the work again. */
  isOpen: boolean;
}

/** A device that showed what it signed, and is still in the running. */
interface Side {
  seat: Seat;
  opening: Uint8Array;
  shown?: Uint8Array;
}

/** The row behind the first hash that differs. `null` if the difference is not in a row. */
interface Target {
  layer: number;
  place: number;
  /** Where its hash stands in the opening. */
  at: number;
}

/** The place of `base` in an opening, after `in` and `out`. The lists of all layers follow. */
const BASE = 2;

export async function settle(terms: Terms, position: number, a: Seat, b: Seat): Promise<Settled> {
  const opened = await Promise.all([a, b].map((seat) => open(terms, position, seat)));
  if (opened.some((side) => side === null)) return withoutProof(a, b, opened);
  const sides = opened as Side[];
  // Nobody signs a sum, so the contract does not care about a wrong one.
  const odd = sides.filter((side) => !sameBytes(sumOf(terms, side), sumIn(side.seat.works[position])));
  if (odd.length > 0) return { wrong: odd.map(({ seat }) => seat), caught: [], isOpen: false };
  const target = firstDifference(a, sides[0].opening, sides[1].opening);
  if (target) {
    const shown = await Promise.all(sides.map((side) => show(terms, position, side, target)));
    if (shown.some((side) => side === null)) return withoutProof(a, b, shown);
  }
  const cases = await Promise.all([
    convict(terms, position, sides[0], sides[1]),
    convict(terms, position, sides[1], sides[0]),
  ]);
  const caught = cases.filter((found) => found !== null);
  // If no case holds, one of them kept the other from being caught. Neither can be trusted.
  if (caught.length === 0) return { wrong: [a, b], caught, isOpen: true };
  return { wrong: [a, b].filter((_, i) => cases[i]), caught, isOpen: false };
}

/** Whoever does not show what it signed has to go. The contract can still make it show its work. */
function withoutProof(a: Seat, b: Seat, sides: (Side | null)[]): Settled {
  return { wrong: [a, b].filter((_, i) => sides[i] === null), caught: [], isOpen: true };
}

/** Asks for the bytes behind a work hash. `null` if they are not the ones that were signed. */
async function open(terms: Terms, position: number, seat: Seat): Promise<Side | null> {
  const work = seat.hashes[position];
  const opening = await seat.member.ask("open", { job: seat.job, position }).catch(() => null);
  const { engine, model } = terms;
  if (!opening || !engine.isOpening(model, seat.lo, seat.hi, seat.member.key, work, opening)) return null;
  return { seat, opening };
}

/** What the sum has to be: the hash of `base` and of the hash of every layer's list. */
function sumOf({ engine }: Terms, { seat, opening }: Side): Uint8Array {
  const [base, lists] = [opening.subarray(32 * BASE, 32 * BASE + 32), opening.subarray(32 * BASE + 32)];
  const layers = seat.hi - seat.lo;
  const bytes = lists.length / layers;
  const hashes = Array.from({ length: layers }, (_, i) => engine.digest(lists.subarray(bytes * i, bytes * (i + 1))));
  return engine.digest(join(base, ...hashes));
}

function firstDifference(seat: Seat, ours: Uint8Array, theirs: Uint8Array): Target | null {
  const count = ours.length / 32;
  const hash = (bytes: Uint8Array, i: number) => bytes.subarray(32 * i, 32 * i + 32);
  const entries = (count - BASE - 1) / (seat.hi - seat.lo);
  for (let at = BASE; at < count; at++) {
    if (sameBytes(hash(ours, at), hash(theirs, at))) continue;
    // The row of a word counts as one more entry of layer 0. Other rows were already shown by the slice before.
    if (at === BASE) return seat.lo === 0 ? { layer: 0, place: entries, at } : null;
    const n = at - BASE - 1;
    return { layer: seat.lo + Math.floor(n / entries), place: n % entries, at };
  }
  return null;
}

/** Asks for the row behind a hash. `null` if it is not the one that was signed. */
async function show(
  { engine, model }: Terms,
  position: number,
  side: Side,
  { layer, place, at }: Target,
): Promise<Side | null> {
  const { seat, opening } = side;
  try {
    const shown = await seat.member.ask("show", { job: seat.job, position, layer, place });
    const hash = at === BASE ? engine.digest(shown) : engine.entryHash(model, place, shown);
    if (!sameBytes(hash, opening.subarray(32 * at, 32 * at + 32))) return null;
    side.shown = shown;
    return side;
  } catch {
    return null;
  }
}

/** Has one device build the case against the other. `null` if there is none. */
async function convict(terms: Terms, position: number, liar: Side, finder: Side): Promise<Caught | null> {
  const { engine, session } = terms;
  const { statement, hashes, member } = liar.seat;
  const body = accusation(statement!, hashes.slice(position), liar.opening, liar.shown);
  try {
    const answer = await finder.seat.member.ask("accuse", { job: finder.seat.job, position }, body);
    const { evidence } = judged(answer);
    // Nobody's word counts here. The case has to hold by itself, exactly as it will in the contract.
    const verdict = engine.look(session.network, session.contract, evidence);
    if (!verdict.guilty || !sameBytes(verdict.device, member.key)) return null;
    return { liar: member, finder: finder.seat.member, verdict, evidence, row: finder.shown ?? null };
  } catch {
    return null;
  }
}
