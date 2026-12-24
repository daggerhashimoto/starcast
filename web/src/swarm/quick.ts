/**
 * The engine comes in two files that do exactly the same. One runs everywhere. The other one multiplies 16
 * weights at a time, with an instruction that not every browser has and not every processor is quick with.
 */
import type { Engine } from "./engine.ts";

/** A program that does nothing but use this instruction once, on zeros. */
const PROGRAM = Uint8Array.of(
  ...[0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 20, 1, 18, 0],
  ...[65, 0, 253, 15, 65, 0, 253, 15, 65, 0, 253, 15, 253, 147, 2, 26, 11],
);

export const isKnown = (): boolean => WebAssembly.validate(PROGRAM);

/** Bytes in front of every row of weights. The products do not need them. */
const HEAD = 8;

/** Whether the sums are right with the numbers that processors could disagree about: the largest ones. */
export function isExact(engine: Engine): boolean {
  const columns = 100;
  const weights = [-128, -1, 127];
  const rows = weights.flatMap((w) => Array<number>(HEAD + columns).fill(w));
  return [-8192, -8065, -1, 8064, 8191].every((x) => {
    const row = new Uint8Array(new Int16Array(columns).fill(x).buffer);
    const sums = engine.call((e) => e.products!(columns), Uint8Array.of(...row, ...rows));
    return new BigInt64Array(sums.buffer).every((sum, i) => sum === BigInt(columns * x * weights[i]));
  });
}
