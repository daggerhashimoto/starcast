// The engine and the tiny model, for tests that run without a browser.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Device } from "../src/swarm/device.ts";
import { Engine, WORK, bytesOf } from "../src/swarm/engine.ts";
import { GpuLost } from "../src/swarm/gpu/shared.ts";
import { Member } from "../src/swarm/member.ts";
import { LocalPort } from "../src/swarm/port.ts";

const testdata = new URL("../../testdata/swarm/", import.meta.url);

export const bytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
export const hex = (data) => Buffer.from(data).toString("hex");
export const reference = JSON.parse(readFileSync(new URL("tiny.json", testdata), "utf8"));

/** Pages take one of two files that do the same. With SWARM_ENGINE=engine-quick the tests run with the other one. */
const FILE = process.env.SWARM_ENGINE ?? "engine";

export async function loadEngine(file = FILE) {
  const wasm = readFileSync(new URL(`../src/swarm/${file}.wasm`, import.meta.url));
  return Engine.load(await WebAssembly.compile(wasm));
}

/** A converted model on disk: its config and roots as bytes, and the pieces of its sections. */
export function modelIn(folder) {
  const { config, roots, chunk, id } = JSON.parse(readFileSync(new URL("model.json", folder), "utf8"));
  const model = new Uint8Array(36 + 32 * roots.length);
  model.set(bytesOf(new Uint32Array(config)));
  roots.forEach((root, i) => model.set(bytes(root), 36 + 32 * i));
  function* pieces(engine, section) {
    const count = Math.ceil(engine.size(model, section) / chunk);
    for (let n = 0; n < count; n++) yield readFileSync(new URL(`${section}-${n}.bin`, folder));
  }
  return { id, model, layers: config[1], d: config[0], pieces };
}

export const tiny = modelIn(new URL("tiny/", testdata));

/** A slice of a model with everything it needs. */
export async function openSlice(engine, lo, hi, { model, pieces } = tiny) {
  const slice = engine.open(model, lo, hi);
  for (const section of slice.missing()) await slice.add(section, pieces(engine, section));
  return slice;
}

let seeds = 0;

/** The clock of the tests stands still. */
export const time = { ledger: () => 1000, window: 60, turn: 12 };

/** Everything that a device needs from the place it runs in. Its key is a new one every time, or that of a `twin`. */
export async function place(twin = null) {
  const engine = await loadEngine();
  const seed = twin ? twin.seed : new Uint8Array(32).fill(++seeds);
  const key = engine.becomeDevice(seed);
  const load = async (slice, _model, { sections, signal, onprogress }) => {
    const missing = slice.missing().filter((section) => sections?.includes(section) ?? true);
    const total = missing.reduce((sum, section) => sum + engine.size(tiny.model, section), 0);
    let loaded = 0;
    const pieces = function* (section) {
      for (const piece of tiny.pieces(engine, section)) {
        signal?.throwIfAborted();
        yield piece;
        onprogress?.((loaded += piece.length), total);
      }
    };
    for (const section of missing) await slice.add(section, pieces(section));
  };
  const isFunded = async () => true;
  // Measured, it would depend on what else this computer does, and so would who gets which slice.
  engine.speed = () => 2_000;
  engine.hashing = () => 1_000;
  return { engine, key, seed, kind: "laptop", memory: 100, canLie: true, load, wants: 1, time, isFunded };
}

/**
 * A graphics card for a device with this key. It is made of another engine, and is lost after so many `steps`.
 * There are two in every run: the rows, and what the device signs.
 */
export async function graphicsFor(key) {
  const engine = await loadEngine();
  const graphics = {
    speed: 50_000,
    steps: Infinity,
    /** How many slices are on it. */
    slices: 0,
    async open(_model, lo, hi) {
      if (graphics.steps <= 0) return null;
      const slice = await openSlice(engine, lo, hi);
      const step = () => {
        if (graphics.steps-- <= 0) throw new GpuLost("somebody has pulled it out");
      };
      graphics.slices++;
      const [inputs, width] = [[], lo === 0 ? 1 : tiny.d];
      return {
        async run(from, input, asked) {
          step();
          for (let i = 0; i < input.length / width; i++) inputs[from + i] = input.slice(i * width, (i + 1) * width);
          const rows = slice.run(from, input, asked);
          const works = Promise.resolve().then(() => (step(), slice.works(from, key)));
          const kept = works.then((all) => Array.from({ length: all.length / WORK }, (_, i) => slice.kept(from + i)));
          for (const later of [works, kept]) later.catch(() => undefined);
          return { rows, works, kept };
        },
        opening: (position) => slice.opening(position),
        async state(position, layer) {
          if (graphics.steps <= 0) throw new GpuLost("somebody has pulled it out");
          if (layer === lo && lo > 0) return inputs[position];
          const entries = (slice.opening(position).length - 96) / 32 / (hi - lo);
          const row = layer === 0 ? slice.shown(position, 0, entries) : slice.shown(position, layer - 1, entries - 1);
          return new Int32Array(row.buffer);
        },
        close() {
          graphics.slices--;
          slice.close();
        },
      };
    },
  };
  return graphics;
}

/** A device with the tiny model, and the person who asks connected to it. `call` connects once more. */
export async function meet({ patience, isOwn = false, isBrief = false, ...own } = {}) {
  const device = new Device({ ...(await place()), ...own });
  const connect = () => {
    const { port1, port2 } = new MessageChannel();
    const port = new LocalPort(port1);
    device.serve(port, isOwn, isBrief);
    return { port, call: () => Member.meet(new LocalPort(port2), patience) };
  };
  const { port, call } = connect();
  return { device, port, member: await call(), call: () => connect().call() };
}

/**
 * A device that signs something else than it did. `forge` changes what it sends for a position before it
 * signs that: `in`, `out`, the body and the sum, 32 bytes each.
 */
export async function meetForger(forge, own = {}) {
  const home = { ...(await place()), ...own };
  const { engine } = home;
  const open = engine.open.bind(engine);
  engine.open = (...given) => {
    const slice = open(...given);
    const works = slice.works.bind(slice);
    slice.works = (...asked) => {
      const all = works(...asked);
      for (let at = 0; at < all.length; at += WORK) forge(all.subarray(at, at + WORK));
      return all;
    };
    return slice;
  };
  return meet(home);
}

/** Keeps the slices of a device after it is sent away, to see what it would show. Returns the one from layer `lo` on. */
export function keepWork(device) {
  const jobs = device.jobs;
  for (const { slice } of jobs) slice.close = () => undefined;
  return (lo) => jobs.find(({ trail }) => trail.lo === lo)?.slice;
}

/** Runs the reference story through slices, `batch` positions at a time, and compares every hash. */
export async function compare(engine, model, { device, tokens, prompt, slices }, batch) {
  let rows = null;
  for (const { lo, hi, positions } of slices) {
    const slice = await openSlice(engine, lo, hi, model);
    const passed = [];
    for (let from = 0; from < tokens.length; from += batch) {
      const to = Math.min(from + batch, tokens.length);
      const input = rows ? rows.slice(from * model.d, to * model.d) : Uint32Array.from(tokens.slice(from, to));
      passed.push(slice.run(from, input, prompt - 1));
    }
    const works = slice.works(0, bytes(device));
    positions.forEach((right, t) => {
      const found = ["in", "out", "body", "sum"].map((name, i) => [name, hex(works.slice(WORK * t + 32 * i).slice(0, 32))]);
      const { in: into, out, body, sum } = right;
      assert.deepEqual(Object.fromEntries(found), { in: into, out, body, sum }, `layers ${lo} to ${hi}, position ${t}`);
    });
    rows = Int32Array.from(passed.flatMap((part) => [...part]));
    slice.close();
  }
}
