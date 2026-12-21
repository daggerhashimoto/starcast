import { sha256, ZERO } from "./crypto";
import type { Mismatch, Round, Tamper } from "./types";

// A scaled-down model with the live one's shape: 48 layers of 2,048 integer rows, but 32 columns
// instead of 2,048. The row sums, commitments and search below are really computed. The live
// contract uses Poseidon2 over real activations; this uses SHA-256 over made-up weights.
export const LAYERS = 48;
export const ROWS = 2048;
const COLS = 32;

function noise(n: number) {
  let t = Math.imul(n ^ 0x6d2b79f5, 0x9e3779b1);
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return (t ^ (t >>> 14)) >>> 0;
}
const int8 = (n: number) => (noise(n) % 255) - 127;
const weight = (layer: number, row: number, col: number) =>
  int8((layer * ROWS + row) * COLS + col);

export interface Trace {
  /** What the model really computes. */
  honest: string[];
  /** What the provider published. Same as `honest` unless it was tampered with. */
  claimed: string[];
  root: string;
  mismatch: Mismatch | null;
}

export async function computeTrace(responseHash: string, tamper: Tamper | null): Promise<Trace> {
  const seed = parseInt(responseHash.slice(0, 7), 16);
  let x = Int8Array.from({ length: COLS }, (_, i) => int8(seed + i));
  const honest: string[] = [];
  const claimed: string[] = [];
  let mismatch: Mismatch | null = null;
  let a = ZERO;
  let b = ZERO;
  for (let layer = 0; layer < LAYERS; layer++) {
    const y = new Int32Array(ROWS);
    for (let row = 0; row < ROWS; row++) {
      let sum = 0;
      for (let col = 0; col < COLS; col++) sum += weight(layer, row, col) * x[col];
      y[row] = sum;
    }
    const digest = await sha256(new Uint8Array(y.buffer));
    a = await sha256(a + layer + digest);
    let theirs = digest;
    if (tamper?.layer === layer) {
      const row = noise(seed + 977) % ROWS;
      const altered = y.slice();
      altered[row] += 500 + (noise(seed + 31) % 9000);
      mismatch = {
        layer,
        row,
        claimed: altered[row],
        computed: y[row],
        terms: Array.from({ length: 4 }, (_, col) => ({ w: weight(layer, row, col), x: x[col] })),
        termCount: COLS,
      };
      theirs = await sha256(new Uint8Array(altered.buffer));
    }
    b = await sha256(b + layer + theirs);
    honest.push(a);
    claimed.push(b);
    x = Int8Array.from({ length: COLS }, (_, i) => {
      let sum = 0;
      for (let row = i; row < ROWS; row += COLS) sum += y[row];
      return sum % 127;
    });
  }
  return { honest, claimed, root: b, mismatch };
}

/** Binary search for the first layer the two sides disagree on. */
export function bisect({ honest, claimed }: Pick<Trace, "honest" | "claimed">) {
  const rounds: Round[] = [];
  let lo = 0;
  let hi = honest.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const agree = honest[mid] === claimed[mid];
    rounds.push({ lo, hi, mid, agree });
    if (agree) lo = mid + 1;
    else hi = mid;
  }
  return { rounds, layer: honest[lo] === claimed[lo] ? null : lo };
}
