// The rows of numbers on their way from star to star, as cells that the painter turns into light.

import { CELLS, LINES, cells } from "./painter";

const TAIL = 110;
const mask = CELLS - 1;

interface Pass {
  line: number;
  start: number;
  end: number;
  look: Uint8Array;
  head: number;
}

/** A small, repeatable source of chance. */
export function dice(seed: number) {
  let n = seed | 0;
  return () => {
    n = (n + 0x6d2b79f5) | 0;
    let t = Math.imul(n ^ (n >>> 15), 1 | n);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Spreads the values around each cell over it, then stretches the result over the whole range. */
function soften(values: Float32Array, reach: number): Float32Array {
  const out = new Float32Array(CELLS);
  let sum = 0;
  for (let i = -reach; i <= reach; i++) sum += values[i & mask];
  let low = Infinity;
  let high = -Infinity;
  for (let i = 0; i < CELLS; i++) {
    out[i] = sum;
    low = Math.min(low, sum);
    high = Math.max(high, sum);
    sum += values[(i + reach + 1) & mask] - values[(i - reach) & mask];
  }
  for (let i = 0; i < CELLS; i++) out[i] = (out[i] - low) / (high - low || 1);
  return out;
}

/** What a row looks like: how large each number is, then the same seen from further and further away. */
function lookOf(row: ArrayLike<number> | undefined, seed: number): Uint8Array {
  const values = new Float32Array(CELLS);
  let sum = 0;
  const chance = dice(seed);
  for (let i = 0; i < CELLS; i++) {
    if (!row?.length) {
      // Without the numbers it is only light. Nothing on the page says otherwise.
      values[i] = -Math.log(1 - chance() * 0.99);
    } else {
      values[i] = Math.abs(row[Math.floor(((i + 0.5) * row.length) / CELLS)]);
      // Of a long row only some numbers come. Each of them is a bundle of rays then, not one thick bar.
      if (row.length < CELLS) values[i] *= 0.2 + chance() * 1.3;
    }
    sum += values[i];
  }
  const large = (sum / CELLS) * 2.6 || 1;
  const near = soften(values, 5);
  const far = soften(values, 26);
  const look = new Uint8Array(CELLS * 3);
  for (let i = 0; i < CELLS; i++) {
    look[i * 3] = Math.min(1, values[i] / large) * 255;
    look[i * 3 + 1] = near[i] * 255;
    look[i * 3 + 2] = far[i] * 255;
  }
  return look;
}

export function createFlow() {
  const energy = new Float32Array(LINES * CELLS);
  let passes: Pass[] = [];

  function write(line: number, cell: number, look: Uint8Array, share: number) {
    const o = (line * 2 * CELLS + cell) * 4;
    for (let c = 0; c < 3; c++) {
      // The larger folds change slowly, or the sky would flicker with every word.
      const part = share * [0.85, 0.4, 0.22][c] + (share === 1 ? 1 : 0);
      cells[o + c] += (look[cell * 3 + c] - cells[o + c]) * Math.min(1, part);
    }
  }

  return {
    /** A new line starts out with plain light. */
    open(line: number, seed: number) {
      const look = lookOf(undefined, seed);
      energy.fill(0, line * CELLS, (line + 1) * CELLS);
      cells.fill(0, (line * 2 + 1) * CELLS * 4, (line * 2 + 2) * CELLS * 4);
      for (let i = 0; i < CELLS; i++) write(line, i, look, 1);
      passes = passes.filter((p) => p.line !== line);
    },

    send(line: number, start: number, end: number, seed: number, row?: ArrayLike<number>) {
      passes.push({ line, start, end, look: lookOf(row, seed), head: 0 });
    },

    /** Turns a line red, most of all where the wrong number is. */
    mark(line: number, place: number, amount: number) {
      const o = (line * 2 + 1) * CELLS * 4;
      for (let i = 0; i < CELLS; i++) {
        const far = Math.abs(i + 0.5 - place * CELLS);
        cells[o + i * 4 + 1] = Math.max(0, 1 - far * 0.55) * amount * 255;
        cells[o + i * 4 + 2] = amount * 255;
      }
    },

    /** `calm` is how bright a line is when nothing passes. */
    step(now: number, seconds: number, lines: Iterable<{ slot: number }>, calm: number) {
      const fade = 1 - Math.exp(-seconds * 3.2);
      for (const { slot } of lines) {
        const from = slot * CELLS;
        const row = from * 2 * 4;
        const next = row + CELLS * 4;
        for (let i = 0; i < CELLS; i++) {
          const now = energy[from + i] + (calm - energy[from + i]) * fade;
          energy[from + i] = now;
          cells[row + i * 4 + 3] = now * 255;
          cells[next + i * 4] = 0;
        }
      }
      passes = passes.filter((pass) => pass.head < CELLS + TAIL);
      for (const pass of passes) {
        const { line, start, end, look } = pass;
        if (now < start) continue;
        const head = ((now - start) / (end - start)) * CELLS;
        for (let i = Math.ceil(pass.head); i < Math.min(head, CELLS); i++) {
          energy[line * CELLS + i] = 1;
          cells[(line * 2 * CELLS + i) * 4 + 3] = 255;
          write(line, i, look, 0.999);
        }
        const o = (line * 2 + 1) * CELLS * 4;
        for (let i = Math.max(0, Math.ceil(head - TAIL)); i < Math.min(head, CELLS); i++) {
          const near = 1 - (head - i) / TAIL;
          const nose = Math.min(1, (head - i) / 7);
          cells[o + i * 4] = Math.max(cells[o + i * 4], near * near * near * nose * 255);
        }
        pass.head = head;
      }
    },
  };
}
