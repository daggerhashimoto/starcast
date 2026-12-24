// The part of the graphics card tests that runs in a worker of the browser.
import { WORK } from "/src/swarm/engine.ts";
import { GpuSlice } from "/src/swarm/gpu/slice.ts";
import { memoryFor } from "/src/swarm/gpu/memory.ts";
import { invent, selfTest } from "/src/swarm/gpu/self-test.ts";
import { speedOf } from "/src/swarm/gpu/speed.ts";
import { stateAt } from "/tests/swarm-gpu-states.js";

let device;
/** The key of this device, which goes into its work. */
let key;
const errors = [];

/** A graphics card with WebGPU's default limits, which every device has. */
async function openDevice() {
  const adapter = await navigator.gpu.requestAdapter();
  const opened = await adapter.requestDevice();
  opened.addEventListener("uncapturederror", ({ error }) => errors.push(error.message));
  return opened;
}

const failIfBroken = () => {
  if (errors.length) throw new Error(errors.splice(0).join("\n").slice(0, 2000));
};

/** The work of position `t` among that of many: `in`, `out`, body and sum. */
const workAt = (all, t) => all.slice(WORK * t, WORK * (t + 1));

const section = (model) => async (index) => new Uint8Array(await (await fetch(`/models/${model}/${index}`)).arrayBuffer());

/** The queue of a graphics card. WebKit makes a new one, without our changes, if nobody keeps the last one. */
function queueOf(card) {
  const { queue } = card;
  Object.defineProperty(card, "queue", { value: queue, configurable: true });
  return queue;
}

/**
 * The engine makes its batches smaller when the clock says that they take long. So that this does not
 * depend on how busy the computer is, the clock only moves when somebody looks at it, by the next one
 * of `ticks` ms. Collects the sizes of all batches until `stop`.
 */
function pacing(ticks) {
  const sizes = [];
  const queue = queueOf(device);
  let [now, looks] = [0, 0];
  performance.now = () => (now += ticks[looks++ % ticks.length]);
  queue.writeBuffer = (buffer, at, mail) => {
    sizes.push(mail[2]); // the positions of the run
    GPUQueue.prototype.writeBuffer.call(queue, buffer, at, mail);
  };
  const stop = () => {
    delete performance.now;
    delete queue.writeBuffer;
  };
  return { sizes, stop };
}

/** The rows between the layers of a slice, each one at another position. */
async function statesOf(slice, lo, hi, count) {
  const states = [];
  for (let layer = lo; layer <= hi; layer++) states.push(await slice.state(stateAt(layer, count), layer));
  return states;
}

const works = {
  async open(own) {
    if (!navigator.gpu) return "has no WebGPU in workers";
    if (!(await navigator.gpu.requestAdapter())) return "finds no graphics card";
    device = await openDevice();
    key = own;
  },

  /** Runs a shader that turns `input` into `size` words. */
  async compute({ code, input, size, groups }) {
    const { STORAGE, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
    const given = device.createBuffer({ size: input.byteLength, usage: STORAGE | COPY_DST });
    const found = device.createBuffer({ size: 4 * size, usage: STORAGE | COPY_SRC });
    const back = device.createBuffer({ size: 4 * size, usage: COPY_DST | MAP_READ });
    device.queue.writeBuffer(given, 0, input);
    const module = device.createShaderModule({ code });
    const pipeline = await device.createComputePipelineAsync({ layout: "auto", compute: { module } });
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    const entries = [given, found].map((buffer, binding) => ({ binding, resource: { buffer } }));
    pass.setBindGroup(0, device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries }));
    pass.dispatchWorkgroups(groups);
    pass.end();
    encoder.copyBufferToBuffer(found, 0, back, 0, 4 * size);
    device.queue.submit([encoder.finish()]);
    await back.mapAsync(GPUMapMode.READ);
    const result = new Uint32Array(back.getMappedRange().slice(0));
    for (const buffer of [given, found, back]) buffer.destroy();
    failIfBroken();
    return result;
  },

  /**
   * Runs a model that is cut at `cuts` through several plans, one after the other on the same slices.
   * A plan is a list of [first position, positions]. Returns what every slice said about every
   * position in the end, its work and all that is left of it, some of the rows between the layers,
   * and the sizes of the batches. `limit` makes buffers smaller. See `pacing` for `ticks`. If `isCurious`,
   * somebody also wants to know such a row after every run, while the next one waits.
   */
  async run({ model, manifest, cuts, plans, input, asked, limit, ticks = [0], isCurious }) {
    const limits = { maxBufferSize: limit, maxStorageBufferBindingSize: limit };
    if (limit) Object.defineProperty(device, "limits", { value: limits, configurable: true });
    const width = cuts[0] === 0 ? 1 : manifest.config[0];
    const slices = [];
    for (let k = 0; k + 1 < cuts.length; k++) {
      slices.push(await GpuSlice.create(device, manifest, cuts[k], cuts[k + 1], section(model), key));
    }
    const { sizes, stop } = pacing(ticks);
    const results = [];
    const questions = [];
    for (const plan of plans) {
      const said = slices.map(() => []);
      const passed = [];
      for (const [from, count] of plan) {
        let rows = input.slice(from * width, (from + count) * width);
        for (const [k, slice] of slices.entries()) {
          const done = await slice.run(from, rows, asked);
          rows = done.rows;
          said[k].length = from;
          for (let i = 0; i < count; i++) said[k].push(Promise.all([done.works, done.kept]).then(([all, kept]) => [workAt(all, i), kept[i]]));
          if (!isCurious) continue;
          await done.works;
          questions.push(slice.state(Math.max(from - 3, 0), cuts[k] + (from % (cuts[k + 1] - cuts[k] + 1))));
        }
        passed.length = from;
        const each = rows.length / count;
        for (let i = 0; i < count; i++) passed.push(rows.slice(i * each, (i + 1) * each));
      }
      const all = await Promise.all(said.map((some) => Promise.all(some)));
      const works = all.map((some) => some.map(([work]) => work));
      const kept = all.map((some) => some.map(([, one]) => one));
      const own = sizes.slice();
      const states = [];
      for (const [k, slice] of slices.entries()) states.push(await statesOf(slice, cuts[k], cuts[k + 1], works[k].length));
      sizes.length = 0;
      results.push({ works, kept, states, rows: passed, sizes: own });
    }
    await Promise.all(questions);
    stop();
    for (const slice of slices) slice.close();
    if (limit) delete device.limits;
    failIfBroken();
    return results;
  },

  /** What a slice says to input that makes no sense, and whether it still works afterwards. */
  async refuse({ model, manifest, tries, good }) {
    const slice = await GpuSlice.create(device, manifest, 0, manifest.config[1], section(model), key);
    const said = [];
    for (const [from, input] of tries) said.push(await slice.run(from, input, 0).then(() => "fine", (error) => error.message));
    const { works } = await slice.run(0, good, 0);
    const all = await works;
    slice.close();
    failIfBroken();
    return { said, works: all };
  },

  /** What becomes of loading a slice, and how many sections are missing once it is closed. */
  async load({ model, manifest, lo, hi }) {
    const said = await GpuSlice.create(device, manifest, lo, hi, section(model), key).then(
      (slice) => (slice.close(), "fine"),
      (error) => error.message,
    );
    failIfBroken();
    return { said, left: GpuSlice.missing(device, manifest, 0, manifest.config[1]).length };
  },

  /** The error of a config that breaks a rule, or of a key that is none. */
  async refused({ config, key: other = key }) {
    const manifest = { name: "", id: "", config, chunk: 0, roots: [] };
    return GpuSlice.create(device, manifest, 0, 1, section(""), other).then(() => "fine", (error) => error.message);
  },

  /** Bytes of all buffers that a slice makes for loading and for one word, and what was foretold. */
  async memory({ model, manifest, lo, hi, limit = 2 ** 27 }) {
    const limits = { maxBufferSize: limit, maxStorageBufferBindingSize: limit };
    Object.defineProperty(device, "limits", { value: limits, configurable: true });
    let bytes = 0;
    device.createBuffer = (options) => ((bytes += options.size), GPUDevice.prototype.createBuffer.call(device, options));
    const slice = await GpuSlice.create(device, manifest, lo, hi, section(model), key);
    delete device.createBuffer;
    delete device.limits;
    slice.close();
    const { sections, own } = memoryFor(manifest.config, lo, hi, limit);
    return { bytes, sections: [...sections], own };
  },

  /**
   * Two slices have two conversations of `count` positions at the same time, `size` positions by
   * `size`. Then the first one closes, and the other one goes back and on again. Returns all work,
   * the sections that each slice was missing, and those that it loaded.
   */
  async share({ models, spans, inputs, count, size }) {
    const [missing, loaded, slices] = [[], [], []];
    for (const [k, { name, manifest }] of models.entries()) {
      missing.push(GpuSlice.missing(device, manifest, ...spans[k]));
      loaded.push([]);
      const load = (index) => (loaded[k].push(index), section(name)(index));
      slices.push(await GpuSlice.create(device, manifest, ...spans[k], load, key));
    }
    const said = [[], []];
    const step = (k, from, end) => {
      const width = inputs[k].length / count;
      const input = inputs[k].slice(from * width, end * width);
      const works = slices[k].run(from, input).then((work) => work.works);
      input.fill(1); // the slice has a copy
      for (let t = from; t < end; t++) said[k][t] = works.then((all) => workAt(all, t - from));
    };
    for (let from = 0; from < count; from += size) for (const k of [0, 1]) step(k, from, Math.min(from + size, count));
    const first = await Promise.all(said[0]);
    step(1, size, size + 3);
    slices[0].close();
    for (let from = size + 3; from < count; from++) step(1, from, from + 1);
    const second = await Promise.all(said[1]);
    slices[1].close();
    const left = models.map(({ manifest }) => GpuSlice.missing(device, manifest, 0, manifest.config[1]).length);
    failIfBroken();
    return { works: [first, second], missing, loaded, left };
  },

  /**
   * Loads a slice while there is no memory for one of its buffers, and again with a later one,
   * `step` buffers at a time, until that is after the last one. Returns what became of it every time,
   * how many sections were missing then, and how many buffers there are.
   */
  async starve({ model, manifest, step }) {
    const [said, missing] = [[], []];
    let calls = 0;
    for (let when = 0; when === 0 || when < calls + step; when += step) {
      let made = 0;
      device.createBuffer = (options) => {
        const size = made++ === when ? 2 ** 40 : options.size;
        return GPUDevice.prototype.createBuffer.call(device, { ...options, size });
      };
      const slice = await GpuSlice.create(device, manifest, 0, manifest.config[1], section(model), key).catch(() => null);
      slice?.close();
      calls = Math.max(calls, made);
      said.push(slice ? "fine" : "failed");
      missing.push(GpuSlice.missing(device, manifest, 0, manifest.config[1]).length);
    }
    delete device.createBuffer;
    failIfBroken();
    return { said, missing, calls };
  },

  /** What the self-test says to this graphics card, and to one whose shaders have a small mistake in them. */
  async examine({ configs, mistakes }) {
    const good = [];
    for (const config of configs) good.push(await selfTest(device, config));
    failIfBroken();
    const bad = [];
    for (const [right, wrong] of mistakes) {
      const broken = await openDevice();
      broken.createShaderModule = ({ code }) => {
        const text = code.replaceAll(right, wrong);
        return GPUDevice.prototype.createShaderModule.call(broken, { code: text });
      };
      bad.push(await selfTest(broken));
      broken.destroy();
      bad.push(await selfTest(broken));
    }
    errors.length = 0;
    return { good, bad };
  },

  /**
   * What `speedOf` says about a model, how long one word then takes in a slice of it, and how many
   * buffers are left over. The clock moves by a tenth of a millisecond for every step that the
   * graphics card is given, so it does not matter how busy the computer is.
   */
  async measure({ model, manifest, lo, hi }) {
    let steps = 0;
    const left = new Set();
    const [pass, buffer] = [GPUComputePassEncoder.prototype, GPUBuffer.prototype];
    const { dispatchWorkgroups } = pass;
    const { destroy } = buffer;
    pass.dispatchWorkgroups = function (...size) {
      steps++;
      dispatchWorkgroups.apply(this, size);
    };
    buffer.destroy = function () {
      left.delete(this);
      destroy.call(this);
    };
    device.createBuffer = (options) => {
      const made = GPUDevice.prototype.createBuffer.call(device, options);
      left.add(made);
      return made;
    };
    performance.now = () => steps / 10;
    const said = await speedOf(device, manifest.config);
    const slice = await GpuSlice.create(device, manifest, lo, hi, section(model), key);
    const start = performance.now();
    await (await slice.run(0, new Int32Array(manifest.config[0]))).works;
    const took = performance.now() - start;
    slice.close();
    delete performance.now;
    delete device.createBuffer;
    Object.assign(pass, { dispatchWorkgroups });
    Object.assign(buffer, { destroy });
    failIfBroken();
    return { ...said, took, left: left.size };
  },

  /** What `speedOf` says about some models by the real clock. */
  async speeds({ configs }) {
    const said = [];
    for (const config of configs) said.push(await speedOf(device, config));
    failIfBroken();
    return said;
  },

  /**
   * `count` slices have the same long run at the same time, and one more was closed before while it
   * waited for its turn. Returns the sizes of all batches, and how many results the graphics card
   * owed at most. It owes two for every batch.
   */
  async pace({ model, manifest, input, count, ticks }) {
    const open = () => GpuSlice.create(device, manifest, 0, manifest.config[1], section(model), key);
    const gone = await open();
    const left = gone.run(0, input).catch(() => undefined);
    for (let k = 0; k < 100; k++) await null; // no results can come back in the meantime
    gone.close();
    await left;
    const slices = [];
    while (slices.length < count) slices.push(await open());
    const { sizes, stop } = pacing(ticks);
    let [owed, most] = [0, 0];
    const { mapAsync } = GPUBuffer.prototype;
    GPUBuffer.prototype.mapAsync = async function (...given) {
      most = Math.max(most, ++owed);
      await mapAsync.apply(this, given);
      owed--;
    };
    await Promise.all(slices.map(async (slice) => (await slice.run(0, input)).works));
    stop();
    GPUBuffer.prototype.mapAsync = mapAsync;
    for (const slice of slices) slice.close();
    failIfBroken();
    return { sizes, most };
  },

  /**
   * As many conversations at the same time as it takes to keep the graphics card busy for `ms`, with
   * a made up model of this config. Returns the last work of each of them.
   */
  async flood({ config, ms }) {
    const { config: own, sections } = invent(config);
    const manifest = { name: "", id: "", config: own, chunk: 0, roots: sections.map((_, i) => `flood ${i}`) };
    const open = () => GpuSlice.create(device, manifest, 0, 2, async (index) => sections[index], key);
    const words = Uint32Array.from({ length: 1000 }, (_, t) => (7919 * t) % own[6]);
    const talk = async (slice) => workAt(await (await slice.run(0, words)).works, words.length - 1);
    const slices = [await open()];
    const start = performance.now();
    const alone = await talk(slices[0]);
    const count = Math.ceil(ms / (performance.now() - start));
    while (slices.length <= count) slices.push(await open());
    const together = await Promise.all(slices.slice(1).map(talk));
    for (const slice of slices) slice.close();
    failIfBroken();
    return [alone, ...together];
  },

  /**
   * Starts all runs of a plan at once, and then something goes wrong: `what` happens at call number
   * `when` of the graphics card's queue. Returns what became of every run, of a question for the row that
   * enters layer 1 at position 2, of one more run after them, of a new slice, and of its first word. A
   * neighbour that will be closed has something to do until then.
   */
  async disturb({ model, manifest, plan, input, what, when }) {
    const own = what === "lose" ? await openDevice() : device;
    const open = () => GpuSlice.create(own, manifest, 0, manifest.config[1], section(model), key);
    const slice = await open();
    const neighbour = await open();
    const deeds = {
      lose: () => own.destroy(),
      close: () => slice.close(),
      "close neighbour": () => (neighbour.close(), neighbour.close()),
      drop: () => true,
    };
    let calls = 0;
    const queue = queueOf(own);
    for (const name of ["submit", "writeBuffer"]) {
      queue[name] = (...given) => {
        if (calls++ === when && deeds[what]()) return;
        GPUQueue.prototype[name].apply(queue, given);
      };
    }
    const fate = (promise) => promise.then((value) => ({ value }), (error) => ({ error: `${error.name}: ${error.message}` }));
    if (what === "close neighbour") neighbour.run(0, input).catch(() => undefined);
    const runs = plan.map(([from, count]) => slice.run(from, input.slice(from, from + count), 0));
    const said = await Promise.all(
      runs.map(async (run) => ({ rows: await fate(run.then(({ rows }) => rows)), works: await fate(run.then(({ works }) => works)) })),
    );
    const row = await fate(slice.state(2, 1));
    const word = async (one) => (await one.run(0, input.slice(0, 1))).works;
    const after = await fate(word(slice));
    delete queue.submit;
    delete queue.writeBuffer;
    const { value: fresh, error } = await fate(open());
    const first = fresh && (await fate(word(fresh)));
    for (const one of [slice, neighbour, fresh]) one?.close();
    if (what === "lose") errors.length = 0;
    failIfBroken();
    return { said, row, after, reborn: { error, first }, calls };
  },
};

onmessage = async ({ data: [work, given], ports: [port] }) => {
  try {
    port.postMessage({ result: await works[work](given) });
  } catch (error) {
    port.postMessage({ error: `${error.message}\n${error.stack}` });
  }
};
