// Models for the tests of the engine for graphics cards: from a folder, or made up of the most
// extreme numbers that the rules allow. And what the engine for processors says about them.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { WORK, bytesOf } from "../src/swarm/engine.ts";
import { invent } from "../src/swarm/gpu/self-test.ts";
import { shapeOf } from "../src/swarm/gpu/shape.ts";
import { sizeOf } from "../src/swarm/gpu/weights.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { bytes, hex, loadEngine, openSlice, reference } from "./swarm.mjs";
import { random, word } from "./swarm-gpu-maths.mjs";
import { stateAt } from "./swarm-gpu-states.js";

/** The key of the device in all tests is the one of the reference. */
export const KEY = bytes(reference.device);

/** A model as both engines want it. */
function modelOf(name, manifest, section) {
  const shape = shapeOf(manifest.config);
  const model = new Uint8Array(36 + 32 * manifest.roots.length);
  model.set(bytesOf(Uint32Array.from(manifest.config)));
  manifest.roots.forEach((root, i) => model.set(bytes(root), 36 + 32 * i));
  return { name, manifest, shape, section, model, pieces: (_, index) => [section(index)] };
}

/** A converted model on disk. */
export function folder(name, path) {
  const manifest = JSON.parse(readFileSync(new URL("model.json", path), "utf8"));
  return modelOf(name, manifest, (index) => {
    const count = Math.ceil(sizeOf(shapeOf(manifest.config), index) / manifest.chunk);
    return Buffer.concat(Array.from({ length: count }, (_, n) => readFileSync(new URL(`${index}-${n}.bin`, path))));
  });
}

const upTo = (most) => Number(random(BigInt(most)));
const one = (list) => list[upTo(1e9) % list.length];
const list = (count, make) => Array.from({ length: count }, (_, i) => make(i));

function weightRow(columns, m, shift, weight) {
  const row = Buffer.alloc(8 + columns);
  row.writeInt32LE(m, 0);
  row.writeUInt32LE(shift, 4);
  for (let i = 0; i < columns; i++) row.writeInt8(weight(i), 8 + i);
  return row;
}

const anyM = () => one([0, 1, 2 ** 26, 2 ** 26, upTo(2 ** 26), upTo(2 ** 26)]);
const anyShift = () => one([17, 17, 18, 20, 24, 28, 31, 32, 33, 34, 40, 47, 48, 49, 62]);

/** A row of weights: all the same extreme, or anything. */
function anyRow(columns) {
  const kinds = [() => -128, () => 127, () => 0, (i) => (i % 2 ? 127 : -128)];
  const anything = () => upTo(255) - 128;
  return weightRow(columns, anyM(), anyShift(), one([...kinds, anything, anything, anything]));
}

function normLeaf(d, y, gain) {
  const leaf = Buffer.alloc(4 + 4 * d);
  leaf.writeUInt32LE(y, 0);
  for (let i = 0; i < d; i++) leaf.writeInt32LE(gain(i), 4 + 4 * i);
  return leaf;
}

const TOP = 2 ** 24 - 1;
const anyNorm = (d) =>
  normLeaf(d, one([4, 12, 16, 20]), one([() => TOP, (i) => (i % 2 ? TOP : -TOP), () => one([-1, 1]) * upTo(TOP)]));

const turnLeaf = (head) => Buffer.from(Int16Array.from({ length: head }, () => one([-1, 1]) * one([16384, 16384, upTo(16384)])).buffer);

const sha = (...parts) => createHash("sha256").update(Buffer.concat(parts)).digest();
function rootOf(leaves) {
  let level = leaves.map((leaf) => sha(Buffer.of(0), leaf));
  const empty = Buffer.alloc(32);
  while (level.length < 2 ** Math.ceil(Math.log2(leaves.length))) level.push(empty);
  while (level.length > 1) level = list(level.length / 2, (i) => sha(Buffer.of(1), level[2 * i], level[2 * i + 1]));
  return hex(level[0]);
}

/** A model whose layers are made of `norm(d)` and of `row(matrix, columns, number)`. */
function madeUp(name, config, { norm = anyNorm, turn = turnLeaf, row = (_, columns) => anyRow(columns) } = {}) {
  const { d, layers, inner, grouped, head, ff, vocab, positions } = shapeOf(config);
  const matrix = (kind, rows, columns) => list(rows, (r) => row(kind, columns, r));
  const table = () => list(vocab, () => anyRow(d));
  const layer = () => [
    norm(d),
    norm(d),
    ...matrix("heads", inner + 2 * grouped, d),
    ...matrix("mix", d, inner),
    ...matrix("gate", ff, d),
    ...matrix("up", ff, d),
    ...matrix("down", d, ff),
  ];
  const sections = [table(), table(), list(positions, () => turn(head)), [anyNorm(d)], ...list(layers, layer)];
  return given(name, config, sections.map((leaves) => Buffer.concat(leaves)));
}

const lots = (count, bytes) => list(count, () => bytes);

/** How long the leaves of a layer are: two norms, then the rows of weights. */
function layerLeaves({ d, inner, grouped, ff }) {
  const norm = 4 + 4 * d;
  return [norm, norm, ...lots(inner + 2 * grouped, 8 + d), ...lots(d, 8 + inner), ...lots(2 * ff, 8 + d), ...lots(d, 8 + ff)];
}

/** A model whose sections somebody else made. */
export function given(name, config, sections) {
  const shape = shapeOf(config);
  const { d, layers, head, vocab, positions } = shape;
  const words = lots(vocab, 8 + d);
  const leaves = [words, words, lots(positions, 2 * head), [4 + 4 * d], ...lots(layers, layerLeaves(shape))];
  const roots = sections.map((section, i) => {
    let at = 0;
    return rootOf(leaves[i].map((bytes) => section.subarray(at, (at += bytes))));
  });
  return modelOf(name, { name, id: "", config, chunk: 2e7, roots }, (index) => sections[index]);
}

/**
 * The largest sum there can be. A row of equal positive numbers becomes 32767 everywhere, which
 * makes every gate 16383 and every up -16385. Then P = 1 - 2^28 and P >> 13 = -32768, and all of
 * these meet weights of -128.
 */
const heaviest = {
  norm: (d) => normLeaf(d, 20, () => TOP),
  row: (matrix, columns) => {
    if (matrix === "mix") return weightRow(columns, 0, 17, () => 0);
    if (matrix === "gate") return weightRow(columns, 65535, 17, (i) => (i === 0 ? 1 : 0));
    if (matrix === "up") return weightRow(columns, 65542, 17, (i) => (i === 0 ? -1 : 0));
    return matrix === "down" ? weightRow(columns, 1000, 41, () => -128) : anyRow(columns);
  },
};

/**
 * The largest attention scores there can be, close to 2^30 and -2^30. In every head, the first half
 * of q is 8191 and the second half -8191, and so is k, times the sign of the row's second number.
 * This table turns that into 16382 and 0.
 */
const farthest = {
  norm: (d) => normLeaf(d, 20, () => TOP),
  turn: (head) => Buffer.from(new Int16Array(head).fill(16384).buffer),
  row: (matrix, columns, r) => {
    if (matrix !== "heads" || r >= 2 * 512) return anyRow(columns);
    const [column, sign] = [r < 512 ? 0 : 1, r % 512 < 256 ? 1 : -1];
    return weightRow(columns, 2 ** 26, 17, (i) => (i === column ? sign : 0));
  },
};
const twoSigns = (d, count) => Int32Array.from({ length: count * d }, (_, i) => (i % d > 1 ? 0 : i % 3 === 1 ? -(2 ** 20) : 2 ** 20));

/**
 * The largest P of a row says how far P is shifted down, by 0 to 15 digits. Here every row has a
 * single number, and its place says how large it gets. Gate and up only pass it on.
 */
const everySize = {
  norm: (d) => normLeaf(d, 12, (i) => Math.round(2 ** (0.45 * i))),
  row: (matrix, columns) => {
    if (matrix === "mix") return weightRow(columns, 0, 17, () => 0);
    if (matrix === "gate" || matrix === "up") return weightRow(columns, Math.round(2 ** 24 / 127), 24, () => 127);
    return weightRow(columns, 2 ** 20 + 1, 34, () => upTo(255) - 128);
  },
};
const singles = (d, count) => Int32Array.from({ length: count * d }, (_, i) => (i % (d + 1) === 0 ? 2 ** 20 : 0));

const [LOW, HIGH] = [-(2 ** 31), 2 ** 31 - 1];
/** All numbers of 32 bits where something changes: 0, both ends, and the powers of two with their neighbours. */
const CORNERS = list(32, (k) => 2 ** k)
  .flatMap((p) => [p - 1, 1 - p, p, -p, p + 1, -p - 1])
  .filter((x) => x >= LOW && x <= HIGH);
const KINDS = 12;

/** A row as only a stranger would send it, for a slice that does not start with words. */
function strangeRow(d, t) {
  const [at, corner] = [upTo(d - 1), one(CORNERS)];
  // The norm shifts everything away that is above 22 digits.
  const largest = 2 ** (22 + (Math.floor(t / KINDS) % 10)) - 1;
  const kinds = [
    () => LOW,
    () => HIGH,
    () => 0,
    (i) => (i % 2 ? LOW : HIGH),
    (i) => (i === at ? corner : 0),
    () => corner,
    () => one(CORNERS),
    () => Number(word()) + LOW, // anywhere
    () => one([-1, 1]) * upTo(HIGH), // small and large ones equally often
    () => -largest,
    () => (Number(word()) + LOW) % (largest + 1),
    () => upTo(80000) - 40000, // as usual
  ];
  return list(d, kinds[t % KINDS]);
}

export const strangeRows = (d, count) => Int32Array.from(list(count, (t) => strangeRow(d, t)).flat());

/** Rows that point the same way as a row of weights in this layer, or against it, so that its sum gets very large. */
export function aimedRows({ shape: { d, inner, grouped, ff }, section }, layer, count) {
  const data = Buffer.from(section(4 + layer));
  const [norm, wide] = [4 + 4 * d, 8 + d];
  const heads = 2 * norm;
  const gate = heads + (inner + 2 * grouped) * wide + d * (8 + inner);
  return Int32Array.from(list(count, (t) => {
    const [gains, rows, most] = t % 2 ? [norm, gate, 2 * ff] : [0, heads, inner + 2 * grouped];
    const weights = rows + (Number(word()) % most) * wide + 8;
    const size = t % 4 < 2 ? 2 ** 23 : -(2 ** 23);
    return list(d, (i) => data.readInt8(weights + i) * size * Math.sign(data.readInt32LE(gains + 4 + 4 * i)));
  }).flat());
}

/** Makes something when it is needed for the first time, so that all browsers get the same. */
function once(make) {
  let made;
  return () => (made ??= make());
}

/** A made up model with something to run on it, as tokens and as rows. */
const extreme = (name, config, how, rows = strangeRows) =>
  once(() => {
    const model = madeUp(name, config, how);
    const { d, positions, vocab } = model.shape;
    const words = Uint32Array.from({ length: positions }, (_, t) => (t * 7919) % vocab);
    return { ...model, words, rows: rows(d, positions) };
  });

/**
 * Every number of the config at its limit in one of them, and odd in different ways: d, layers,
 * heads, groups, head, ff, vocab, positions, ms.
 */
export const EXTREMES = [
  extreme("narrow", [12, 2, 4, 2, 8, 20, 37, 64, 2 ** 20]),
  extreme("largest sums", [8, 2, 2, 1, 40, 24572, 5, 40, 2 ** 20], heaviest),
  extreme("long feed-forward", [68, 2, 3, 1, 40, 2100, 130, 48, 2 ** 20]),
  extreme("wide state", [16384, 2, 2, 2, 24, 64, 9, 40, 12345]),
  extreme("wide heads", [16, 2, 32, 4, 512, 8, 1000, 40, 2 ** 18]),
  extreme("many heads", [8, 3, 256, 64, 8, 4, 3, 300, 1]),
  extreme("long talk", [8, 2, 2, 1, 8, 8, 5, 4096, 2 ** 20]),
  extreme("largest scores", [8, 2, 1, 1, 512, 8, 5, 40, 2 ** 18], farthest, twoSigns),
  extreme("every size", [32, 2, 2, 1, 8, 12, 5, 64, 2 ** 17], everySize, singles),
];

export const manyWords = extreme("many words", [8, 1, 1, 1, 8, 8, 3000, 16, 1]);

/** Extreme norms and scales, but the weights of `layer`. Most sums are cut off then, or nothing is left of them. */
function wild(shape, layer) {
  const made = Buffer.from(layer);
  let at = 0;
  for (const [i, size] of layerLeaves(shape).entries()) {
    if (i < 2) made.set(anyNorm(shape.d), at);
    else made.set(weightRow(0, anyM(), anyShift()), at);
    at += size;
  }
  return made;
}

/**
 * For every model of the swarm an invented one with its shape. Layer 1 is wild and layer 2 as usual.
 * The rows are for a slice that starts with one of them.
 */
export const STRANGERS = MODELS.map(({ name, config }) =>
  once(() => {
    const { config: own, sections } = invent(Object.values(config));
    own[1] = 3;
    const [layer] = sections.splice(4);
    const model = given(`strange ${name}`, own, [...sections, layer, wild(shapeOf(own), layer), layer]);
    const aimed = [1, 2].map((one) => aimedRows(model, one, 12));
    return { ...model, rows: Int32Array.from([strangeRows(own[0], 96), ...aimed].flatMap((rows) => [...rows])) };
  }),
);

/** What the engine for processors says: works, what is left of every position, some rows between the layers, and those that leave. */
export function onCpu(model, cuts, input, asked = 0) {
  const same = (one) => one.model === model && one.input === input && one.asked === asked && `${one.cuts}` === `${cuts}`;
  const known = answers.find(same) ?? { model, cuts, input, asked, right: calculate(model, cuts, input, asked) };
  if (!answers.includes(known)) answers.push(known);
  return known.right;
}
const answers = [];

async function calculate(model, cuts, input, asked) {
  const engine = await loadEngine();
  const [works, kept, states] = [[], [], []];
  let rows = input;
  for (let k = 0; k + 1 < cuts.length; k++) {
    const [lo, hi] = [cuts[k], cuts[k + 1]];
    const slice = await openSlice(engine, lo, hi, model);
    const entering = rows;
    rows = slice.run(0, rows, asked);
    const all = slice.works(0, KEY);
    const count = all.length / WORK;
    works.push(list(count, (t) => all.slice(WORK * t, WORK * (t + 1))));
    kept.push(list(count, (t) => slice.kept(t)));
    states.push(list(hi - lo + 1, (i) => rowInto(slice, model.shape, lo + i, stateAt(lo + i, count), i === 0 && lo > 0 && entering)));
    slice.close();
  }
  return { works, kept, states, rows };
}

/** The row that enters a layer. The engine shows it as the last one of the layer before it, or as that of a word. */
function rowInto(slice, { d, entries }, layer, position, given) {
  if (given) return given.slice(position * d, (position + 1) * d);
  const shown = layer === 0 ? slice.shown(position, 0, entries) : slice.shown(position, layer - 1, entries - 1);
  return new Int32Array(shown.slice().buffer);
}

function sameBytes(a, b, size, where) {
  assert.equal(a.length, b.length, where);
  const wrong = a.findIndex((byte, i) => byte !== b[i]);
  assert.equal(wrong, -1, `${where} ${Math.floor(wrong / size)} is wrong`);
}

/** Compares what a graphics card found with what is right, and names the first difference. */
export function sameWork(found, right, where) {
  right.works.forEach((works, k) => {
    works.forEach((work, t) => {
      const at = `${where}, slice ${k}, position ${t}`;
      const [a, b] = [found.kept[k][t], right.kept[k][t]];
      sameBytes(a.opening, b.opening, 32, `${at}: behind its work, hash`);
      sameBytes(a.memory, b.memory, 2, `${at}: of its keys and values, number`);
      assert.equal(hex(found.works[k][t]), hex(work), at);
    });
    right.states[k].forEach((row, i) => sameBytes(bytesOf(found.states[k][i]), bytesOf(row), 4, `${where}, slice ${k}: of the row into its layer ${i}, number`));
    assert.equal(found.works[k].length, works.length, where);
  });
  assert.equal(found.rows.reduce((sum, row) => sum + row.length, 0), right.rows.length, `${where}: rows`);
  let at = 0;
  for (const row of found.rows) for (const x of row) assert.ok(x === right.rows[at++], `${where}: the rows that are passed on`);
}
