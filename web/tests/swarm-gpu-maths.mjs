// The arithmetic of docs/SWARM.md, section 2, in BigInt, next to the WGSL function that has to give
// the same, and the hardest inputs for it that the rules allow.
import { MATHS } from "../src/swarm/gpu/maths.ts";

let state = 0x9e3779b9;
/** 32 random digits that are the same in every run. */
export function word() {
  state = Math.imul(state ^ (state >>> 15), 0x2c1b3c6d) + 0x9e3779b9;
  const mixed = Math.imul(state ^ (state >>> 12), 0x297a2d39);
  return BigInt((mixed ^ (mixed >>> 15)) >>> 0);
}
/** From 0 to `most`, small and large numbers equally often. */
export function random(most) {
  const bits = word() % BigInt(most.toString(2).length + 1);
  return (((word() << 32n) | word()) & ((1n << bits) - 1n)) % (most + 1n);
}
const times = (count, make) => Array.from({ length: count }, make);
const both = (x) => (word() & 1n ? x : -x);

/** 0, `most`, and all powers of two up to it, with their neighbours. */
function edges(most) {
  const found = new Set([0n, most]);
  for (let p = 1n; p <= most; p *= 2n) for (const x of [p - 1n, p, p + 1n]) if (x <= most) found.add(x);
  return [...found];
}
const signed = (most) => edges(most).flatMap((x) => [x, -x]);
const pairs = (a, b) => a.flatMap((x) => b.map((y) => [x, y]));
const some = (list, count) => times(count, () => list[Number(word() % BigInt(list.length))]);

const floor = (a, b) => (a - (((a % b) + b) % b)) / b;
const limit = (x, low, high) => (x < low ? low : x > high ? high : x);
const digits = (x) => (x === 0n ? 0n : BigInt(x.toString(2).length));
export function root(n) {
  let r = BigInt(Math.floor(Math.sqrt(Number(n))));
  while (r * r > n) r--;
  while ((r + 1n) * (r + 1n) <= n) r++;
  return r;
}

const table = (count, step) =>
  times(count, (_, n) => BigInt(Math.round(2 ** 30 * Math.exp(-n * step))));
const [E0, E1, E2] = [table(32, 1), table(64, 1 / 64), table(64, 1 / 4096)];
export const expneg = (z) => (((E0[z >> 12n] * E1[(z >> 6n) & 63n]) >> 30n) * E2[z & 63n]) >> 30n;
export function silu(g) {
  const size = g < 0n ? -g : g;
  const w = (1n << 45n) / ((1n << 30n) + expneg(limit(size << 4n, 0n, (1n << 17n) - 1n)));
  return (g * (g < 0n ? (1n << 15n) - w : w)) >> 15n;
}

const I32 = [-(1n << 31n), (1n << 31n) - 1n];
const U32 = (1n << 32n) - 1n;
const S62 = 1n << 62n;
const wides = [...signed(S62), ...times(400, () => both(random(S62)))];
const words = [...edges(U32), ...times(400, () => random(U32))];
const ints = [...I32, ...signed(I32[1]), ...times(200, () => both(random(I32[1])))];

/** Divisions with every kind of rest: `by` is what is divided by, below `most`. */
const divisions = (most, quotients, top = 1n << 63n) =>
  [...edges(most), ...times(1500, () => random(most))]
    .filter((by) => by > 0n)
    .flatMap((by) => {
      const tops = [0n, 1n, 2n, quotients - 1n, random(quotients - 1n)].flatMap((q) =>
        [0n, 1n, by / 2n, by - 1n, random(by - 1n)].filter((rest) => rest < by).map((rest) => q * by + rest),
      );
      return tops.filter((x) => x < top).map((x) => [x, by]);
    });

/** Numbers of a norm where the result is close to its limit, or anywhere. */
const norms = times(60000, () => {
  const s = both(random(1n << 22n));
  const gain = both(random((1n << 24n) - 1n));
  const y = 4n + (word() % 17n);
  const top = (s < 0n ? -s : s) * (gain < 0n ? -gain : gain) * (1n << (y - 4n));
  const near = top / (32766n + (word() % 4n)) + (word() % 3n) - 1n;
  return [s, gain, y, limit(word() & 1n ? near : random(1n << 30n), 1n, 1n << 30n)];
});

/**
 * Each entry: the WGSL to call with `a`, `b`, ..., the types of those, the type of the result, the
 * inputs, and what is right. A `wide` is a 64-bit number and a `pair` is two i32.
 */
export const HELPERS = [
  ["add(a, b)", ["wide", "wide"], "wide", pairs(some(wides, 300), some(wides, 300)), (a, b) => a + b],
  ["subtract(a, b)", ["wide", "wide"], "wide", pairs(some(wides, 300), some(wides, 300)), (a, b) => a - b],
  ["less(a, b)", ["wide", "wide"], "bool", pairs(edges(S62), edges(S62)), (a, b) => BigInt(a < b)],
  ["wide(a)", ["i32"], "wide", ints.map((x) => [x]), (a) => a],
  ["times(a, b)", ["u32", "u32"], "wide", pairs(words, words), (a, b) => a * b],
  ["scale(a, b)", ["wide", "u32"], "wide", pairs(some(wides, 400), edges(1n << 26n)), (a, b) => a * b],
  ["up(a, b)", ["wide", "u32"], "wide", pairs(wides, edges(31n)), (a, b) => a << b],
  ["down(a, b)", ["wide", "u32"], "wide", pairs(wides, times(64, (_, s) => BigInt(s))), (a, b) => a >> b],
  ["power(a)", ["u32"], "wide", times(64, (_, s) => [BigInt(s)]), (a) => 1n << a],
  ["round_shift(a, b)", ["wide", "u32"], "wide", pairs(wides, times(62, (_, s) => BigInt(s + 1))), (a, b) => (a + (1n << (b - 1n))) >> b],
  ["fits(a)", ["wide"], "bool", wides.map((x) => [x]), (a) => BigInt(a === BigInt.asIntN(32, a))],
  ["clip(a, b)", ["wide", "i32"], "i32", pairs([...wides, ...signed(32769n)], [8191n, 32767n]), (a, b) => limit(a, -b, b)],
  ["moved(a, b)", ["i32", "wide"], "i32", [
    ...pairs(some(ints, 200), some(wides, 400)),
    ...pairs(ints, [...I32, -1n, 0n, 1n]).map(([x, end]) => [x, end - x]),
    ...ints.flatMap((x) => I32.flatMap((end) => [-1n, 0n, 1n].map((off) => [x, end - x + off]))),
  ], (a, b) => limit(a + b, ...I32)],
  ["whole(a, b)", ["i32", "i32"], "wide", pairs(ints, edges(I32[1])), (a, b) => (a << 16n) + b],
  ["size(a)", ["i32"], "u32", ints.map((x) => [x]), (a) => (a < 0n ? -a : a)],
  ["digits(a)", ["u32"], "u32", words.map((x) => [x]), digits],
  ["quotient(a, b, 17u)", ["wide", "wide"], "u32", divisions((1n << 46n) - 1n, 1n << 17n), (a, b) => a / b],
  ["divide(a, divisor(b))", ["wide", "wide"], "u32", divisions((1n << 46n) - 1n, 1n << 15n), (a, b) => a / b],
  ["root(a)", ["wide"], "u32", [...edges(1n << 30n), ...times(20000, () => random(1n << 30n))]
    .flatMap((r) => [r * r - 1n, r * r, r * r + 1n, r * r + 2n * r]).concat(edges(1n << 60n))
    .filter((n) => n >= 0n && n <= 1n << 60n).map((n) => [n]), root],
  ["over(a, b)", ["wide", "u32"], "wide", pairs(some(wides.filter((x) => x >= 0n), 300), edges(16384n).slice(1)), (a, b) => a / b],
  ["size_of(a, b)", ["wide", "u32"], "u32", pairs(edges(16384n).slice(1), [...edges(1n << 44n), ...times(300, () => random(1n << 44n))])
    .map(([d, mean]) => [d * mean, d]), (a, b) => limit(root((a / b) << 16n), 1n, S62)],
  ["normal(a, b, c, divisor(Wide(d, 0u)))", ["i32", "i32", "u32", "u32"], "i32", norms,
    (s, gain, y, r) => limit(floor(s * gain * (1n << (y - 4n)), r), -32767n, 32767n)],
  ["exp_neg(a)", ["u32"], "u32", times(1 << 17, (_, z) => [BigInt(z)]), expneg],
  ["exp_neg(a)", ["u32"], "u32", edges(U32).map((z) => [z]), (z) => expneg(limit(z, 0n, (1n << 17n) - 1n))],
  ["silu(a)", ["i32"], "i32", times(1 << 16, (_, g) => [BigInt(g) - 32768n]), silu],
  ["score(a, b)", ["wide", "u32"], "i32", pairs([8n, 64n, 128n, 512n], times(3000, () => word()))
    .map(([head, any]) => [both(any % 5n ? random(head * 16382n ** 2n) : head * 16382n ** 2n), limit((1n << 27n) / head, 1n, 1n << 20n)]),
    (sum, ms) => (sum * ms) >> 24n],
  ["share(a, divisor(b))", ["u32", "wide"], "u32", times(60000, () => {
    const total = (1n << 30n) + random((1n << 42n) - (1n << 30n));
    const exact = ((1n + random((1n << 14n) - 1n)) * total) >> 14n; // close to a whole share
    return [limit(word() & 1n ? exact + (word() % 3n) - 1n : random(1n << 30n), 0n, 1n << 30n), total];
  }), (e, total) => (e << 14n) / total],
  ["halves(pack(a))", ["pair"], "pair", pairs(signed(32767n), signed(32767n)).map(([x, y]) => [[x, y]]), (a) => a],
];

const READ = {
  wide: [2, (at) => `Wide(input[${at}], input[${at} + 1u])`],
  u32: [1, (at) => `input[${at}]`],
  i32: [1, (at) => `i32(input[${at}])`],
  pair: [2, (at) => `vec2(i32(input[${at}]), i32(input[${at} + 1u]))`],
};
const WRITE = {
  wide: ["out.x", "out.y"],
  u32: ["out"],
  i32: ["u32(out)"],
  bool: ["select(0u, 1u, out)"],
  pair: ["u32(out.x)", "u32(out.y)"],
};

/** The words in which a number of a type is given to the shader and comes back. */
export function wordsOf(type, x) {
  if (type === "pair") return x.map((y) => Number(BigInt.asUintN(32, y)));
  const low = Number(BigInt.asUintN(32, x));
  return type === "wide" ? [low, Number(BigInt.asUintN(32, x >> 32n))] : [low];
}

/** A shader that calls a helper once per input. */
export function shaderFor(call, takes, gives) {
  let at = 0;
  const lines = takes.map((type, i) => {
    const [size, read] = READ[type];
    at += size;
    return `let ${"abcd"[i]} = ${read(`start + ${at - size}u`)};`;
  });
  const writes = WRITE[gives].map((value, i) => `output[id.x * ${WRITE[gives].length}u + ${i}u] = ${value};`);
  return /* wgsl */ `
${MATHS}
@group(0) @binding(0) var<storage, read> input: array<u32>;
@group(0) @binding(1) var<storage, read_write> output: array<u32>;

@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let start = id.x * ${at}u;
  if (start >= arrayLength(&input)) {
    return;
  }
  ${lines.join("\n  ")}
  let out = ${call};
  ${writes.join("\n  ")}
}`;
}
