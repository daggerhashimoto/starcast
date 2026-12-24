/** Writes an answer, word by word. */
import { type Guesser, matching } from "./guess.ts";
import type { Line } from "./line.ts";

export interface Writing {
  /** The tokens of the conversation so far. */
  prompt: readonly number[];
  /** Tokens that end the answer. */
  stops: ReadonlySet<number>;
  /** The most tokens to write. */
  most: number;
  /** What another line has written of this answer already. */
  words?: readonly number[];
  line: Line;
  /** Saves trips to the devices. The answer is the same without it. */
  guesser?: Guesser;
  /**
   * Called when the answer changes. The first `same` tokens are the same as before. Can return how many
   * tokens are enough: then the answer ends, and only these are kept.
   */
  onchange?(words: readonly number[], same: number): unknown;
  /** Ends the answer early. */
  signal?: AbortSignal;
}

/**
 * Returns the answer once the devices have signed for their work and all of them agree.
 *
 * Every step asks for the whole answer again. The line only runs what is new, or what turned out to be
 * wrong: then the answer changes from there on.
 */
export async function write(writing: Writing): Promise<number[]> {
  const { prompt, stops, most, line, guesser, onchange, signal } = writing;
  let words = [...(writing.words ?? [])];
  let enough: number | null = null;
  guesser?.follow([...prompt, ...words]);
  // At first, the devices have to read everything. No guess can be ready so soon.
  for (let isFirst = true; ; isFirst = false) {
    const isWhole = enough !== null || words.length >= most || stops.has(words.at(-1) ?? -1);
    const isDone = words.length > 0 && (isWhole || signal?.aborted);
    const helper = isFirst || isDone ? undefined : guesser;
    const guesses = (await helper?.guess([...prompt, ...words]))?.slice(0, most - words.length - 1) ?? [];
    const text = isDone ? words.slice(0, -1) : [...words, ...guesses];
    const tokens = [...prompt, ...text];
    const asked = prompt.length - 1;
    const [start, worked] = [performance.now(), line.worked];
    const picks = isDone ? await line.confirm(tokens, asked) : await line.read(tokens, asked);

    const right = matching(text, picks);
    // If less is right now, somebody lied before.
    if (right >= words.length) {
      const [ms, work] = [performance.now() - start, line.worked - worked];
      helper?.learn({ guesses: guesses.length, right: right - words.length, ms, work });
    }
    const next = picks.slice(0, right + 1);
    const end = next.findIndex((token) => stops.has(token));
    if (end >= 0) next.length = end + 1;
    const same = matching(words, next);
    if (isDone && same === words.length) break;
    words = next;
    const told = await onchange?.(words, same);
    enough = typeof told === "number" ? told : null;
  }
  // Only now is it sure that no device lied about the words that made it end.
  if (enough === null || enough >= words.length) return words;
  words = words.slice(0, enough);
  await onchange?.(words, enough);
  return words;
}
