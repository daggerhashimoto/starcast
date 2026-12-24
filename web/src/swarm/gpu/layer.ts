/** The shaders that work out the rows, section 2 of docs/SWARM.md. */

import { DATA, PLACE, RUN, constants, uses } from "./layout.ts";
import { MATHS } from "./maths.ts";
import type { Shape } from "./shape.ts";

/** Groups of four rows of weights that lie side by side in memory. */
export const SIDE = 16;

/** Groups of four columns in a row of weights, rounded up so that rows can be cut into even chunks. */
export const quads = (columns: number) => Math.ceil(columns / 64) * 16;

const each = (count: number, line: (k: number) => string) =>
  Array.from({ length: count }, (_, k) => line(k)).join("\n");

/** Brings the row at `place.at` of a block to a standard size. */
export const norm = (shape: Shape) => /* wgsl */ `
${constants(shape)}
${uses(
  RUN,
  PLACE,
  DATA,
  "<storage, read> gains: array<i32>",
  "<storage, read_write> output: array<i32>",
  "<storage, read_write> seen: array<u32>",
)}
${MATHS}

var<workgroup> all: atomic<u32>;
var<workgroup> squares: array<atomic<u32>, 3>;

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) me: u32) {
  let i = place.asked * run.first + group.y;
  let row = block(place.slot, i) + place.at;
  var mine: array<i32, ${Math.ceil(shape.d / 256)}>;

  // All numbers put together have as many digits as the largest one.
  var together = 0u;
  for (var c = me; c < D; c += 256u) {
    let x = i32(data[row + c]);
    mine[c / 256u] = x;
    together |= size(x);
  }
  atomicOr(&all, together);
  workgroupBarrier();
  let b = max(digits(atomicLoad(&all)), 22u) - 22u;

  // The sum is at most 2^58. In three pieces of 20 digits, 256 of them add up without a carry.
  var sum = Wide();
  for (var c = me; c < D; c += 256u) {
    let s = size(mine[c / 256u] >> b);
    sum = add(sum, times(s, s));
  }
  atomicAdd(&squares[0], sum.x & 0xfffffu);
  atomicAdd(&squares[1], (sum.x >> 20u) | ((sum.y & 0xffu) << 12u));
  atomicAdd(&squares[2], sum.y >> 8u);
  workgroupBarrier();
  let low = add(Wide(atomicLoad(&squares[0]), 0u), up(Wide(atomicLoad(&squares[1]), 0u), 20u));
  let r = divisor(Wide(size_of(add(low, Wide(0u, atomicLoad(&squares[2]) << 8u)), D), 0u));

  for (var c = me; c < D; c += 256u) {
    output[i * ${4 * quads(shape.d)}u + c] = normal(mine[c / 256u] >> b, gains[1u + c], u32(gains[0]), r);
  }
  if (me == 0u) {
    seen[i] = 0u;
  }
}
`;

/** The buffers of a matrix. A vec4<u32> holds 4 rows x 4 columns of weights, a scale the `m` and `shift` of a row. */
const MATRIX = ["<storage, read> weights: array<vec4<u32>>", "<storage, read> scales: array<vec2<u32>>"];

const WEIGHTS = /* wgsl */ `
const SIDE = ${SIDE}u;

// Four weights plus 128 each. Without a sign it is cheaper to cut them out.
fn weights_of(x: u32) -> vec4<i32> {
  return vec4<i32>((vec4(x) >> vec4(0u, 8u, 16u, 24u)) & vec4(0xffu));
}

// The rules' linear, from a row's sum and its m and shift.
fn number(sum: Wide, by: vec2<u32>) -> Wide {
  return round_shift(scale(sum, by.x), by.y);
}
`;

/** The rows that enter the first layer: every token has one in the table. */
export const words = (shape: Shape) => /* wgsl */ `
${constants(shape)}
${uses(RUN, PLACE, ...MATRIX, DATA)}
${MATHS}
${WEIGHTS}

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) me: u32) {
  let i = group.y;
  let token = data[run.tokens + i];
  if (token / 4u < place.at || token / 4u >= place.end) {
    return; // its row is in another buffer
  }
  let row = token - 4u * place.at;
  let side = (row / 4u) % SIDE;
  let start = (row / 4u - side) * ${quads(shape.d)}u + side;
  for (var q = me; q < D / 4u; q += 64u) {
    let four = weights_of(weights[start + q * SIDE][row % 4u]) - vec4(128);
    for (var k = 0u; k < 4u; k++) {
      data[block(0u, i) + XO + 4u * q + k] = number(wide(four[k]), scales[row]).x;
    }
  }
}
`;

interface Product {
  columns: number;
  lanes: number;
  /** What it uses besides the run, the place, the matrix and the input. */
  buffers: string[];
  /** Whether the input first moves down to 16 bits. */
  lower?: boolean;
  /** `fn finish(row, by, i, p, sum)`: what becomes of the sum of a row at position `i`, lane `p`. */
  finish: string;
  /** What the workgroup does with the numbers that its rows have `kept`. */
  after?: string;
}

/**
 * Rows times weights. Every invocation takes four rows of weights, one chunk of their columns and
 * `lanes` positions. Then every invocation adds up the chunks of one row.
 */
function product(shape: Shape, { columns, lanes, buffers, lower = false, finish, after = "" }: Product): string {
  const chunks = lanes === 1 ? 8 : 4;
  return /* wgsl */ `
${constants(shape)}
${uses(RUN, PLACE, ...MATRIX, "<storage, read> input: array<vec4<i32>>", ...buffers)}
${MATHS}
${WEIGHTS}

const LANES = ${lanes}u;
const CHUNKS = ${chunks}u;
const QUADS = ${quads(columns)}u;
const STEPS = QUADS / CHUNKS;
const ROWS = 4u * SIDE;

// The sum of every row is hi * 2^16 + lo, put together from all chunks.
var<workgroup> hi: array<array<atomic<i32>, LANES>, ROWS>;
var<workgroup> lo: array<array<atomic<i32>, LANES>, ROWS>;

${finish}

@compute @workgroup_size(SIDE * CHUNKS)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) me: u32) {
  let side = me % SIDE;
  let chunk = me / SIDE;
  let i = place.asked * run.first + group.y * LANES;
  var w = (group.x * QUADS + chunk * STEPS) * SIDE + side;
  var c = i * QUADS + chunk * STEPS;
  ${lower ? each(lanes, (p) => `let by${p} = vec4(lowered(i + ${p}u));`) : ""}
  ${each(lanes, (p) => `var hi${p} = vec4<i32>(); var lo${p} = vec4<i32>();`)}
  for (var left = STEPS; left > 0u;) {
    // 256 columns at most: 256 * 255 * 32768 < 2^31.
    let now = min(left, 64u);
    left -= now;
    ${each(lanes, (p) => `var s${p} = vec4<i32>(); var all${p} = vec4<i32>();`)}
    for (var k = 0u; k < now; k += 2u) {
      ${each(2, (step) => `{
        let x = weights[w + ${step}u * SIDE];
        let r0 = weights_of(x.x);
        let r1 = weights_of(x.y);
        let r2 = weights_of(x.z);
        let r3 = weights_of(x.w);
        ${each(lanes, (p) => `{
          let h = input[c + ${p}u * QUADS + ${step}u]${lower ? ` >> by${p}` : ""};
          s${p} += vec4(dot(r0, h), dot(r1, h), dot(r2, h), dot(r3, h));
          all${p} += h;
        }`)}
      }`)}
      w += 2u * SIDE;
      c += 2u;
    }
    // The weights were too large by 128, so the sums are too large by 128 times all numbers of the input.
    ${each(lanes, (p) => `s${p} -= vec4(dot(all${p}, vec4(128)));`)}
    ${each(lanes, (p) => `hi${p} += s${p} >> vec4(16u); lo${p} += s${p} & vec4(0xffff);`)}
  }
  for (var r = 0u; r < 4u; r++) {
    let row = 4u * side + r;
    ${each(lanes, (p) => `atomicAdd(&hi[row][${p}], hi${p}[r]); atomicAdd(&lo[row][${p}], lo${p}[r]);`)}
  }
  workgroupBarrier();

  let row = group.x * ROWS + me;
  if (me < ROWS && row < 4u * (place.end - place.at)) {
    let by = scales[row];
    for (var p = 0u; p < min(LANES, run.count - i); p++) {
      finish(4u * place.at + row, by, i + p, p, whole(atomicLoad(&hi[me][p]), atomicLoad(&lo[me][p])));
    }
  }
  ${after}
}
`;
}

/** For numbers that belong to groups of four rows: `after` runs once per group and position. */
const KEEP = /* wgsl */ `
var<workgroup> kept: array<array<i32, LANES>, ROWS>;`;

const together = (work: string) => /* wgsl */ `
  workgroupBarrier();
  let quad = place.at + group.x * SIDE + side;
  let p = me / SIDE;
  if (p < min(LANES, run.count - i) && quad < place.end) {
    let four = vec4(kept[4u * side][p], kept[4u * side + 1u][p], kept[4u * side + 2u][p], kept[4u * side + 3u][p]);
    let at = i + p;
    let start = block(place.slot, at);
    ${work}
  }`;

/**
 * Queries, keys and values. The loader puts numbers 2z, 2z + 1 and their partners half a head
 * further into the same four rows, so that they can be turned right here.
 */
export const heads = (shape: Shape, lanes: number) =>
  product(shape, {
    columns: shape.d,
    lanes,
    buffers: [DATA, "<storage, read> turns: array<u32>", "<storage, read_write> cache: array<u32>"],
    finish: /* wgsl */ `
const TURNING = HEADS + GROUPS; // the heads of Q, then the groups of K, then those of V
${KEEP}
fn finish(row: u32, by: vec2<u32>, i: u32, p: u32, sum: Wide) {
  kept[row % ROWS][p] = clip(number(sum, by), select(32767, 8191, row < TURNING * HEAD));
}`,
    after: together(/* wgsl */ `
    let part = quad / (HEAD / 4u);
    let z = quad % (HEAD / 4u);
    var a = four.xy;
    var b = four.zw;
    if (part < TURNING) {
      let angle = (run.start + at) * (HEAD / 2u) + z;
      let cos = halves(turns[angle]);
      let sin = halves(turns[angle + HEAD / 4u]);
      a = (four.xy * cos - four.zw * sin + 8192) >> vec2(14u);
      b = (four.zw * cos + four.xy * sin + 8192) >> vec2(14u);
    }
    let to = part * (HEAD / 2u) + z;
    data[start + to] = pack(a);
    data[start + to + HEAD / 4u] = pack(b);
    if (part >= HEADS) {
      let known = (run.start + at) * GROUPS * HEAD + to - K;
      cache[known] = pack(a);
      cache[known + HEAD / 4u] = pack(b);
    }`),
  });

/** `XM`: the state after attention. */
export const mix = (shape: Shape, lanes: number) =>
  product(shape, {
    columns: shape.inner,
    lanes,
    buffers: [DATA],
    finish: /* wgsl */ `
fn finish(row: u32, by: vec2<u32>, i: u32, p: u32, sum: Wide) {
  let state = i32(data[block(place.slot - 1u, i) + XO + row]);
  data[block(place.slot, i) + XM + row] = u32(moved(state, number(sum, by)));
}`,
  });

/** `G`, `U` and their product `P`. Four rows are two of the gate and the same two of up. */
export const gate = (shape: Shape, lanes: number) =>
  product(shape, {
    columns: shape.d,
    lanes,
    buffers: [DATA, "<storage, read_write> output: array<i32>", "<storage, read_write> seen: array<atomic<u32>>"],
    finish: /* wgsl */ `
var<workgroup> opened: array<array<i32, LANES>, ROWS>;
${KEEP}
fn finish(row: u32, by: vec2<u32>, i: u32, p: u32, sum: Wide) {
  let x = clip(number(sum, by), 32767);
  kept[row % ROWS][p] = x;
  if (row % 4u < 2u) {
    opened[row % ROWS][p] = silu(x);
  }
}`,
    after: together(/* wgsl */ `
    data[start + G + quad] = pack(four.xy);
    data[start + U + quad] = pack(four.zw);
    let product = vec2(opened[4u * side][p], opened[4u * side + 1u][p]) * four.zw;
    let to = at * ${4 * quads(shape.ff)}u + 2u * quad;
    output[to] = product.x;
    output[to + 1u] = product.y;
    atomicOr(&seen[at], size(product.x) | size(product.y));`),
  });

/** `XO`: the state after the layer. The rules shift P down first, and the sum by that much less. */
export const down = (shape: Shape, lanes: number) =>
  product(shape, {
    columns: shape.ff,
    lanes,
    buffers: [DATA, "<storage, read> seen: array<u32>"],
    lower: true,
    finish: /* wgsl */ `
fn lowered(i: u32) -> u32 {
  return max(digits(seen[i]), 15u) - 15u;
}

fn finish(row: u32, by: vec2<u32>, i: u32, p: u32, sum: Wide) {
  let at = block(place.slot, i);
  let y = number(sum, vec2(by.x, by.y - lowered(i)));
  data[at + XO + row] = u32(moved(i32(data[at + XM + row]), y));
}`,
  });

/** Workgroups that look for the next token. Each one names its best. */
export const candidates = (vocab: number) => Math.ceil(vocab / 4 / SIDE);

/** Candidates are the high half of a score, made positive, then the low half, then the token. */
const BETTER = /* wgsl */ `
const NOBODY = vec3(0u, 0u, 0xffffffffu);

fn candidates() -> u32 {
  return (run.vocab + ${4 * SIDE - 1}u) / ${4 * SIDE}u;
}

fn better(a: vec3<u32>, b: vec3<u32>) -> vec3<u32> {
  let wins = b.x > a.x || (b.x == a.x && (b.y > a.y || (b.y == a.y && b.z < a.z)));
  return select(a, b, wins);
}`;

/** The scores of the tokens. */
export const read = (shape: Shape, lanes: number) =>
  product(shape, {
    columns: shape.d,
    lanes,
    buffers: ["<storage, read_write> best: array<vec4<u32>>"],
    finish: /* wgsl */ `
${BETTER}
var<workgroup> found: array<array<vec3<u32>, LANES>, ROWS>;

fn finish(row: u32, by: vec2<u32>, i: u32, p: u32, sum: Wide) {
  let points = scale(sum, by.x);
  found[row % ROWS][p] = select(NOBODY, vec3(points.y ^ 0x80000000u, points.x, row), row < run.vocab);
}`,
    after: /* wgsl */ `
  workgroupBarrier();
  if (me < min(LANES, run.count - i)) {
    var mine = NOBODY;
    for (var k = 0u; k < min(ROWS, 4u * (place.end - place.at) - group.x * ROWS); k++) {
      mine = better(mine, found[k][me]);
    }
    best[(i + me) * candidates() + place.at / SIDE + group.x] = vec4(mine, 0u);
  }`,
  });

/** The next token: the best of the best. */
export const pick = (shape: Shape) => /* wgsl */ `
${constants(shape)}
${uses(RUN, "<storage, read> best: array<vec4<u32>>", "<storage, read_write> next: array<u32>")}
${BETTER}
var<workgroup> top: array<vec3<u32>, 64>;

@compute @workgroup_size(64)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) me: u32) {
  let i = run.first + group.y;
  var mine = NOBODY;
  for (var k = me; k < candidates(); k += 64u) {
    mine = better(mine, best[i * candidates() + k].xyz);
  }
  top[me] = mine;
  workgroupBarrier();
  if (me == 0u) {
    for (var k = 1u; k < 64u; k++) {
      mine = better(mine, top[k]);
    }
    next[i] = mine.z;
  }
}
`;

/** One head at one position: how well it fits every position so far, and the mix of their values. */
export const attend = (shape: Shape) => /* wgsl */ `
${constants(shape)}
${uses(
  RUN,
  PLACE,
  DATA,
  "<storage, read> cache: array<vec4<u32>>",
  "<storage, read_write> output: array<i32>",
  "<storage, read_write> shares: array<u32>",
)}
${MATHS}

const SLOTS = HEAD / 8u; // a slot holds 8 numbers of a row
const TEAMS = 256u / SLOTS;

var<workgroup> even: array<vec4<i32>, SLOTS>;
var<workgroup> odd: array<vec4<i32>, SLOTS>;
var<workgroup> top: atomic<u32>;
var<workgroup> total: array<atomic<u32>, 2>;
var<workgroup> mixed: array<atomic<i32>, HEAD>;

fn evens(x: vec4<u32>) -> vec4<i32> {
  return vec4<i32>(x << vec4(16u)) >> vec4(16u);
}

fn odds(x: vec4<u32>) -> vec4<i32> {
  return vec4<i32>(x) >> vec4(16u);
}

@compute @workgroup_size(256)
fn main(@builtin(workgroup_id) group: vec3<u32>, @builtin(local_invocation_index) me: u32) {
  let head = group.x;
  let i = group.y;
  let t = run.start + i;
  let row = block(place.slot, i);
  if (me < SLOTS) {
    let q = row + head * (HEAD / 2u) + 4u * me;
    let x = vec4(data[q], data[q + 1u], data[q + 2u], data[q + 3u]);
    even[me] = evens(x);
    odd[me] = odds(x);
  }
  workgroupBarrier();

  let keys = head * GROUPS / HEADS * SLOTS;
  let values = keys + GROUPS * SLOTS;
  let scores = scores_of(place.slot, i, head);
  let own = (i * HEADS + head) * stride();

  var best = 0u;
  for (var s = me; s <= t; s += 256u) {
    var hi = 0;
    var lo = 0;
    for (var k = 0u; k < SLOTS; k++) {
      let key = cache[s * 2u * GROUPS * SLOTS + keys + k];
      let sum = dot(even[k], evens(key)) + dot(odd[k], odds(key)); // 8 * 16382^2 < 2^31
      hi += sum >> 16u;
      lo += sum & 0xffff;
    }
    let x = u32(score(whole(hi, lo), ${shape.ms}u));
    data[scores + s] = x;
    best = max(best, x ^ 0x80000000u); // keeps the order, without a sign
  }
  atomicMax(&top, best);
  workgroupBarrier();

  // Up to 4096 numbers of at most 2^30, added up in two pieces of 15 digits.
  var sum = vec2(0u);
  for (var s = me; s <= t; s += 256u) {
    let e = exp_neg(atomicLoad(&top) - (data[scores + s] ^ 0x80000000u));
    shares[own + s] = e;
    sum += vec2(e & 0x7fffu, e >> 15u);
  }
  atomicAdd(&total[0], sum.x);
  atomicAdd(&total[1], sum.y);
  workgroupBarrier();
  let all = divisor(add(Wide(atomicLoad(&total[0]), 0u), up(Wide(atomicLoad(&total[1]), 0u), 15u)));
  for (var s = me; s <= t; s += 256u) {
    shares[own + s] = share(shares[own + s], all);
  }
  storageBarrier();

  // The shares add up to at most 2^14, so no sum of values leaves 2^29.
  let slot = me % SLOTS;
  if (me / SLOTS < TEAMS) {
    var a = vec4<i32>();
    var b = vec4<i32>();
    for (var s = me / SLOTS; s <= t; s += TEAMS) {
      let value = cache[s * 2u * GROUPS * SLOTS + values + slot];
      let by = i32(shares[own + s]);
      a += by * evens(value);
      b += by * odds(value);
    }
    for (var k = 0u; k < 4u; k++) {
      atomicAdd(&mixed[8u * slot + 2u * k], a[k]);
      atomicAdd(&mixed[8u * slot + 2u * k + 1u], b[k]);
    }
  }
  workgroupBarrier();
  if (me < HEAD / 2u) {
    let z = vec2(atomicLoad(&mixed[2u * me]), atomicLoad(&mixed[2u * me + 1u])) >> vec2(14u);
    data[row + Z + head * (HEAD / 2u) + me] = pack(z);
    let to = i * ${4 * quads(shape.inner)}u + head * HEAD + 2u * me;
    output[to] = z.x;
    output[to + 1u] = z.y;
  }
}
`;
