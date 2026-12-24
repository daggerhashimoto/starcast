/** The shader that hashes what a run leaves behind, section 4 of docs/SWARM.md. */

import { DATA, RUN, constants, uses, type Layout } from "./layout.ts";
import type { Shape } from "./shape.ts";

const ROUND = `
  428a2f98 71374491 b5c0fbcf e9b5dba5 3956c25b 59f111f1 923f82a4 ab1c5ed5 d807aa98 12835b01 243185be 550c7dc3
  72be5d74 80deb1fe 9bdc06a7 c19bf174 e49b69c1 efbe4786 0fc19dc6 240ca1cc 2de92c6f 4a7484aa 5cb0a9dc 76f988da
  983e5152 a831c66d b00327c8 bf597fc7 c6e00bf3 d5a79147 06ca6351 14292967 27b70a85 2e1b2138 4d2c6dfc 53380d13
  650a7354 766a0abb 81c2c92e 92722c85 a2bfe8a1 a81a664b c24b8b70 c76c51a3 d192e819 d6990624 f40e3585 106aa070
  19a4c116 1e376c08 2748774c 34b0bcb5 391c0cb3 4ed8aa4a 5b9cca4f 682e6ff3 748f82ee 78a5636f 84c87814 8cc70208
  90befffa a4506ceb bef9a3f7 c67178f2`.trim().split(/\s+/);

const sixteen = (line: (k: number) => string) => Array.from({ length: 16 }, (_, k) => line(k)).join("\n");

const turns = (x: string, ...by: number[]) => by.map((n) => `turn(${x}, ${n}u)`).join(" ^ ");

/** The next word of the schedule, in place of the one 16 before it. */
const extend = (k: number) => {
  const [x, y] = [`w${(k + 1) % 16}`, `w${(k + 14) % 16}`];
  return `w${k} += w${(k + 9) % 16} + (${turns(x, 7, 18)} ^ (${x} >> 3u)) + (${turns(y, 17, 19)} ^ (${y} >> 10u));`;
};

/** A round. The eight letters move on by one each time, so after 16 rounds they are back in place. */
const round = (k: number) => {
  const [a, b, c, d, e, f, g, h] = Array.from({ length: 8 }, (_, i) => "abcdefgh"[(i - (k % 8) + 8) % 8]);
  return `x = ${h} + (${turns(e, 6, 11, 25)}) + (${g} ^ (${e} & (${f} ^ ${g}))) + ROUND[k + ${k}u] + w${k};
    ${d} += x;
    ${h} = x + (${turns(a, 2, 13, 22)}) + ((${a} & ${b}) | (${c} & (${a} | ${b})));`;
};

/** What the four passes over the data hash. Each one uses what the ones before it found. */
const [ROWS, CHAINS, LISTS, BODIES] = [0, 1, 2, 3];
export const PASSES = [ROWS, CHAINS, LISTS, BODIES];

/** Hashes that one workgroup works on. */
const SIDE = 64;

/** Entries of a layer's list that hash a whole row. The others are parts of the values. */
const kinds = ({ entries, groups, parts }: Shape) => entries - groups * parts;

/** Chains in a layer. */
export const links = ({ groups, parts }: Shape) => groups * (1 + parts);

/** Workgroups for a pass over `count` positions. The shader counts its work in the same way. */
export function hashers({ shape, layers }: Layout, pass: number, count: number): number {
  const work = {
    [ROWS]: count * (layers * kinds(shape) + 2),
    [CHAINS]: layers * links(shape),
    [LISTS]: count * layers,
    [BODIES]: 2 * count,
  };
  return Math.ceil(work[pass] / SIDE);
}

export const hashing = (shape: Shape) => /* wgsl */ `
${constants(shape)}
${uses(RUN, "<uniform> kind: u32", DATA, "<storage, read_write> chains: array<u32>")}

const KINDS = ${kinds(shape)}u; // entries of a layer's list that hash a whole row
const LINKS = ${links(shape)}u; // chains in a layer

fn work() -> u32 {
  switch kind {
    case ${ROWS}u: { return run.count * (run.layers * KINDS + 2u); }
    case ${CHAINS}u: { return run.layers * LINKS; }
    case ${LISTS}u: { return run.count * run.layers; }
    default: { return 2u * run.count; }
  }
}

const ROUND = array<u32, 64>(${ROUND.map((x) => `0x${x}u`).join(", ")});

fn turn(x: u32, n: u32) -> u32 {
  return (x >> n) | (x << (32u - n));
}

// SHA-256 reads and writes the high byte of a word first.
fn swap(x: u32) -> u32 {
  return (turn(x, 8u) & 0xff00ff00u) | (turn(x, 24u) & 0x00ff00ffu);
}

fn compress(state: array<u32, 8>, words: array<u32, 16>) -> array<u32, 8> {
  ${"abcdefgh".split("").map((letter, i) => `var ${letter} = state[${i}];`).join(" ")}
  ${sixteen((k) => `var w${k} = words[${k}];`)}
  var x: u32;
  for (var k = 0u; k < 64u; k += 16u) {
    if (k > 0u) {
      ${sixteen(extend)}
    }
    ${sixteen(round)}
  }
  return array(${"abcdefgh".split("").map((letter, i) => `state[${i}] + ${letter}`).join(", ")});
}

struct Job {
  at: u32,     // where the row starts
  words: u32,  // its length
  to: u32,     // where its hash goes
}

fn hash(job: Job, before: array<u32, 8>, has_before: bool) -> array<u32, 8> {
  let front = select(0u, 8u, has_before);
  let words = front + job.words;
  let blocks = (words + 18u) / 16u; // one more word for the end mark and two for the length
  var ahead = before;
  var state = array<u32, 8>(
    0x6a09e667u, 0xbb67ae85u, 0x3c6ef372u, 0xa54ff53au, 0x510e527fu, 0x9b05688cu, 0x1f83d9abu, 0x5be0cd19u
  );
  for (var b = 0u; b < blocks; b++) {
    var x: array<u32, 16>;
    for (var k = 0u; k < 16u; k++) {
      let n = 16u * b + k;
      if (n < front) {
        x[k] = ahead[n];
      } else if (n < words) {
        x[k] = swap(data[job.at + n - front]);
      } else if (n == words) {
        x[k] = 0x80000000u;
      } else if (n == 16u * blocks - 1u) {
        x[k] = 32u * words;
      } else {
        x[k] = 0u;
      }
    }
    state = compress(state, x);
  }
  return state;
}

// The hashes of a position: in, base, one per layer, body, sum, and then the lists.
fn result(i: u32) -> u32 {
  return run.results + i * 8u * (4u + run.layers * (1u + ENTRIES));
}

fn entry(layer: u32, i: u32, e: u32) -> u32 {
  return result(i) + 8u * (4u + run.layers + layer * ENTRIES + e);
}

// Where the rows that come after the scores start, and their lengths.
const AFTER_SCORES = array<vec2<u32>, 5>(
  vec2(Z, HEADS * HEAD / 2u), vec2(XM, D), vec2(G, FF / 2u), vec2(U, FF / 2u), vec2(XO, D)
);

// First the rows of all layers, those of the same kind together, because they take equally long.
// Then the row that enters the slice, and the token, which only counts if the slice starts with words.
fn row_job(n: u32) -> Job {
  let i = n % run.count;
  let which = n / run.count;
  let layer = which % run.layers;
  let kind = which / run.layers;
  let row = block(layer + 1u, i);
  if (which == run.layers * KINDS) {
    return Job(block(0u, i) + XO, D, result(i) + 8u);
  }
  if (which > run.layers * KINDS) {
    return Job(run.tokens + i, 1u, result(i));
  }
  if (kind < GROUPS) {
    return Job(row + K + kind * (HEAD / 2u), HEAD / 2u, entry(layer, i, kind));
  }
  let to = entry(layer, i, kind + GROUPS * PARTS);
  if (kind == GROUPS) {
    return Job(row, HEADS * HEAD / 2u, to);
  }
  let head = kind - GROUPS - 1u;
  if (head < HEADS) {
    return Job(scores_of(layer + 1u, i, head), run.start + i + 1u, to);
  }
  let rest = AFTER_SCORES[head - HEADS];
  return Job(row + rest.x, rest.y, to);
}

// The next link of a chain. The first pass left the hash of the keys in the place of their chain.
fn chain_job(n: u32, i: u32) -> Job {
  let layer = n / LINKS;
  let e = n % LINKS;
  if (e < GROUPS) {
    return Job(entry(layer, i, e), 8u, entry(layer, i, e));
  }
  let group = (e - GROUPS) / PARTS;
  let part = (e - GROUPS) % PARTS;
  let at = block(layer + 1u, i) + V + group * (HEAD / 2u) + 16u * part;
  return Job(at, min(16u, HEAD / 2u - 16u * part), entry(layer, i, e));
}

fn list_job(n: u32) -> Job {
  let i = n % run.count;
  let layer = n / run.count;
  return Job(entry(layer, i, 0u), 8u * ENTRIES, result(i) + 16u + 8u * layer);
}

// First all bodies, which start with the key of the device, and then the sums, which are the same without it.
fn body_job(n: u32) -> Job {
  let at = result(n % run.count) + 8u;
  let words = 8u + 8u * run.layers;
  return Job(at, words, at + words + 8u * (n / run.count));
}

@compute @workgroup_size(${SIDE})
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let n = id.x;
  let chained = kind == ${CHAINS}u;
  let keyed = kind == ${BODIES}u && n < run.count;
  if (n >= work()) {
    return;
  }
  var digest: array<u32, 8>; // at first what comes before the row
  for (var k = 0u; k < 8u; k++) {
    if (chained) {
      digest[k] = swap(chains[8u * n + k]);
    } else if (keyed) {
      digest[k] = swap(run.key[k / 4u][k % 4u]);
    }
  }
  for (var i = 0u; i < select(1u, run.count, chained); i++) {
    var job: Job;
    switch kind {
      case ${ROWS}u: { job = row_job(n); }
      case ${CHAINS}u: { job = chain_job(n, i); }
      case ${LISTS}u: { job = list_job(n); }
      default: { job = body_job(n); }
    }
    digest = hash(job, digest, chained || keyed);
    for (var k = 0u; k < 8u; k++) {
      data[job.to + k] = swap(digest[k]);
    }
  }
  if (chained) {
    for (var k = 0u; k < 8u; k++) {
      chains[8u * n + k] = swap(digest[k]);
    }
  }
}
`;
