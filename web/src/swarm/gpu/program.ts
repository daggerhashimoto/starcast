/** The steps of a slice, ready for the graphics card: which shaders run, on which buffers. */

import * as layer from "./layer.ts";
import { blockOf, runOf, type Layout } from "./layout.ts";
import { receipt } from "./receipt.ts";
import { PASSES, hashers, hashing, links } from "./sha256.ts";
import type { Shape } from "./shape.ts";
import type { Buffers, Shared } from "./shared.ts";
import type { Loader, Piece } from "./weights.ts";

/** One call of a shader. */
export interface Call {
  shader: GPUComputePipeline;
  buffers: GPUBindGroup;
  /** Workgroups for so many positions. */
  size(count: number): [number, number];
}

/** Products take one position at a time while words come one by one, and four otherwise. */
export interface Step {
  one: Call;
  many: Call;
}

export interface Program {
  layers: Step[];
  /** Picks the next tokens. */
  reading: Step[];
  hashing: Call[];
  receipt: Call;
  /** The keys and values of every layer: for each position the keys of all groups, then the values. */
  caches: GPUBuffer[];
}

/** The sections of a slice, on the graphics card. */
export interface Sections {
  turns: GPUBuffer;
  /** Only for the slice that starts with words. */
  words?: Piece[];
  layers: ReturnType<Loader["layer"]>[];
  /** Only for the slice with the last layer. */
  last?: { norm: GPUBuffer; table: Piece[] };
}

const { heads, mix, gate, down, read } = layer;
const PRODUCTS = { heads, mix, gate, down, read };
type Product = keyof typeof PRODUCTS;

type Shaders = Map<string, GPUComputePipeline>;

export async function shadersFor(shared: Shared, shape: Shape, isFirst: boolean, isLast: boolean): Promise<Shaders> {
  const code = new Map([
    ["norm", layer.norm(shape)],
    ["attend", layer.attend(shape)],
    ["hash", hashing(shape)],
    ["receipt", receipt(shape)],
  ]);
  for (const [name, make] of Object.entries(PRODUCTS)) {
    if (name === "read" && !isLast) continue;
    for (const lanes of [1, 4]) code.set(name + lanes, make(shape, lanes));
  }
  if (isFirst) code.set("words", layer.words(shape));
  if (isLast) code.set("pick", layer.pick(shape));
  const made = [...code].map(async ([name, text]) => [name, await shared.shader(name, text)] as const);
  return new Map(await Promise.all(made));
}

const PLACE_SIZE = 16;

/** Bytes of the buffers that a slice has for itself. `cache` holds the keys and values of one layer. */
export function ownSizes(l: Layout) {
  const { d, inner, grouped, heads, ff, vocab, positions } = l.shape;
  const run = 4 * runOf(l, new Uint32Array(8), 0, 0, 0, 0).length;
  const chains = 32 * l.layers * links(l.shape);
  return {
    data: 4 * l.size,
    run,
    chains,
    mail: run + 4 * l.batch * d + chains,
    // One row per position: the input of the products, and the gated numbers.
    row: 16 * l.batch * layer.quads(Math.max(d, inner)),
    gated: 16 * l.batch * layer.quads(ff),
    seen: 4 * l.batch,
    shares: 4 * heads * l.room,
    cache: 4 * positions * grouped,
    best: 16 * l.batch * layer.candidates(vocab),
    next: 4 * l.batch,
  };
}

export type Own = Record<Exclude<keyof ReturnType<typeof ownSizes>, "cache">, GPUBuffer>;

/** Bytes of the small buffers that tell a step its place. `pieces` counts those of all matrices. */
export const placeSizes = (layers: number, pieces: number, isLast: boolean) =>
  PLACE_SIZE * (3 * layers + pieces + (isLast ? 1 : 0) + PASSES.length);

export function programOf(
  l: Layout,
  shaders: Shaders,
  { turns, words, layers, last }: Sections,
  own: Own,
  device: GPUDevice,
  buffers: Buffers,
): Program {
  const { run, data, row, gated, seen, shares } = own;
  const place = (...numbers: number[]) =>
    buffers.filled(PLACE_SIZE, GPUBufferUsage.UNIFORM, (content) => new Uint32Array(content).set(numbers));
  const { xm, xo } = blockOf(l.shape);

  const call = (name: string, size: Call["size"], ...given: GPUBuffer[]): Call => {
    const shader = shaders.get(name)!;
    const entries = given.map((buffer, binding) => ({ binding, resource: { buffer } }));
    return { shader, buffers: device.createBindGroup({ layout: shader.getBindGroupLayout(0), entries }), size };
  };
  const always = (made: Call): Step => ({ one: made, many: made });
  const norm = (slot: number, at: number, asked: number, gains: GPUBuffer) =>
    always(call("norm", (count) => [1, count], run, place(slot, at, 0, asked), data, gains, row, seen));
  const product = (name: Product, slot: number, asked: number, pieces: Piece[], ...others: GPUBuffer[]): Step[] =>
    pieces.map(({ weights, scales, first, end }) => {
      const given = [run, place(slot, first, end, asked), weights, scales, ...others];
      const across = Math.ceil((end - first) / layer.SIDE);
      const by = (lanes: number) => call(name + lanes, (count) => [across, Math.ceil(count / lanes)], ...given);
      return { one: by(1), many: by(4) };
    });

  const entering = (words ?? []).map(({ weights, scales, first, end }) =>
    always(call("words", (count) => [1, count], run, place(0, first, end, 0), weights, scales, data)),
  );
  const { STORAGE, COPY_SRC } = GPUBufferUsage;
  const caches = layers.map(() => buffers.empty(ownSizes(l).cache, STORAGE | COPY_SRC));
  const steps = layers.flatMap(({ gains, heads, mix, gate, down }, i) => {
    const [slot, cache] = [i + 1, caches[i]];
    return [
      norm(slot - 1, xo, 0, gains[0]),
      ...product("heads", slot, 0, heads, row, data, turns, cache),
      always(call("attend", (count) => [l.shape.heads, count], run, place(slot, 0, 0, 0), data, cache, row, shares)),
      ...product("mix", slot, 0, mix, row, data),
      norm(slot, xm, 0, gains[1]),
      ...product("gate", slot, 0, gate, row, data, gated, seen),
      ...product("down", slot, 0, down, gated, data, seen),
    ];
  });
  const reading = last
    ? [
        norm(l.layers, xo, 1, last.norm),
        ...product("read", 0, 1, last.table, row, own.best),
        always(call("pick", (count) => [1, count], run, own.best, own.next)),
      ]
    : [];
  const hashing = PASSES.map((pass) =>
    call("hash", (count) => [hashers(l, pass, count), 1], run, place(pass), data, own.chains),
  );
  const stamp = call("receipt", () => [1, 1], run, data);
  return { layers: [...entering, ...steps], reading, hashing, receipt: stamp, caches };
}
