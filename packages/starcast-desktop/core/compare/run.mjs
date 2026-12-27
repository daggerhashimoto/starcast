/**
 * Runs the real TypeScript of `starcast-protocol` and this crate over the same inputs, and compares every
 * result and every error, message included.
 *
 *     node compare/run.mjs [number of inputs] [seed]
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { makeCases } from "./cases.mjs";
import { playChannel } from "./channels.mjs";
import { makeRandom } from "./random.mjs";
import { errorJson, operations } from "./typescript.mjs";

const count = Number(process.argv[2] ?? 120_000);
const seed = Number(process.argv[3] ?? 20_261_227);
const random = makeRandom(seed);

const cases = [];
const tally = {};
const note = (name, field) => {
  tally[name] ??= { same: 0, refused: 0, different: 0 };
  tally[name][field]++;
};

for (const args of makeCases(random, count)) {
  const [op, ...rest] = args;
  let expected;
  try {
    expected = { ok: await operations[op](...rest) };
  } catch (err) {
    expected = { err: errorJson(err) };
  }
  if (expected.err) note(op, "refused");
  cases.push({ args, expected: JSON.stringify(expected) });
}

let stricter = 0;
const outcomes = {};
for (let i = 0; i < count / 20; i++) {
  const { args, expected, stricter: times, results } = await playChannel(random);
  stricter += times;
  for (const { outcome } of results) {
    const name = outcome === null ? "went well" : Array.isArray(outcome) ? outcome.join(": ") : `refused: ${outcome.code}`;
    outcomes[name] = (outcomes[name] ?? 0) + 1;
  }
  cases.push({ args, expected: JSON.stringify(expected) });
}

const cargo = ["run", "--quiet", "--example", "compare"];
const rust = spawn("cargo", cargo, { cwd: fileURLToPath(new URL("..", import.meta.url)), stdio: ["pipe", "pipe", "inherit"] });
const ended = new Promise((resolve) => rust.on("close", resolve));
rust.stdin.on("error", () => {});
rust.stdin.end(cases.map(({ args }) => `${JSON.stringify(args)}\n`).join(""));

let at = 0;
let shown = 0;
for await (const answer of createInterface({ input: rust.stdout })) {
  const { args, expected } = cases[at++];
  if (answer === expected) {
    note(args[0], "same");
    continue;
  }
  note(args[0], "different");
  if (shown++ < 25) {
    const cut = (text) => (text.length > 1_500 ? `${text.slice(0, 1_500)}…` : text);
    let i = 0;
    while (answer[i] === expected[i]) i++;
    console.log(`\n${cut(JSON.stringify(args))}\n  TypeScript …${cut(expected.slice(Math.max(0, i - 40)))}\n  Rust       …${cut(answer.slice(Math.max(0, i - 40)))}`);
  }
}
const status = await ended;
if (at < cases.length) console.log(`\nThe Rust gave up on ${JSON.stringify(cases[at].args).slice(0, 1_500)}`);
console.table(tally);
console.log("How the steps of the channels ended:", outcomes);
const different = Object.values(tally).reduce((sum, { different }) => sum + different, 0);
console.log(`Seed ${seed}: ${at} of ${cases.length} inputs compared, ${different} different.`);
console.log(`In ${stricter} replies the Rust was stricter on purpose, see compare/channels.mjs.`);
process.exit(status === 0 && at === cases.length && different === 0 ? 0 : 1);
