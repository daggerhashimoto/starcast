// The engine for graphics cards gives the same numbers as the reference, bit for bit.
//
// SWARM_BROWSERS=Chrome,WebKit picks some of the browsers. SwiftShader works without a graphics card
// and is slow, so it only does everything if it is picked. SWARM_MODELS=<folder> with converted models
// in it (`135m`, `1b`) also compares those.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fitting, layoutOf } from "../src/swarm/gpu/layout.ts";
import { ownSizes } from "../src/swarm/gpu/program.ts";
import { invent, rightFor } from "../src/swarm/gpu/self-test.ts";
import { shapeOf } from "../src/swarm/gpu/shape.ts";
import { sizeOf } from "../src/swarm/gpu/weights.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { BROWSERS, openGpu } from "./swarm-gpu.mjs";
import { HELPERS, shaderFor, wordsOf } from "./swarm-gpu-maths.mjs";
import { EXTREMES, KEY, STRANGERS, aimedRows, folder, given, manyWords, onCpu, sameWork, strangeRows } from "./swarm-gpu-models.mjs";
import { hex, loadEngine, openSlice, reference } from "./swarm.mjs";

const browsers = process.env.SWARM_BROWSERS?.split(",") ?? Object.keys(BROWSERS);
const models = process.env.SWARM_MODELS && pathToFileURL(`${process.env.SWARM_MODELS}/`);
const tokens = Uint32Array.from(reference.tokens);

const tiny = folder("tiny", new URL("../../testdata/swarm/tiny/", import.meta.url));

const steps = (count, size) =>
  Array.from({ length: Math.ceil(count / size) }, (_, k) => [k * size, Math.min(size, count - k * size)]);

/** Batches of several sizes, and single positions. */
const mixture = (count) => [
  steps(count, 32),
  [...steps(9, 1), ...steps(count - 9, 29).map(([from, n]) => [from + 9, n])],
];

/** Compares a helper with BigInt for all its inputs. */
async function attack(gpu, [call, takes, gives, inputs, right]) {
  const input = Uint32Array.from(inputs.flatMap((given) => given.flatMap((x, i) => wordsOf(takes[i], x))));
  const expected = inputs.map((given) => wordsOf(gives, right(...given)));
  const width = expected[0].length;
  const size = width * inputs.length;
  const found = await gpu.call("compute", { code: shaderFor(call, takes, gives), input, size, groups: Math.ceil(inputs.length / 64) });
  const wrong = expected.findIndex((words, k) => words.some((word, i) => word !== found[k * width + i]));
  if (wrong >= 0) {
    const got = [...found.slice(wrong * width, (wrong + 1) * width)];
    assert.fail(`${call} of ${inputs[wrong]}: got words ${got}, right are ${expected[wrong]}`);
  }
}

/** On a slow graphics card, or on a busy one, the engine splits its work up like this. */
const SLOW = [1e6];
const UNEVEN = [0, 130, 900, 40, 0, 2500, 60, 300, 5];

/** Runs a model on both engines and compares every hash of every position. Returns the sizes of the batches. */
async function compare(gpu, model, { cuts, plans, input, asked = 0, limit, ticks, isCurious }) {
  gpu.models.set(model.name, model);
  const right = await onCpu(model, cuts, input, asked);
  const { name, manifest } = model;
  const results = await gpu.call("run", { model: name, manifest, cuts, plans, input, asked, limit, ticks, isCurious });
  results.forEach((found, k) => sameWork(found, right, `${name}, plan ${k} in batches of ${found.sizes}`));
  return results.map(({ sizes }) => sizes);
}

test("the self-test knows what is right for every model of the swarm", async () => {
  for (const { name, config } of MODELS) {
    const { config: own, sections, runs, key } = invent(Object.values(config));
    const model = given(name, own, sections);
    const slices = [];
    for (const lo of [0, 1]) slices.push(await openSlice(await loadEngine(), lo, own[1], model));
    const all = createHash("sha256");
    for (const { lo, from, input, asked } of runs) {
      slices[lo].run(from, input, asked);
      all.update(slices[lo].works(from, key));
    }
    assert.equal(rightFor(Object.values(config)), all.digest("hex"), name);
  }
});

// A graphics card says nothing when a shader leaves its buffers. The numbers are just wrong.
test("no batch is too large for its buffers", () => {
  const [longTalk, manyHeads] = [[8, 2, 2, 1, 8, 8, 5, 4096, 1], [8, 3, 256, 64, 8, 4, 3, 300, 1]];
  for (const config of [...MODELS.map(({ config }) => Object.values(config)), longTalk, manyHeads]) {
    const { heads, layers, positions } = shapeOf(config);
    for (const limit of [2 ** 27, 2 ** 24]) {
      const layout = layoutOf(shapeOf(config), layers, limit);
      const { data, shares } = ownSizes(layout);
      assert.ok(data <= limit);
      for (let from = 0; from < positions; from++) {
        for (const wanted of [1, 7, positions]) {
          const count = fitting(layout, from, Math.min(wanted, positions - from));
          const scores = count * heads * (from + count); // in every layer
          const fits = count > 0 && 4 * scores <= shares && 4 * (layout.scores + layers * scores) <= data;
          assert.ok(fits, `${count} positions from ${from} on, ${config} in ${limit} bytes`);
        }
      }
    }
  }
});

describe("the engine for graphics cards", { concurrency: true }, () => {
  for (const name of browsers) {
    test(name, async (t) => {
      const gpu = await openGpu(name);
      if (typeof gpu === "string") return t.skip(gpu);
      t.after(gpu.close);
      const skip = name === "SwiftShader" && !process.env.SWARM_BROWSERS && "too slow, unless it is picked";

      await t.test("every step of the arithmetic matches BigInt", async () => {
        for (const helper of HELPERS) await attack(gpu, helper);
      });

      await t.test("the tiny model matches the reference, whole and in slices", async () => {
        const count = tokens.length;
        // The second one goes back into a batch whose hashes are not there yet.
        const goingBack = [[0, 6], [4, 5], [9, 1], [4, 1], [5, 30], [35, 1], [36, 1], [20, 32], [51, count - 51]];
        const plans = [steps(count, 1), steps(count, 7), [[0, count]], goingBack, [[0, 3], [0, count]]];
        const asked = reference.prompt - 1;
        const cuts = [0, 2, 5];
        const right = await onCpu(tiny, cuts, tokens, asked);
        const sizes = await compare(gpu, tiny, { cuts, plans, input: tokens, asked });
        const planned = plans.map((plan) => plan.flatMap(([, n]) => [1, 2].flatMap(() => steps(n, 32).map(([, size]) => size))));
        assert.deepEqual(sizes, planned, "the batches have the sizes that this test is about");
        for (const [k, { positions }] of reference.slices.entries()) {
          const works = positions.map((p) => p.in + p.out + p.body + p.sum);
          assert.deepEqual(right.works[k].map(hex), works, "the engine for processors matches the reference too");
        }
        await compare(gpu, tiny, { cuts: [0, 5], plans: [[[0, 5], [5, 1], [6, count - 6]]], input: tokens, asked: 40 });
        await compare(gpu, tiny, { cuts: [0, 1, 4, 5], plans: [steps(count, 20)], input: tokens });
        await compare(gpu, tiny, { cuts, plans: [goingBack, steps(count, 7)], input: tokens, asked, isCurious: true });
        for (const ticks of [SLOW, UNEVEN]) {
          const [some, others] = await compare(gpu, tiny, { cuts: [0, 5], plans: [[[0, count]], goingBack], input: tokens, ticks });
          assert.ok(new Set([...some, ...others]).size > (ticks === SLOW ? 1 : 5), `batches of ${some}, ${others}`);
        }
      });

      await t.test("small buffers change nothing", { skip }, async () => {
        const plans = [steps(tokens.length, 32), steps(tokens.length, 3)];
        for (const limit of [900_000, 170_000]) await compare(gpu, tiny, { cuts: [0, 1, 5], plans, input: tokens, limit });
        // Here the matrices for gate and up take three buffers, and the one after them two.
        const long = EXTREMES[2]();
        await compare(gpu, long, { cuts: [0, 2], plans: [steps(48, 9)], input: long.words, limit: 200_000 });
        // Here both tables of words take three, which end at 1088 and 2176.
        const words = Uint32Array.of(0, 1087, 1088, 2175, 2176, 2999, 1, 2, 3, 4, 1085, 1090, 2173, 2178, 1500, 2997);
        await compare(gpu, manyWords(), { cuts: [0, 1], plans: [steps(16, 5), steps(16, 1)], input: words, limit: 70_000 });
      });

      await t.test("models at the limits of the rules match the engine for processors", async () => {
        for (const make of skip ? EXTREMES.slice(0, 2) : EXTREMES) {
          const model = make();
          const { layers, positions } = model.shape;
          await compare(gpu, model, { cuts: [0, layers], plans: mixture(positions), input: model.words });
          await compare(gpu, model, { cuts: [1, layers], plans: [[[0, positions]]], input: model.rows, asked: 3, ticks: UNEVEN });
        }
      });

      await t.test("a stranger may send any rows", async () => {
        for (const make of skip ? STRANGERS.slice(0, 1) : STRANGERS) {
          const model = make();
          const count = model.rows.length / model.shape.d;
          for (const cuts of [[1, 2, 3], [2, 3]]) {
            await compare(gpu, model, { cuts, plans: mixture(count), input: model.rows });
          }
        }
      });

      await t.test("what makes no sense is refused, and does no harm", async () => {
        const model = EXTREMES[0]();
        gpu.models.set(model.name, model);
        const { vocab, positions } = model.shape;
        const good = Uint32Array.from({ length: 5 }, (_, t) => t);
        const bad = Uint32Array.from({ length: 40 }, (_, t) => (t === 39 ? vocab : 1));
        const tries = [[0, bad], [1, good], [-1, good], [0, new Uint32Array(0)], [0, new Uint32Array(positions + 1)]];
        const { said, works } = await gpu.call("refuse", { model: model.name, manifest: model.manifest, tries, good });
        assert.deepEqual(said, [
          "The model has no such token.",
          "Position 0 is missing.",
          "Position 0 is missing.",
          "The input has the wrong length.",
          "The conversation is too long for this model.",
        ]);
        const right = await onCpu(model, [0, model.shape.layers], good);
        assert.deepEqual(hex(works), right.works[0].map(hex).join(""));
      });

      await t.test("a model that breaks a rule is not loaded", async () => {
        const model = EXTREMES[0]();
        const { config } = model.manifest;
        const { d, layers } = model.shape;
        const refusal = async ({ section = model.section, config: other = config, hi = layers }) => {
          gpu.models.set("broken", { section });
          const { said, left } = await gpu.call("load", { model: "broken", manifest: { ...model.manifest, config: other }, lo: 0, hi });
          assert.equal(left, 4 + layers, "nothing of it stays");
          return said;
        };
        const row = 2 * (4 + 4 * d); // where the weight rows of a layer start
        for (const [index, at, kind, numbers] of [
          [0, 0, "Int32", [-1, 2 ** 26 + 1]],
          [1, 4, "Int32", [0, 16, 63]],
          [2, 2, "Int16", [-16385, 16385]],
          [3, 0, "Int32", [3, 21]],
          [3, 4 * d, "Int32", [-(2 ** 24), 2 ** 24]],
          [4, row, "Int32", [-1, 2 ** 26 + 1]],
          [5, row + 4, "Int32", [16, 63]],
        ]) {
          for (const number of numbers) {
            const section = (i) => {
              const part = Buffer.from(model.section(i));
              if (i === index) part[`write${kind}LE`](number, at);
              return part;
            };
            assert.equal(await refusal({ section }), "A part of the model breaks a limit of the rules.", `${number} in section ${index}`);
          }
        }
        assert.equal(await refusal({ section: (i) => model.section(i).subarray(i) }), "A part of the model has the wrong length.");
        assert.equal(await refusal({ hi: layers + 1 }), "The model has no such layers.");
        const large = config.with(8, 2 ** 20 + 1);
        assert.equal(await gpu.call("refused", { config: large }), "The model's config breaks a limit of the rules.");
        const odd = config.with(0, 14);
        assert.match(await gpu.call("refused", { config: odd }), /^The graphics card needs a model whose d and ff are multiples of 4/);
        assert.equal(await gpu.call("refused", { config, key: KEY.slice(1) }), "The key of a device has 32 bytes.");
        assert.equal(await refusal({}), "fine");
      });

      await t.test("slices of the same model share their sections", async () => {
        const narrow = EXTREMES[0]();
        const { d, vocab } = tiny.shape;
        const count = 30;
        const any = (make, length) => [1, 2].map((seed) => make.from({ length }, (_, i) => (i * i * 7919 + seed * i * 131) % vocab));
        for (const [models, spans, inputs, sections] of [
          [[tiny, tiny], [[0, 3], [0, 5]], any(Uint32Array, count), [[0, 2, 4, 5, 6], [7, 8, 1, 3]]],
          [[tiny, tiny], [[1, 4], [2, 5]], any(Int32Array, count * d), [[2, 5, 6, 7], [8, 1, 3]]],
          [[tiny, tiny], [[1, 4], [1, 4]], any(Int32Array, count * d), [[2, 5, 6, 7], []]],
          // Another model has the same numbers for its sections, but nothing in common.
          [[tiny, narrow], [[1, 2], [0, 2]], [any(Int32Array, count * d)[0], narrow.words.slice(0, count)], [[2, 5], [0, 2, 4, 5, 1, 3]]],
        ]) {
          for (const model of models) gpu.models.set(model.name, model);
          const known = models.map(({ name, manifest }) => ({ name, manifest }));
          const found = await gpu.call("share", { models: known, spans, inputs, count, size: 7 });
          assert.deepEqual(found.missing, sections);
          assert.deepEqual(found.loaded, sections);
          assert.deepEqual(found.left, models.map(({ shape }) => 4 + shape.layers), "nothing stays when both are closed");
          for (const k of [0, 1]) {
            const right = await onCpu(models[k], spans[k], inputs[k]);
            assert.deepEqual(found.works[k].map(hex), right.works[0].map(hex), `slice ${k} of ${spans.join(" and ")}`);
          }
        }
      });

      await t.test("three workers use the graphics card at the same time", { skip }, async () => {
        gpu.models.set(tiny.name, tiny);
        const workers = [0, 1, 2];
        await Promise.all(workers.slice(1).map((worker) => gpu.call("open", KEY, worker)));
        const cuts = [0, 3, 5];
        const inputs = workers.map((worker) => tokens.map((token, i) => (token + 97 * worker * i) % tiny.shape.vocab));
        const plans = [steps(tokens.length, 1), steps(tokens.length, 5), steps(tokens.length, 32)];
        const found = await Promise.all(
          workers.map((worker) => gpu.call("run", { model: "tiny", manifest: tiny.manifest, cuts, plans, input: inputs[worker] }, worker)),
        );
        for (const worker of workers) {
          const right = await onCpu(tiny, cuts, inputs[worker]);
          for (const results of found[worker]) sameWork(results, right, `worker ${worker}`);
        }
      });

      await t.test("the graphics card never gets too much at once", { skip }, async () => {
        gpu.models.set(tiny.name, tiny);
        const pace = (count, ticks) => gpu.call("pace", { model: "tiny", manifest: tiny.manifest, input: tokens, count, ticks });
        const fast = await pace(1, [0]);
        assert.deepEqual(fast.sizes, [8, 8, 32, tokens.length - 48]);
        const slow = await pace(1, SLOW);
        assert.deepEqual(slow.sizes, [8, 8, ...steps(tokens.length - 16, 4).map(([, size]) => size)]);
        const many = await pace(5, [0]);
        assert.equal(many.sizes.reduce((sum, size) => sum + size), 5 * tokens.length);
        for (const { most } of [fast, slow, many]) assert.equal(most, 4, "results of two batches");
      });

      // WebKit gives up on a graphics card when something had to wait for three seconds.
      const waits = name === "SwiftShader" && "too slow, and it has no such limit";
      await t.test("many long conversations do not lose the graphics card", { skip: waits }, async () => {
        const [alone, ...together] = await gpu.call("flood", { config: Object.values(MODELS.at(-1).config), ms: 5000 });
        assert.deepEqual(together.map(hex), together.map(() => hex(alone)));
      });

      await t.test("the self-test tells good from bad", async () => {
        const configs = MODELS.map(({ config }) => Object.values(config)).slice(0, skip ? 1 : undefined);
        const mistakes = [["+ 8192)", "+ 8191)"], ["0x428a2f98u", "0x428a2f99u"], ["b.z < a.z", "b.z > a.z"], ["fn main(", "fn main(("]];
        const { good, bad } = await gpu.call("examine", { configs, mistakes });
        assert.deepEqual(good, configs.map(() => true));
        assert.deepEqual(bad, mistakes.flatMap(() => [false, false]));
      });

      await t.test("the speed foretells how long a word takes", async () => {
        gpu.models.set(tiny.name, tiny);
        for (const [lo, hi] of [[1, 2], [1, 4]]) {
          const { speed, fixed, took, left } = await gpu.call("measure", { model: tiny.name, manifest: tiny.manifest, lo, hi });
          const foretold = fixed + ((hi - lo) * sizeOf(tiny.shape, 4)) / speed / 1000;
          assert.ok(Math.abs(foretold - took) < 0.05 * took, `${foretold} ms instead of ${took}`);
          assert.equal(left, 0, "buffers that were not freed");
        }
        const configs = MODELS.map(({ config }) => Object.values(config)).slice(0, skip ? 1 : undefined);
        for (const { speed, fixed } of await gpu.call("speeds", { configs })) {
          assert.ok(Number.isInteger(speed) && speed > 0 && fixed >= 0, `${speed} million weights per second and ${fixed} ms`);
        }
      });

      await t.test("the memory is what was foretold", { skip }, async () => {
        for (const model of [tiny, EXTREMES[2](), manyWords()]) {
          gpu.models.set(model.name, model);
          const { layers } = model.shape;
          for (const [lo, hi, limit] of [[0, layers], [0, 1], [layers - 1, layers], [0, layers, 200_000]]) {
            const given = { model: model.name, manifest: model.manifest, lo, hi, limit };
            const { bytes, sections, own } = await gpu.call("memory", given);
            assert.equal(sections.reduce((sum, [, size]) => sum + size, own), bytes, `${model.name} ${lo} to ${hi}`);
          }
        }
      });

      await t.test("a graphics card without enough memory is noticed", { skip }, async () => {
        const model = EXTREMES[0]();
        gpu.models.set(model.name, model);
        const { said, missing, calls } = await gpu.call("starve", { model: model.name, manifest: model.manifest, step: 3 });
        assert.deepEqual(said, [...steps(calls, 3).map(() => "failed"), "fine"]);
        assert.deepEqual(missing, said.map(() => 4 + model.shape.layers), "nothing stays");
      });

      await t.test("whatever goes wrong, what comes back is right", { skip }, async () => {
        gpu.models.set(tiny.name, tiny);
        const plan = [[0, 6], [4, 5], [9, 1], [10, 1], [6, 4], [10, 1], [11, 33]];
        const input = tokens.slice(0, 44);
        const right = await onCpu(tiny, [0, 5], input);
        const { d } = tiny.shape;
        const between = (await onCpu(tiny, [0, 1], input)).rows.slice(2 * d, 3 * d);
        const next = Uint32Array.from(right.rows);
        const disturb = (what, when) => gpu.call("disturb", { model: "tiny", manifest: tiny.manifest, plan, input, what, when });
        const { calls } = await disturb("drop", Infinity);
        for (const [what, reason] of [
          ["drop", /^GpuLost: .* left out some work/],
          ["lose", /^GpuLost: /],
          ["close", /^Error: This slice is closed/],
          ["close neighbour", null],
        ]) {
          for (let when = 0; when < calls; when += what === "drop" ? 1 : 4) {
            const { said, row, after, reborn } = await disturb(what, when);
            const where = `${what} at call ${when} of ${calls}`;
            for (const [r, [from, count]] of plan.entries()) {
              const { rows, works } = said[r];
              if (rows.value) assert.deepEqual([...new Uint32Array(rows.value)], [...next.slice(from, from + count)], where);
              else assert.match(rows.error, reason ?? /^$/, where);
              if (works.value) assert.equal(hex(works.value), right.works[0].slice(from, from + count).map(hex).join(""), where);
              else assert.match(works.error, reason ?? /^$/, where);
            }
            if (row.value) assert.deepEqual([...row.value], [...between], where);
            else assert.match(row.error, reason ?? /^$/, where);
            if (reason) assert.match(after.error ?? "it went on", reason, where);
            else assert.equal(hex(after.value), hex(right.works[0][0]), where);
            if (what === "lose") assert.match(reborn.error ?? "it opens", reason, where);
            else assert.equal(hex(reborn.first.value), hex(right.works[0][0]), where);
          }
        }
      });

      const slices = [["135m", [0, 30], 300], ["135m", [14, 16], 200], ["360m", [14, 16], 150], ["1b", [0, 2], 200], ["1b", [22, 24], 100]];
      for (const [size, cuts, count] of slices) {
        const path = models && new URL(`${size}/`, models);
        const missing = (!path || !existsSync(path)) && "SWARM_MODELS does not have it";
        await t.test(`layers ${cuts[0]} to ${cuts[1] - 1} of the ${size} model`, { skip: missing }, async () => {
          const model = folder(size, path);
          const { d, vocab } = model.shape;
          const input = cuts[0] === 0
            ? Uint32Array.from({ length: count }, (_, t) => (t * 7919) % vocab)
            : Int32Array.from([...strangeRows(d, count - 40), ...aimedRows(model, cuts[0], 40)]);
          const plans = [steps(count, 32), [...steps(100, 32), ...steps(count - 100, 1).map(([from, n]) => [from + 100, n])]];
          await compare(gpu, model, { cuts, plans, input });
        });
      }
    });
  }
});
