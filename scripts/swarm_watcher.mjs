#!/usr/bin/env node
/**
 * Watches the dares, so that nobody gets a prize for something that the AI never said.
 *
 *     node scripts/swarm_watcher.mjs local|testnet
 *
 * It works out again what everybody claims, and has the contract convict whoever signed something else. A
 * quarter of what they lose is for the one who found it. It also has the contract pay those who were right,
 * if they have closed their page. A page does the same while it is open. This needs no browser, so it can run
 * all the time.
 *
 * The first claim takes a while, because the AI has to be downloaded for it (400 MB for SmolLM2 360M). It
 * stays in `target/swarm-watcher/`, and so do the keys. They only hold test money.
 *
 * Control-C ends it.
 */
import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { MessageChannel, Worker, isMainThread, workerData } from "node:worker_threads";

const ROOT = join(import.meta.dirname, "..");
const FOLDER = join(ROOT, "target/swarm-watcher");
/** Where models are that need no conversion, or the maker's files are used. */
const MIRROR = process.env.SWARM_MIRROR ?? "https://starcast.0ai.run/models/";

/** Units of 0.0000001 USDC. */
const BOND = 10_000_000n;

actLikeABrowser();
if (isMainThread) await watch(process.argv[2]);
else await judge(workerData);

/** The code of the page wants to keep models, and to load files that are next to it. */
function actLikeABrowser() {
  const load = globalThis.fetch;
  globalThis.fetch = (address, options) => {
    const url = String(address);
    if (url.startsWith("file:")) {
      return Promise.resolve(new Response(readFileSync(new URL(url)), { headers: { "Content-Type": "application/wasm" } }));
    }
    return load(url.startsWith("/models/") ? MIRROR + url.slice("/models/".length) : address, options);
  };
  const models = join(FOLDER, "models");
  mkdirSync(models, { recursive: true });
  const fileFor = (address) => join(models, basename(new URL(address).pathname));
  const cache = {
    async match(address) {
      const file = fileFor(address);
      return existsSync(file) ? new Response(Readable.toWeb(createReadStream(file))) : undefined;
    },
    async put(address, response) {
      const file = fileFor(address);
      const part = `${file}.${randomBytes(4).toString("hex")}`;
      try {
        await pipeline(Readable.fromWeb(response.body), createWriteStream(part));
        renameSync(part, file);
      } finally {
        rmSync(part, { force: true });
      }
    },
    delete: async (address) => rmSync(fileFor(address), { force: true }),
  };
  globalThis.caches = { open: async () => cache };
}

/** Does the work of one claim again, in a thread of its own. It is what a page uses, too. */
async function judge(port) {
  globalThis.self = port;
  await import("../web/src/swarm/judge.worker.ts");
  port.start();
}

async function watch(name) {
  const settings = join(ROOT, `target/swarm-${name}.json`);
  if (!name || !existsSync(settings)) throw new Error("Say which network: local or testnet.");
  const { connect } = await import("../web/src/swarm/calls.ts");
  const { Chain } = await import("../web/src/swarm/chain/chain.ts");
  const { Dares } = await import("../web/src/swarm/chain/dares.ts");
  const { Keeper } = await import("../web/src/swarm/dares/keeper.ts");
  const { readDare } = await import("../web/src/swarm/dares/rules.ts");
  const { Wall } = await import("../web/src/swarm/dares/wall.ts");
  const { Watch } = await import("../web/src/swarm/dares/watch.ts");
  const { MODELS } = await import("../web/src/swarm/models/catalog.ts");
  const { loadTokenizer } = await import("../web/src/swarm/models/tokenizer.ts");

  // Whatever goes wrong with one claim, it goes on watching the others.
  const brief = (one) => (one instanceof Error ? one.message : one);
  for (const way of ["warn", "error"]) console[way] = (...all) => say(...all.map(brief));
  console.debug = () => undefined;
  process.on("unhandledRejection", (error) => console.warn("Something went wrong:", error));

  const say = (...all) => console.log(new Date().toTimeString().slice(0, 8), ...all);
  const usdc = (units) => `${Number(units) / 1e7} USDC`;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const [owner, courier, device] = keysFor(name);
  const chain = await Chain.open(JSON.parse(readFileSync(settings, "utf8")), { owner, courier, sleep });
  const contract = await Dares.open(chain);
  if (!contract) throw new Error("There are no dares on this network.");
  // It has to put down money of its own to accuse somebody.
  await Promise.all([chain.openCourier(), chain.stock(BOND)]);
  const finder = chain.sdk.Keypair.fromRawEd25519Seed(device).rawPublicKey();

  const tokenizers = new Map();
  const wordsOf = (id) => {
    const model = MODELS.find((known) => known.id === id);
    if (!tokenizers.has(id)) tokenizers.set(id, loadTokenizer(model, { mirrors: [MIRROR] }));
    return tokenizers.get(id).then((tokenizer) => ({ model, tokenizer }));
  };
  const reader = {
    read: async (model, rules) => readDare(await wordsOf(model), rules),
    async spell(model, tokens) {
      const decoder = (await wordsOf(model)).tokenizer.decoder();
      return tokens.map((token) => decoder.push(token)).join("") + decoder.end();
    },
  };
  const startJudge = () => {
    const { port1, port2 } = new MessageChannel();
    const thread = new Worker(new URL(import.meta.url), { workerData: port2, transferList: [port2] });
    thread.on("error", (error) => say("A judge broke:", error.message));
    port1.start();
    return { worker: connect(port1, {}), end: () => (port1.close(), thread.terminate()) };
  };

  /** What was said last about every claim. */
  const told = new Map();
  const worth = new Map();
  const tell = () => {
    for (const { id, state } of wall.entries ?? []) {
      if (state.prize === 0n && worth.get(id)) say(`Dare ${id}: over. ${usdc(worth.get(id))} went to ${state.next <= state.notes ? "the winner" : "its owner"}.`);
      worth.set(id, state.prize);
    }
    for (const { dare, objection, question, said, text } of wall.claims) {
      const result = eyes.result(question);
      const step = objection?.step ?? result ?? "new";
      if (told.get(question) === step) continue;
      told.set(question, step);
      const prize = usdc(wall.entry(dare).state.prize);
      say(`Dare ${dare}:`, {
        new: `somebody claims ${prize}. They wrote “${text}”, and the AI said “${said}”.`,
        running: "working it out again.",
        right: "that is what it says.",
        wrong: "it does not say that. Objecting.",
        asking: "the device that signed it has to show its work.",
        proven: `Stellar worked it out itself, and the device lost ${usdc(objection?.lost ?? 0)}. The prize stays.`,
        silent: `the device did not show its work, and lost ${usdc(objection?.lost ?? 0)}.`,
        dropped: "somebody objected without a reason.",
      }[step]);
    }
  };
  const wall = new Wall(chain, contract, reader, () => {
    eyes.look();
    tell();
  });
  const keeper = new Keeper(chain, contract, wall);
  const eyes = new Watch({
    ...{ chain, wall, judge: startJudge, canCheck: () => true, own: () => undefined },
    ...{ finder: () => finder, onchange: tell },
  });
  await wall.open();
  chain.onledger = () => {
    keeper.look();
    eyes.look();
  };
  const open = wall.entries.filter(({ state }) => state.prize > 0n);
  say(`Watching ${open.length} dares with ${usdc(open.reduce((sum, { state }) => sum + state.prize, 0n))}.`);
}

/** The secrets of its two accounts and of its device. They are made on the first run. */
function keysFor(name) {
  const file = join(FOLDER, `${name}.keys`);
  if (!existsSync(file)) writeFileSync(file, randomBytes(96).toString("hex"), { mode: 0o600 });
  const all = Buffer.from(readFileSync(file, "utf8"), "hex");
  return [0, 32, 64].map((at) => Uint8Array.from(all.subarray(at, at + 32)));
}
