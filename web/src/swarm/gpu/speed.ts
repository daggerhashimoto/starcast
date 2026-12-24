/** Measures how fast a graphics card is, with an invented model in the shape of a real one. */

import { LAYERS } from "../parts.ts";
import { invent } from "./self-test.ts";
import { shapeOf } from "./shape.ts";
import { GpuSlice } from "./slice.ts";
import { sizeOf } from "./weights.ts";

/** In a conversation the word goes round, so a graphics card has a break before each one, and dozes off. In ms. */
const BREAK = 10;
/** How long it measures, in ms. */
const TIME = 300;
/** The difference between two slices has to be easy to see: about so many weights, but not too many layers. */
const WEIGHTS = 5e7;
const MOST = 8;

export interface Speed {
  /** Million weights per second. */
  speed: number;
  /** What every run takes besides, in ms, however few layers there are. */
  fixed: number;
}

/**
 * How long single words take: `fixed + weights / speed`. Small layers need more time for each weight
 * than large ones, so `config` should be the one of a model that the graphics card shall run. This
 * takes about half a second, and nothing else should use the graphics card meanwhile.
 */
export async function speedOf(device: GPUDevice, config: number[]): Promise<Speed> {
  const weights = sizeOf(shapeOf(config), LAYERS);
  const more = Math.min(MOST, Math.ceil(WEIGHTS / weights));
  const slices: GpuSlice[] = [];
  try {
    for await (const slice of open(device, config, [1, 1 + more])) slices.push(slice);
    const [short, long] = (await timesOf(slices, config)).map(undisturbed);
    // What takes no time at all cannot be measured. This keeps the speed believable.
    const layer = Math.max((long - short) / more, short / 10);
    return { speed: Math.round(weights / layer / 1000), fixed: Math.max(short - layer, 0) };
  } finally {
    for (const slice of slices) slice.close();
  }
}

/** Slices from the middle of an invented model whose layers are all the same: rows go in and come out. */
async function* open(device: GPUDevice, model: number[], counts: number[]): AsyncGenerator<GpuSlice> {
  const { config, sections, key } = invent(model);
  config[1] = Math.max(...counts) + 2;
  const roots = Array.from({ length: LAYERS + config[1] }, (_, i) => `speed ${i}`);
  const manifest = { name: "Speed", id: "", config, chunk: 0, roots };
  const section = async (index: number) => sections[Math.min(index, LAYERS)];
  for (const count of counts) yield GpuSlice.create(device, manifest, 1, 1 + count, section, key);
}

/** The slices take turns, so whatever else the graphics card has to do is in the way of all of them. */
async function timesOf(slices: GpuSlice[], [d, , , , , , , positions]: number[]): Promise<number[][]> {
  const times: number[][] = slices.map(() => []);
  const row = new Int32Array(d);
  for (const slice of slices) await (await slice.run(0, row)).works; // the first run of a shader takes longer
  const end = performance.now() + TIME;
  for (let k = 1; k === 1 || performance.now() < end; k++) {
    for (const [i, slice] of slices.entries()) {
      await new Promise((resume) => setTimeout(resume, BREAK));
      const start = performance.now();
      const { works } = await slice.run(k % positions, row);
      times[i].push(performance.now() - start);
      await works;
    }
  }
  return times;
}

/**
 * The mean of the fastest third: the others had to wait for something else on this computer. A single
 * time would say little, because some clocks only show whole milliseconds.
 */
function undisturbed(times: number[]): number {
  const kept = times.sort((a, b) => a - b).slice(0, Math.ceil(times.length / 3));
  return kept.reduce((sum, time) => sum + time, 0) / kept.length;
}
