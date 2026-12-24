/** The numbers in the rows that a device shows. Section 4 of `docs/SWARM.md`. */
import type { Verdict } from "./engine.ts";

const HASH = 32;
/** Numbers in one part of a group's values. */
const PART = 32;
/** Numbers to show on each side of a wrong one. */
const AROUND = 10;

/** The wrong number and the right ones around it, for the page. `shown` is the right row, if it is about one. */
export function closeUp(model: Uint8Array, verdict: Verdict, shown: Uint8Array | null) {
  const { kind, layer, place, index, said, right } = verdict;
  const numbers = shown ? [...numbersIn(model, kind === "word" ? null : place, shown)] : [];
  const nearFrom = Math.max(0, index - AROUND);
  const near = numbers.slice(nearFrom, index + AROUND + 1);
  return { layer, index, row: numbers.length, said: Number(said), right: Number(right), near, nearFrom };
}

/**
 * Reads what a device showed for an entry of a layer. `place` is the entry's place in the layer's list,
 * or null for the row of a word.
 */
export function numbersIn(model: Uint8Array, place: number | null, shown: Uint8Array): Int16Array | Int32Array {
  const [, , heads, groups, head] = new Uint32Array(model.slice(0, 20).buffer);
  const queries = groups * (1 + Math.ceil(head / PART));
  const last = queries + heads;
  // Every hash of keys and values also covers the position before, whose hash is in front.
  if (place !== null && place < queries) return new Int16Array(shown.slice(HASH).buffer);
  const isScores = place !== null && place > queries && place <= last;
  // The state after attention, and after the layer. Everything else is short.
  const isState = place === null || place === last + 2 || place === last + 5;
  return isScores || isState ? new Int32Array(shown.slice().buffer) : new Int16Array(shown.slice().buffer);
}
