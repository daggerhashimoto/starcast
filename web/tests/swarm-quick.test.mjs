// The engine comes in two files. They have to do exactly the same, whatever the numbers are.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Engine, bytesOf, join, sameBytes } from "../src/swarm/engine.ts";
import { isExact, isKnown } from "../src/swarm/quick.ts";
import { compare, hex, loadEngine, openSlice, reference, tiny } from "./swarm.mjs";

const [usual, quick] = await Promise.all(["engine", "engine-quick"].map(loadEngine));

const list = (count, value) => Array.from({ length: count }, (_, i) => value(i));

/** Below a limit. The same numbers come in every run. */
let seed = 2463534242;
function random(below) {
  seed ^= seed << 13;
  seed ^= seed >>> 17;
  seed ^= seed << 5;
  return (seed >>> 0) % below;
}
const any = (values) => values[random(values.length)];

/** Multiplies a row with rows of weights in the engine and in plain arithmetic. */
function check(x, rows, what) {
  const heads = rows.map((row) => bytesOf(Int8Array.from([...list(8, () => 0), ...row])));
  const out = quick.call((e) => e.products(x.length), join(bytesOf(Int16Array.from(x)), ...heads));
  const right = rows.map((row) => BigInt(row.reduce((sum, w, i) => sum + w * x[i], 0)));
  assert.deepEqual([...new BigInt64Array(out.buffer)], right, what);
}

test("every weight times every digit is right", () => {
  // A number is `low + 128 * high - 8192`. The digit is the low one in half of the places and the high one in the others.
  const rows = list(256, (w) => list(16, () => w - 128));
  for (let digit = 0; digit < 128; digit++) check(list(16, (i) => (i % 2 ? digit : 128 * digit) - 8192), rows, `${digit}`);
});

test("the largest numbers are right in rows of any length", () => {
  const numbers = [-32768, -8193, -8192, -8191, -1, 0, 1, 8191, 8192, 32767];
  for (const columns of [1, 15, 16, 17, 960, 1536, 16384, 24575]) {
    const rows = [-128, -1, 127].map((w) => list(columns, () => w));
    rows.push(list(columns, (i) => (i % 2 ? 127 : -128)), list(columns, (i) => (i % 4 < 2 ? 127 : -128)));
    for (const x of numbers) check(list(columns, () => x), rows, `${columns} times ${x}`);
  }
});

test("random numbers are right, with any share of large ones among them", () => {
  const large = [-32768, -8193, 8192, 32767];
  for (let i = 0; i < 400; i++) {
    const share = any([0, 0.01, 0.05, 0.1, 1]);
    const number = any([() => random(16384) - 8192, () => any([-8192, -1, 0, 8191])]);
    const weight = any([() => random(256) - 128, () => any([-128, 127])]);
    const x = list(1 + random(any([40, 1000])), () => (random(100) < 100 * share ? any(large) : number()));
    check(x, list(1 + random(9), () => list(x.length, weight)), `row ${i}`);
  }
});

test("both files sign the same", async () => {
  for (const batch of [1, 7, reference.tokens.length]) await compare(quick, tiny, reference, batch);

  const key = usual.becomeDevice(new Uint8Array(32).fill(4));
  assert.deepEqual(quick.becomeDevice(new Uint8Array(32).fill(4)), key);
  const slices = await Promise.all([usual, quick].map((engine) => openSlice(engine, 1, 5)));
  const limit = 2 ** 25;
  const values = [() => random(2 * limit) - limit, () => any([-limit, limit]), () => random(200) - 100, () => (random(50) ? 0 : limit)];
  for (const [batch, value] of [...values, ...values].entries()) {
    const rows = Int32Array.from({ length: 9 * tiny.d }, value);
    const [a, b] = slices.map((slice) => [slice.run(9 * batch, rows, 0), slice.works(9 * batch, key)]);
    assert.ok(a.every((part, i) => sameBytes(bytesOf(part), bytesOf(b[i]))), `batch ${batch}`);
  }
});

test("a page takes the usual file if anything is wrong with the quicker one", async (t) => {
  assert.deepEqual([isKnown(), isExact(quick)], [true, true]);
  assert.equal(isExact({ call: () => new Uint8Array(24) }), false);

  const right = readFileSync(new URL("../src/swarm/engine.wasm", import.meta.url));
  const fetched = [];
  let answer;
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async ({ pathname }) => {
    fetched.push(pathname.split("/").at(-1));
    const headers = { "Content-Type": "application/wasm" };
    return pathname.endsWith("quick.wasm") ? answer(headers) : new Response(right, { headers });
  });
  const answers = [
    () => Promise.reject(new TypeError("no connection")),
    () => new Response("<!doctype html>", { headers: { "Content-Type": "text/html" } }),
    (headers) => new Response("nonsense", { headers }),
    (headers) => new Response(right, { headers }),
  ];
  for (answer of answers) {
    const engine = await Engine.fetch();
    assert.equal(hex(engine.fingerprint(tiny.model)), reference.model);
    assert.deepEqual(fetched.splice(0), ["engine-quick.wasm", "engine.wasm"]);
  }
  t.mock.method(WebAssembly, "validate", () => false);
  await Engine.fetch();
  assert.deepEqual(fetched, ["engine.wasm"]);
});
