/** Puts the sections of a converted model, section 3 of docs/SWARM.md, into buffers of the graphics card. */

import { bytesOf } from "../engine.ts";
import { LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT } from "../parts.ts";
import { SIDE, quads } from "./layer.ts";
import type { Shape } from "./shape.ts";
import type { Buffers } from "./shared.ts";

/** Weight rows that follow each other in a section, from byte `at` on. */
interface Matrix {
  at: number;
  rows: number;
  columns: number;
}

/** A matrix, or as much of it as fits into one buffer: groups of four rows from `first` to `end - 1`. */
export interface Piece {
  weights: GPUBuffer;
  scales: GPUBuffer;
  first: number;
  end: number;
}

/** `m` and `shift` in front of every weight row. */
const HEAD = 8;
/** Most bytes of weights in one buffer. While it is being filled, a browser holds them two or three times. */
const LARGEST = 2 ** 26;
/** Four weights of 0. The shaders want them plus 128, which flips the first digit of each. */
const ZEROS = 0x80808080;

const normBytes = (d: number) => 4 + 4 * d;

/** The seven matrices of a layer, joined where they have the same input. */
function matricesOf({ d, inner, grouped, ff }: Shape) {
  const [wide, mixed, long] = [HEAD + d, HEAD + inner, HEAD + ff];
  const heads = { at: 2 * normBytes(d), rows: inner + 2 * grouped, columns: d };
  const mix = { at: heads.at + heads.rows * wide, rows: d, columns: inner };
  const gate = { at: mix.at + d * mixed, rows: 2 * ff, columns: d };
  const down = { at: gate.at + gate.rows * wide, rows: d, columns: ff };
  return { heads, mix, gate, down, end: down.at + d * long };
}

const wordTable = ({ d, vocab }: Shape): Matrix => ({ at: 0, rows: vocab, columns: d });

/** The sections that layers `lo` to `hi - 1` need. */
export function sectionsOf({ layers }: Shape, lo: number, hi: number): number[] {
  const own = Array.from({ length: hi - lo }, (_, i) => LAYERS + lo + i);
  return [...(lo === 0 ? [WORDS_IN] : []), TURNS, ...own, ...(hi === layers ? [WORDS_OUT, LAST_NORM] : [])];
}

/** Bytes of a section of the converted model. */
export function sizeOf(shape: Shape, index: number): number {
  if (index === WORDS_IN || index === WORDS_OUT) return shape.vocab * (HEAD + shape.d);
  if (index === TURNS) return 2 * shape.positions * shape.head;
  return index === LAST_NORM ? normBytes(shape.d) : matricesOf(shape).end;
}

/** How a matrix is spread over buffers of at most `limit` bytes, and how large they are. */
function cut({ rows, columns }: Matrix, limit: number) {
  const bytes = 16 * SIDE * quads(columns);
  const most = SIDE * Math.floor(Math.min(limit, LARGEST) / bytes);
  return Array.from({ length: Math.ceil(rows / 4 / most) }, (_, i) => {
    const first = i * most;
    const end = Math.min(first + most, Math.ceil(rows / 4));
    const sides = Math.ceil((end - first) / SIDE);
    return { first, end, weights: sides * bytes, scales: sides * SIDE * 32 };
  });
}

/** Bytes that a section takes in buffers of at most `limit`, and in how many pieces each matrix is. */
export function roomOf(shape: Shape, index: number, limit: number): { bytes: number; pieces: number } {
  if (index === TURNS || index === LAST_NORM) return { bytes: sizeOf(shape, index), pieces: 0 };
  const { heads, mix, gate, down } = matricesOf(shape);
  const isTable = index < LAYERS;
  const cuts = (isTable ? [wordTable(shape)] : [heads, mix, gate, down]).flatMap((one) => cut(one, limit));
  const norms = isTable ? 0 : 2 * normBytes(shape.d);
  return { bytes: cuts.reduce((sum, { weights, scales }) => sum + weights + scales, norms), pieces: cuts.length };
}

const broken = () => new Error("A part of the model breaks a limit of the rules.");

const view = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** `m` and `shift` of a weight row. */
function scaleAt(numbers: DataView, at: number): [number, number] {
  const m = numbers.getInt32(at, true);
  const shift = numbers.getUint32(at + 4, true);
  if (m < 0 || m > 2 ** 26 || shift < 17 || shift > 62) throw broken();
  return [m, shift];
}

/** Which weight row is number `r` of a group of four. */
type Order = (group: number, r: number) => number;

const plain: Order = (group, r) => 4 * group + r;

/** Keeps the two pairs together that `heads` turns. */
const turned = ({ head }: Shape): Order => (group, r) => {
  const z = group % (head / 4);
  return ((group - z) / (head / 4)) * head + 2 * z + (r & 1) + (r >> 1) * (head / 2);
};

/** Keeps two rows of the gate and the same two of up together. */
const gated = ({ ff }: Shape): Order => (group, r) => 2 * group + (r & 1) + (r >> 1) * ff;

/** Puts sections into buffers of at most `limit` bytes. */
export class Loader {
  readonly #buffers: Buffers;
  readonly #limit: number;

  constructor(buffers: Buffers, limit: number) {
    this.#buffers = buffers;
    this.#limit = limit;
  }

  #copy(bytes: Uint8Array): GPUBuffer {
    return this.#buffers.filled(bytes.length, GPUBufferUsage.STORAGE, (content) => new Uint8Array(content).set(bytes));
  }

  /** The turning table. */
  turns(table: Uint8Array): GPUBuffer {
    const numbers = view(table);
    for (let at = 0; at < table.length; at += 2) {
      if (Math.abs(numbers.getInt16(at, true)) > 2 ** 14) throw broken();
    }
    return this.#copy(table);
  }

  norm(leaf: Uint8Array): GPUBuffer {
    const numbers = view(leaf);
    const y = numbers.getUint32(0, true);
    let fine = y >= 4 && y <= 20;
    for (let at = 4; at < leaf.length; at += 4) fine &&= Math.abs(numbers.getInt32(at, true)) < 2 ** 24;
    if (!fine) throw broken();
    return this.#copy(leaf);
  }

  /** The table for reading words, or the one for writing them. */
  table(shape: Shape, section: Uint8Array): Piece[] {
    return this.#matrix(section, wordTable(shape), plain);
  }

  layer(shape: Shape, section: Uint8Array) {
    const { heads, mix, gate, down } = matricesOf(shape);
    const bytes = normBytes(shape.d);
    return {
      gains: [this.norm(section.subarray(0, bytes)), this.norm(section.subarray(bytes, 2 * bytes))],
      heads: this.#matrix(section, heads, turned(shape)),
      mix: this.#matrix(section, mix, plain),
      gate: this.#matrix(section, gate, gated(shape)),
      down: this.#matrix(section, down, plain),
    };
  }

  /** Puts weight rows into the order in which the shaders read them. */
  #matrix(section: Uint8Array, matrix: Matrix, order: Order): Piece[] {
    const numbers = view(section);
    const across = quads(matrix.columns);
    return cut(matrix, this.#limit).map(({ first, end, weights, scales }) => {
      const by = new Uint32Array(scales / 4);
      const buffer = this.#buffers.filled(weights, GPUBufferUsage.STORAGE, (content) => {
        const cells = new Uint32Array(content).fill(ZEROS);
        for (let group = first; group < end; group++) {
          const side = (group - first) % SIDE;
          const start = 4 * ((group - first - side) * across + side);
          for (let r = 0; r < 4; r++) {
            const row = order(group, r);
            if (row >= matrix.rows) continue;
            const from = matrix.at + row * (HEAD + matrix.columns);
            by.set(scaleAt(numbers, from), 2 * (4 * (group - first) + r));
            for (let c = 0, to = start + r; c < matrix.columns; c += 4, to += 4 * SIDE) {
              cells[to] = numbers.getUint32(from + HEAD + c, true) ^ ZEROS;
            }
          }
        }
      });
      const scale = this.#copy(bytesOf(by));
      return { weights: buffer, scales: scale, first, end };
    });
  }
}
