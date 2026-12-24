import type { Shape } from "./shape.ts";

/** Where the rows of one layer and one position are in their block, in words of 4 bytes. Q comes first. */
export function blockOf({ d, inner, grouped, ff }: Shape) {
  const k = inner / 2;
  const v = k + grouped / 2;
  const z = v + grouped / 2;
  const xm = z + inner / 2;
  const g = xm + d;
  const u = g + ff / 2;
  const xo = u + ff / 2;
  return { k, v, z, xm, g, u, xo, size: xo + d };
}

/**
 * Everything a run leaves behind sits in one buffer, `data`, exactly as it is hashed. All numbers
 * here count words of 4 bytes.
 *
 * 1. A block for every layer and position. Slot 0 is a layer that does not exist: its XO is the row
 *    that enters the slice.
 * 2. The receipt, see receipt.ts.
 * 3. The hashes of every position: `in`, base, one per layer, body, sum, and then the layer lists.
 * 4. The tokens, for the slice that starts with words.
 * 5. The scores. A head has one more of them at every position.
 */
export interface Layout {
  shape: Shape;
  layers: number;
  /** Most positions at once. */
  batch: number;
  receipt: number;
  results: number;
  /** The hashes of one position, and where among them the lists begin. */
  result: number;
  lists: number;
  tokens: number;
  scores: number;
  /** Most scores of one head in a batch. */
  room: number;
  size: number;
}

/** `limit` is the size of the largest buffer, in bytes. */
export function layoutOf(shape: Shape, layers: number, limit: number, batch = 32): Layout {
  const receipt = (layers + 1) * batch * blockOf(shape).size;
  const results = receipt + 1;
  const lists = 8 * (4 + layers);
  const result = lists + 8 * layers * shape.entries;
  const tokens = results + batch * result;
  const scores = tokens + batch;
  const room = shape.positions * Math.min(batch, 16);
  const size = scores + layers * shape.heads * room;
  if (4 * size > limit) {
    if (batch === 1) throw new Error("This slice has too many layers for the graphics card.");
    return layoutOf(shape, layers, limit, batch / 2);
  }
  return { shape, layers, batch, receipt, results, result, lists, tokens, scores, room, size };
}

/**
 * How many of `wanted` positions from `from` on go into one batch. Early ones have fewer scores, so
 * more of them fit. The shaders work on four at a time, so a part of a four would be a waste.
 */
export function fitting({ batch, room }: Layout, from: number, wanted: number): number {
  let count = Math.min(batch, wanted);
  while (count * (from + count) > room) count--;
  return count < wanted && count > 4 ? count - (count % 4) : count;
}

/** What the shaders have to know about a run, in the order of `Run` below. A vec4 starts at a multiple of 16 bytes. */
export const runOf = (l: Layout, key: Uint32Array, number: number, start: number, count: number, first: number) => [
  number, start, count, first, l.layers, l.batch, l.shape.vocab, l.receipt, l.results, l.tokens, l.scores, 0, ...key,
];

/**
 * The start of every shader. Its text only depends on the shape of the model, so all slices of a
 * model use the same compiled shaders. What is different for a slice comes with every run.
 */
export function constants(shape: Shape): string {
  const block = blockOf(shape);
  return /* wgsl */ `
struct Run {
  number: u32,   // of the run, for the receipt
  start: u32,    // the first position
  count: u32,    // positions in this run
  first: u32,    // the first position whose next token is wanted, counted from the start
  // The same in all runs of a slice.
  layers: u32,
  batch: u32,    // most positions in a run
  vocab: u32,
  receipt: u32,  // where in the data the receipt is, ...
  results: u32,  // ... the hashes, ...
  tokens: u32,   // ... the tokens ...
  scores: u32,   // ... and the scores
  key: array<vec4<u32>, 2>,  // of the device
}

struct Place {
  slot: u32,     // 1 for the first layer of the slice
  at: u32,       // norm: where in a block its row is. product: the first four rows of this buffer
  end: u32,      // product: one past its last four rows
  asked: u32,    // 1 if it only works on the positions from run.first on
}

const D = ${shape.d}u;
const HEADS = ${shape.heads}u;
const GROUPS = ${shape.groups}u;
const HEAD = ${shape.head}u;
const FF = ${shape.ff}u;
const PARTS = ${shape.parts}u;
const ENTRIES = ${shape.entries}u;

const K = ${block.k}u;
const V = ${block.v}u;
const Z = ${block.z}u;
const XM = ${block.xm}u;
const G = ${block.g}u;
const U = ${block.u}u;
const XO = ${block.xo}u;

fn block(slot: u32, i: u32) -> u32 {
  return (slot * run.batch + i) * ${block.size}u;
}

// Room for the scores of one head.
fn stride() -> u32 {
  return run.start + run.count;
}

fn scores_of(slot: u32, i: u32, head: u32) -> u32 {
  return run.scores + (((slot - 1u) * run.count + i) * HEADS + head) * stride();
}
`;
}

/** Numbers the buffers of a shader in the order in which they are given to it. */
export const uses = (...names: string[]) =>
  names.map((name, i) => `@group(0) @binding(${i}) var${name};`).join("\n");

export const RUN = "<uniform> run: Run";
export const PLACE = "<uniform> place: Place";
export const DATA = "<storage, read_write> data: array<u32>";
