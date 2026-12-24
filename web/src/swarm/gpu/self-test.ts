/**
 * Checks a graphics card with an invented model before a device puts money on its work.
 *
 * A bug of a driver may only show with rows of a certain length. So the invented model has the
 * shape of the real one, and the very same shaders run on both. It has two layers and few words.
 * Or a bug may only show with numbers that no model would give, but a stranger may send them. So
 * the second layer also gets such rows.
 */

import { bytesOf, join } from "../engine.ts";
import { hex } from "../protocol.ts";
import { GpuSlice } from "./slice.ts";
import { shapeOf } from "./shape.ts";

/** Loops of the shaders start over after 256 positions and after 4096 words, so there are more of both. */
const WORDS = 5000;
/** `lo` is the layer where a run starts: layer 0 gets words, and layer 1 rows that only a stranger would send. */
type Run = [lo: number, from: number, count: number, asked: number];
const EIGHT = [0, 1, 2, 3, 4, 5, 6, 7];
const RUNS: Run[] = [
  [0, 0, 32, 0],
  [0, 32, 5, 34],
  [0, 37, 1, 0],
  [0, 38, 1, 39],
  [0, 39, 1, 0],
  [0, 20, 3, 0], // goes back
  ...EIGHT.map((i): Run => [0, 23 + 32 * i, 32, 100]),
  [0, 279, 1, 0],
  [1, 0, 32, 0],
  ...EIGHT.map((i): Run => [1, 32 + i, 1, 0]),
];

/** What `workOf` gives for the models that the swarm runs, as a SHA-256. The tests work it out on the processor. */
const RIGHT: Record<string, string> = {
  "64 8 4 8 172 1024 370728": "230cef17b873cf01e443f03ba0eb8c41b19a4cbd3444e3693c0d6ecfc38a8cc0",
  "576 9 3 64 1536 1024 131072": "9fb2d2e42ed80b890ae485974f07b6da46a82709d0a68ae0c40c2d2e6f53c664",
  "960 15 5 64 2560 1024 131072": "08d134b554ee70f23a19f924698071cf5c5f80f40fb3be86c79680ac3a8ec7e0",
  "1536 16 2 128 4608 1024 92682": "f59f713f2e0bdccc9c248618675601cb5459ada51addaf1dd05a757631fe4ebb",
};

/** Stands in for models that have no number of their own here. */
const SMALL = [64, 5, 8, 4, 8, 172, 512, 1024, 370728];

/** What is right for a model. Only the parts of its config matter that the invented model keeps. */
export const rightFor = ([d, , heads, groups, head, ff, , positions, ms]: number[]): string | undefined =>
  RIGHT[[d, heads, groups, head, ff, positions, ms].join(" ")];

/** Numbers that look like chance and are the same everywhere (xorshift32). */
function chance(): (length: number) => Uint32Array {
  let last = 1;
  return (length) => {
    const numbers = new Uint32Array(length);
    let x = last; // a variable of its own makes this ten times faster in Chrome
    for (let i = 0; i < length; i++) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      numbers[i] = x;
    }
    last = x;
    return numbers;
  };
}

/** An invented model in the shape of a real one, a conversation with it, and the key of a device. */
export function invent(config: number[]) {
  const [d, , heads, groups, head, ff, , positions, ms] = config;
  const { inner, grouped } = shapeOf(config);
  const next = chance();

  /** The shifts are chosen so that few numbers are cut off or become 0. */
  const rows = (count: number, columns: number, shift: (row: number) => number) => {
    const width = 2 + columns / 4;
    const numbers = next(count * width);
    for (let row = 0; row < count; row++) {
      numbers[row * width] >>>= 6;
      numbers[row * width + 1] = shift(row);
    }
    return bytesOf(numbers);
  };
  const norm = () => bytesOf(next(1 + d).map((x, i) => (i === 0 ? 12 : (x & 0x3fff) - 0x2000)));

  // Every word has a twin. Half of them have the same scores, and the others almost the same.
  const twins = rows(WORDS / 2, d, (word) => 17 + (word % 2));
  const table = join(twins, twins);
  for (let word = 0; word < WORDS / 2; word += 2) table[word * (8 + d)] ^= 1;
  const angles = Int16Array.from(next(positions * head), (x) => (x & 0x7fff) - 0x4000);
  const layer = join(
    norm(),
    norm(),
    rows(inner + grouped, d, (row) => 36 + (Math.floor(row / head) % 6)),
    rows(grouped, d, () => 35),
    rows(d, inner, () => 34),
    rows(2 * ff, d, (row) => 34 + (row % 7)),
    rows(d, ff, (row) => (row % 64 === 0 ? 40 : 48)), // real models have some very large numbers here too
  );

  const words = (count: number) => next(count).map((x) => x % WORDS);
  /** Every fourth row only has the two ends of what fits 32 bits. The others are of all sizes. */
  const strange = (from: number, count: number) =>
    Int32Array.from(next(count * d), (x, i) => {
      const t = from + Math.floor(i / d);
      return t % 4 === 3 ? 0x7fffffff + (x & 1) : x >> (t % 32);
    });
  return {
    config: [d, 2, heads, groups, head, ff, WORDS, positions, ms],
    sections: [table, table, bytesOf(angles), norm(), layer, layer],
    runs: RUNS.map(([lo, from, count, asked]) => ({ lo, from, input: lo === 0 ? words(count) : strange(from, count), asked })),
    key: bytesOf(next(8)),
  };
}

/** The hash of everything that two slices say, the whole model and its second layer. */
async function workOf(device: GPUDevice, model: number[]): Promise<string> {
  const { config, sections, runs, key } = invent(model);
  const manifest = { name: "Self-test", id: "", config, chunk: 0, roots: sections.map((_, i) => `self-test ${i}`) };
  const slices: GpuSlice[] = [];
  try {
    for (const lo of [0, 1]) slices.push(await GpuSlice.create(device, manifest, lo, 2, async (index) => sections[index], key));
    const works: Promise<Uint8Array>[] = [];
    for (const { lo, from, input, asked } of runs) works.push((await slices[lo].run(from, input, asked)).works);
    return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", join(...(await Promise.all(works))))));
  } finally {
    for (const slice of slices) slice.close();
  }
}

/**
 * Whether a graphics card works without a mistake. `config` is the one of the model that it shall
 * run. The compiled shaders are kept for the slices that come after this.
 */
export async function selfTest(device: GPUDevice, config: number[] = SMALL): Promise<boolean> {
  try {
    const model = rightFor(config) ? config : SMALL;
    if ((await workOf(device, model)) === rightFor(model)) return true;
    console.warn("This graphics card makes mistakes, so the processor does its work.");
  } catch (error) {
    console.warn("This graphics card does not work, so the processor does its work.", error);
  }
  return false;
}
