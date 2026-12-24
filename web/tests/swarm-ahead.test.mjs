// The next bigger model is loaded before anybody can run it. The browser and the makers of the models are simulated.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test, { after, beforeEach } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Ahead } from "../src/swarm/ahead.ts";
import { later } from "../src/swarm/later.ts";
import { MODELS, modelBytes, sectionBytes, sliceBytes } from "../src/swarm/models/catalog.ts";
import { load } from "../src/swarm/models/source.ts";
import { stockUp } from "../src/swarm/models/stock.ts";
import { createSwarm } from "../src/swarm/state.ts";
import { loadEngine } from "./swarm.mjs";

const [, , smol, mini] = MODELS;
const GB = 1e9;

/** What the browser says about its storage and its connection. */
const browser = (about) => {
  for (const [name, value] of Object.entries(about)) Object.defineProperty(navigator, name, { value, configurable: true });
};
/** A cache that keeps an answer only if all of it arrives. */
class Shelf {
  entries = new Map();
  isFull = false;
  match = async (url) => (this.entries.has(url) ? new Response(this.entries.get(url).slice()) : undefined);
  delete = async (url) => this.entries.delete(url);
  async put(url, response) {
    if (this.isFull) throw new DOMException("There is no room.", "QuotaExceededError");
    this.entries.set(url, new Uint8Array(await response.arrayBuffer()));
  }
}
let shelf;
beforeEach(() => {
  shelf = new Shelf();
  globalThis.caches = { open: async () => shelf };
  browser({ storage: { estimate: async () => ({ quota: 10 * GB, usage: 1 * GB }) }, connection: undefined });
});

// ---------------------------------------------------------------- when it is worth it

/** The page of a laptop that runs the 360M alone. Its devices have room for 1.6 GB. */
function openPage({ room = 1.6 * GB, ...changes } = {}) {
  const swarm = createSwarm();
  const known = (name, missing) => ({ name, size: 1, layers: 1, row: 1, missing });
  const models = [known(smol.name, 0), known(mini.name, 1), known("Bigger still", 3)];
  swarm.set({ models, model: models[0], ...changes });
  /** Every loader that was started, and what it was told. */
  const loaders = [];
  const ahead = new Ahead(swarm, () => room, ({ tell }) => {
    const loader = { tell, told: [], done: later() };
    const note = (what) => async () => void loader.told.push(what);
    loader.worker = {
      load: (name) => (loader.told.push(name), loader.done.promise),
      pause: async (on) => void loader.told.push(on ? "pause" : "go on"),
      finish: note("finish"),
    };
    loaders.push(loader);
    return { worker: loader.worker, end: () => loader.told.push("end") };
  });
  /** How many devices more the second model needs. */
  const needs = (missing, more = {}) => swarm.set({ models: [models[0], known(mini.name, missing), models[2]], ...more });
  return { swarm, ahead, loaders, models, needs, told: () => loaders.map(({ told }) => told.join()) };
}
const settle = () => sleep(5);

test("nothing is loaded in advance before somebody else is expected", async () => {
  const { swarm, ahead, loaders, told } = openPage();
  swarm.set({ stellar: "connected" });
  await settle();
  assert.deepEqual(told(), []);
  ahead.set(true);
  await settle();
  const bytes = sliceBytes(mini);
  assert.deepEqual(told(), [mini.name], "the first model that somebody else would make possible");
  assert.deepEqual(swarm.state.ahead, { model: mini.name, bytes, loaded: 0, isPaused: false });
  loaders[0].tell(bytes / 4);
  assert.equal(swarm.state.ahead.loaded, 0.25);
  loaders[0].tell(bytes / 4 + 1000);
  assert.equal(swarm.state.ahead.loaded, 0.25, "a tiny step is no news");
  loaders[0].done.resolve(true);
  await settle();
  assert.equal(swarm.state.ahead.loaded, 1);
  assert.deepEqual(told(), [`${mini.name},end`], "its thread is not needed any more");
  swarm.set({ stellar: "connecting" });
  await settle();
  assert.equal(loaders.length, 1);
});

test("it waits until nothing else is loaded", async () => {
  const { swarm, ahead, models, told } = openPage({ model: null, next: { name: smol.name, loaded: 0.2 } });
  ahead.expect();
  await settle();
  assert.deepEqual(told(), []);
  swarm.set({ next: null, model: models[0] });
  await settle();
  assert.deepEqual(told(), [mini.name]);
});

test("it stands still while an answer is written", async () => {
  const { swarm, ahead, loaders, told } = openPage({ turns: [{ step: "writing" }] });
  ahead.set(true);
  await settle();
  assert.equal(swarm.state.ahead.isPaused, true);
  swarm.set({ turns: [{ step: "done" }] });
  assert.equal(swarm.state.ahead.isPaused, false);
  swarm.set({ turns: [{ step: "done" }, { step: "waiting" }] });
  swarm.set({ turns: [{ step: "done" }, { step: "writing" }] });
  assert.equal(swarm.state.ahead.isPaused, true);
  loaders[0].done.resolve(true);
  await settle();
  assert.deepEqual([swarm.state.ahead.loaded, swarm.state.ahead.isPaused], [1, false], "nothing waits any more");
  assert.deepEqual(told(), [`pause,${mini.name},go on,pause,end`]);
});

test("when somebody has come, the devices load the rest, and nothing bigger is loaded", async () => {
  const { swarm, ahead, loaders, needs, told } = openPage();
  ahead.set(true);
  await settle();
  needs(0);
  assert.equal(swarm.state.ahead, null);
  swarm.set({ next: { name: mini.name, loaded: 0.1 } });
  assert.deepEqual(told(), [`${mini.name},finish`], "a device may wait for the section that has begun");
  loaders[0].done.resolve(false);
  await settle();
  assert.deepEqual(told(), [`${mini.name},finish,end`]);
  swarm.set({ next: null, model: swarm.state.models[1] });
  await settle();
  assert.deepEqual([loaders.length, swarm.state.ahead], [1, null]);
});

test("when somebody goes before the model runs, it goes on", async () => {
  const { swarm, ahead, loaders, needs, told } = openPage();
  ahead.set(true);
  await settle();
  needs(0, { next: { name: mini.name, loaded: 0.1 } });
  loaders[0].done.resolve(false);
  await settle();
  needs(1, { next: null });
  await settle();
  assert.deepEqual(told(), [`${mini.name},finish,end`, mini.name]);
  assert.equal(swarm.state.ahead.model, mini.name);
});

test("who stops it is not asked again, but can change their mind", async () => {
  const { swarm, ahead, told } = openPage();
  ahead.expect();
  await settle();
  ahead.set(false);
  assert.deepEqual([swarm.state.ahead, told()], [null, [`${mini.name},end`]]);
  ahead.expect();
  await settle();
  assert.equal(told().length, 1);
  ahead.set(true);
  await settle();
  assert.deepEqual(told(), [`${mini.name},end`, mini.name]);
});

test("it is not worth it, or not wanted", async () => {
  const cases = {
    "the browser asks to save data": [{ connection: { saveData: true } }],
    "a mobile connection": [{ connection: { type: "cellular" } }],
    "no room in the storage": [{ storage: { estimate: async () => ({ quota: 2 * GB, usage: 1 * GB }) } }],
    "nobody knows how much room there is": [{ storage: undefined }],
    "a phone, which can only hold a small part": [{}, { room: 0.3 * GB }],
  };
  for (const [why, [about, page]] of Object.entries(cases)) {
    browser({ storage: { estimate: async () => ({ quota: 10 * GB, usage: 0 }) }, connection: undefined, ...about });
    const { swarm, ahead, told } = openPage(page);
    ahead.set(true);
    await settle();
    assert.deepEqual([swarm.state.ahead, told()], [null, []], why);
  }
});

test("if it fails, everything goes on without it", async () => {
  const { swarm, ahead, loaders, told } = openPage();
  ahead.set(true);
  await settle();
  loaders[0].done.reject(new Error("There is no connection."));
  await settle();
  swarm.set({ stellar: "connected" });
  await settle();
  assert.deepEqual([swarm.state.ahead, told()], [null, [`${mini.name},end`]]);
  ahead.set(true);
  await settle();
  assert.equal(told().length, 2, "somebody opens the code once more");
});

test("a browser that has less room than it says is not filled again and again", async () => {
  const { swarm, ahead, loaders, told } = openPage();
  ahead.set(true);
  await settle();
  loaders[0].done.resolve(false);
  await settle();
  assert.deepEqual([swarm.state.ahead, told()], [null, [`${mini.name},end`]]);
  ahead.set(true);
  await settle();
  assert.equal(told().length, 1);
});

// ---------------------------------------------------------------- how it gets into the cache

const folder = new URL("swarm-models/", import.meta.url);
const file = readFileSync(new URL("untied.gguf", folder));
const engine = await loadEngine();
/** A small model with random numbers, published in the same way as a real one. */
const small = (() => {
  const { id, roots, config, start, bytes } = JSON.parse(readFileSync(new URL("models.json", folder))).untied;
  const [d, layers, heads, groups, head, ff, vocab, positions, ms] = config;
  const about = { repository: "maker/small", commit: "c0", path: "untied.gguf", bytes, start, theta: 10_000 };
  const weights = { ...mini.weights, ...about, sha256: createHash("sha256").update(file).digest("hex") };
  return { ...mini, name: "small", folder: "small", id, roots, config: { d, layers, heads, groups, head, ff, vocab, positions, ms }, weights, tokenizer: null };
})();

const servers = [];
after(() => servers.forEach((server) => (server.closeAllConnections(), server.close())));
/** Somebody who has the file. `asked` are all requests. */
async function maker(answer = (start, end) => file.subarray(start, end)) {
  const asked = [];
  const server = createServer((request, response) => {
    asked.push(request.url);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "") ?? [];
    const [start, end] = [Number(from ?? 0), to ? Number(to) + 1 : file.length];
    const body = answer(start, end, request.url);
    if (!body) return response.writeHead(404).end();
    response.writeHead(from ? 206 : 200, { "content-length": body.length, ...(from && { "content-range": `bytes ${start}-${end - 1}/${file.length}` }) });
    response.end(body);
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, asked };
}

test("a model is in the cache, and a device needs no network for it", async () => {
  const { url, asked } = await maker();
  const told = [];
  assert(await stockUp(small, { engine, hub: url, ontell: (bytes) => told.push(bytes) }));
  assert.equal(shelf.entries.size, small.roots.length);
  assert.equal(told.at(-1), sliceBytes(small));
  assert(told.every((bytes, i) => i === 0 || bytes >= told[i - 1]), "it only grows");

  const before = asked.length;
  const slice = engine.open(modelBytes(small), 0, small.config.layers);
  await load(slice, small, { engine, hub: "http://127.0.0.1:9", patience: 200 });
  assert.deepEqual(slice.missing(), []);
  slice.close();
  await stockUp(small, { engine, hub: url });
  assert.equal(asked.length, before, "nothing is fetched twice");
});

test("a mirror that lies is found out before anybody needs the model", async () => {
  const [liar, { url }] = [await maker((_start, _end, path) => Buffer.alloc(sectionBytes(small, Number(/(\d+)-0\.bin/.exec(path)[1])), 7)), await maker()];
  await stockUp(small, { engine, mirrors: [`${liar.url}/`], hub: url });
  assert(liar.asked.length > 0);
  const slice = engine.open(modelBytes(small), 0, small.config.layers);
  await load(slice, small, { engine, hub: "http://127.0.0.1:9", patience: 200 });
  assert.deepEqual(slice.missing(), []);
  slice.close();
});

test("a pause costs no patience", async () => {
  const { url } = await maker();
  const pause = later();
  let bytes = 0;
  const done = stockUp(small, { engine, hub: url, patience: 100, hold: () => pause.promise, ontell: (now) => (bytes = now) });
  await sleep(400);
  assert(bytes < sliceBytes(small) && shelf.entries.size === 0);
  pause.resolve();
  await done;
  assert.equal(shelf.entries.size, small.roots.length);
});

test("it ends after the section that has begun", async () => {
  const { url } = await maker();
  let isOver = false;
  const hold = () => void (isOver ||= shelf.entries.size === 2);
  assert(!(await stockUp(small, { engine, hub: url, isOver: () => isOver, hold })));
  assert.equal(shelf.entries.size, 3);
});

test("it says so if the browser has no room, or keeps nothing", async () => {
  const { url, asked } = await maker();
  shelf.isFull = true;
  assert.equal(await stockUp(small, { engine, hub: url }), false);
  const before = asked.length;
  assert(before < small.roots.length, "it stops at the first section that is not kept");
  globalThis.caches = undefined;
  assert.equal(await stockUp(small, { engine, hub: url }), false);
  assert.equal(asked.length, before);
});
