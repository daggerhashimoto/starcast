// Somebody asks alone, and strangers come from the lobby. Everything is real: the page as visitors get it,
// their browsers, the models, and the contract. It takes a local Stellar network and the converted models:
//
//     node scripts/swarm_network.mjs local
//
// SWARM_MODELS is the folder with the models, if they are not in web/public/models.
// SWARM_NETWORK is the file with the settings, if it is not target/swarm-local.json. Every contract has a lobby of
// its own, so with one that nobody else uses, no other test gets in the way.
// SWARM_BROWSERS="chromium firefox webkit" says who has which browser, first the person who asks.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { devices } from "playwright";
import { build, preview } from "vite";
import { Chain } from "../src/swarm/chain/chain.ts";
import { Desk } from "../src/swarm/desk.ts";
import { Device } from "../src/swarm/device.ts";
import { takeGift } from "../src/swarm/gift.ts";
import { inviteLink, readInvite } from "../src/swarm/link/room.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { STAKE } from "../src/swarm/stakes.ts";
import { Internet, findLan, launch, plugIn } from "./swarm-link-browsers.mjs";
import { bytes, loadEngine, modelIn, place, time } from "./swarm.mjs";

const QUESTION = "What are the seven days of the week?";
const STRANGERS = 3;

const root = fileURLToPath(new URL("..", import.meta.url));
const shelf = process.env.SWARM_MODELS ?? join(root, "public/models");
/** Whether a model is here. The page would load it from its maker otherwise. */
const has = (name) => existsSync(join(shelf, MODELS.find((model) => model.name === name).folder));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function settings() {
  const file = process.env.SWARM_NETWORK ?? new URL("../../target/swarm-local.json", import.meta.url);
  const network = JSON.parse(readFileSync(file, "utf8"));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" });
  await fetch(network.rpc, { method: "POST", body, headers: { "content-type": "application/json" } });
  return network;
}
const network = await settings().catch(() => null);
const lan = await findLan();
const skip =
  (!network && "there is no local network") ||
  (!lan && "this machine is not connected to anything") ||
  (!(has("SmolLM2 135M") && has("SmolLM2 360M")) && "the bigger models are not here");

/** Serves the page as it is built for visitors, with the settings of the local network. */
async function serve() {
  process.env.VITE_SWARM_NETWORK = JSON.stringify(network);
  process.env.VITE_SWARM_MIRRORS = "/models/";
  const outDir = await mkdtemp(join(tmpdir(), "swarm-page-"));
  // The models are big, so they are not copied.
  await build({ root, logLevel: "warn", build: { outDir, emptyOutDir: true, copyPublicDir: false } });
  await symlink(shelf, join(outDir, "models"));
  await symlink(join(root, "public/starcast"), join(outDir, "starcast"));
  const server = await preview({ root, logLevel: "warn", build: { outDir }, preview: { host: "127.0.0.1", port: 5361 } });
  const close = async () => {
    server.httpServer.closeAllConnections();
    await server.close();
    await rm(outDir, { recursive: true, force: true });
  };
  return { address: `${server.resolvedUrls.local[0]}swarm/`, close };
}

let page, internet;
const browsers = new Map();
const names = (process.env.SWARM_BROWSERS ?? "chromium").split(" ");
before(async () => {
  if (skip) return;
  page = await serve();
  internet = new Internet(lan);
  for (const name of new Set(names)) browsers.set(name, await launch(name));
});
after(async () => {
  for (const browser of browsers.values()) await browser.close();
  internet?.close();
  await page?.close();
});

let visits = 0;
beforeEach(() => (visits = 0));
const start = performance.now();

/** Opens the page for another person, each in a home of their own. `isStrict` says that a VPN hides it. */
async function visit(t, who, { address = page.address, isPhone = false, isStrict = false } = {}) {
  const name = names[visits++ % names.length];
  const { userAgent, viewport } = devices[isPhone ? "iPhone 15" : "Desktop Chrome"];
  const context = await browsers.get(name).newContext({
    ...(isPhone && { userAgent, hasTouch: true }),
    viewport,
    // Without a graphics card the sky is drawn by the processor, which has other things to do here.
    deviceScaleFactor: 0.25,
    reducedMotion: "reduce",
  });
  await plugIn(context, { stun: await internet.network({ isStrict }), lan });
  // Without a window, Chromium only keeps the screen on if it is told to. The others do not know this word.
  await context.grantPermissions(["screen-wake-lock"]).catch(() => undefined);
  await context.addInitScript(() => {
    const Real = RTCPeerConnection;
    globalThis.connections = [];
    globalThis.RTCPeerConnection = class extends Real {
      constructor(...given) {
        super(...given);
        connections.push(this);
      }
    };
    // Which locks keep the screen on.
    globalThis.locks = [];
    const real = globalThis.WakeLock?.prototype.request;
    if (real) {
      WakeLock.prototype.request = async function (...given) {
        const lock = await real.apply(this, given);
        locks.push(lock);
        return lock;
      };
    }
    /** Puts the page into the background, or back in front. */
    globalThis.hide = (isHidden) => {
      Object.defineProperty(document, "hidden", { value: isHidden, configurable: true });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    // The page hands its state down through React, and shows every bit of it somewhere.
    Object.defineProperty(globalThis, "swarm", {
      get() {
        const root = document.getElementById("root") ?? {};
        const place = Object.keys(root).find((key) => key.startsWith("__reactContainer$"));
        let part = root[place]?.stateNode.current;
        while (part && !part.memoizedProps?.value?.watch) part = part.child;
        return part?.memoizedProps.value;
      },
    });
  });
  const tab = await context.newPage();
  const said = [];
  const say = (text) => said.push(`${((performance.now() - start) / 1_000).toFixed(1)}  ${text.slice(0, 300)}`);
  tab.on("console", (message) => /GL Driver/.test(message.text()) || say(message.text()));
  tab.on("pageerror", (error) => say(`ERROR ${error.message}`));
  await tab.goto(address);
  t.after(async () => {
    if (!t.passed && !tab.isClosed()) {
      const { devices, model, models, next, lobby, open, unreachable, problem } = await stateOf(tab);
      console.log(who, name, JSON.stringify({ model, models, next, lobby, open, unreachable, problem }));
      for (const { id, ...device } of devices) console.log("   ", id.slice(0, 8), JSON.stringify(device));
      console.log("   ", said.slice(-40).join("\n    "));
    }
    await context.close();
  });
  return tab;
}

/** The browser that a page runs in. */
const nameOf = (tab) => tab.context().browser().browserType().name();
const stateOf = (tab) => tab.evaluate(() => globalThis.swarm?.state);
/** Waits until the state of a page is as it should be, and returns it. */
async function until(tab, isTrue, seconds = 90) {
  for (const end = performance.now() + 1_000 * seconds; ; await sleep(50)) {
    const state = await stateOf(tab);
    if (state && isTrue(state)) return state;
    if (performance.now() > end) assert.fail(`${((end - start) / 1_000).toFixed(0)}  It took more than ${seconds} s until ${isTrue}`);
  }
}

const isWaiting = ({ devices }) => devices[0]?.step === "waiting";
const isWorking = ({ devices }) => devices[0]?.step === "ready" && devices[0].layers !== null;
/** The devices of others that somebody who asks has a use for. */
const helpers = ({ devices }) => devices.filter(({ here, step, layers }) => !here && step === "ready" && layers);
/** Tells how long everything took. */
function stopwatch(t) {
  let last = performance.now();
  return (what) => {
    const now = performance.now();
    t.diagnostic(`${((now - last) / 1_000).toFixed(1)} s  ${what}`);
    last = now;
  };
}
/** What a device got for an answer. It may have had several places. */
const paidTo = ({ proof }, id) => proof.shares.reduce((sum, { device, paid }) => sum + (device === id ? paid : 0), 0);
async function ask(tab, question) {
  await tab.getByRole("textbox").fill(question);
  await tab.getByRole("textbox").press("Enter");
}

/** What one device writes that has the whole model and nobody to talk to. */
async function alone(name, question) {
  const known = MODELS.find((model) => model.name === name);
  const whole = modelIn(pathToFileURL(`${join(shelf, known.folder)}/`));
  const load = async (slice) => {
    for (const section of slice.missing()) await slice.add(section, whole.pieces(device.place.engine, section));
  };
  const device = new Device({ ...(await place()), memory: 4_000, load });
  const [engine, turns] = [await loadEngine(), []];
  const payer = engine.becomeDevice(randomBytes(32));
  const session = { network: new Uint8Array(32), contract: new Uint8Array(32), id: 0n };
  const desk = new Desk(engine, payer, { session, deposit: 0, time }, {
    tell: (news) => turns.push(...news.turns),
    keep: () => undefined,
  });
  await desk.learn(known, { mirrors: [new URL("/models/", page.address).href] });
  const { port1, port2 } = new MessageChannel();
  device.serve(new LocalPort(port1), true);
  await desk.join(port2, device.place.key, true);
  await desk.ask(question);
  while (!["done", "failed"].includes(turns.at(-1)?.step)) await sleep(20);
  desk.close();
  return turns.at(-1).words.join("");
}

const people = [
  // A phone alone is too small for every model that can answer.
  { who: "a phone", isPhone: true, small: "Tiny stories", bigger: "SmolLM2 360M" },
  { who: "a computer", isPhone: false, small: "SmolLM2 360M", bigger: "MiniCPM5 1B" },
];
for (const { who, isPhone, small, bigger } of people) {
  const options = { skip: skip || (!has(bigger) && `${bigger} is not here`), timeout: 1_200_000 };
  test(`three phones bring ${bigger} to somebody with ${who}, one leaves in the middle, and all are paid`, options, (t) =>
    bringBigger(t, isPhone, small, bigger));
}

async function bringBigger(t, isPhone, small, bigger) {
  const step = stopwatch(t);
  const asker = await visit(t, "asker", { isPhone });
  await until(asker, ({ stellar, model, next }) => stellar === "connected" && model?.name === small && !next, 240);
  step(`somebody asks alone, with ${small}`);

  const phone = { address: `${page.address}#earn`, isPhone: true };
  const strangers = await Promise.all(Array.from({ length: STRANGERS }, (_, i) => visit(t, `stranger ${i + 1}`, phone)));
  const ids = (await Promise.all(strangers.map((tab) => until(tab, isWaiting, 240)))).map(({ me }) => me);
  step("three strangers offer their phones");
  await until(asker, ({ lobby }) => lobby?.devices === STRANGERS);
  step("the page counts all of them");

  await asker.getByRole("button", { name: "Let them help" }).click();
  const strangersIn = ({ devices }) => devices.filter(({ id }) => ids.includes(id));
  await until(asker, (state) => strangersIn(state).length > 0);
  step("the first one is called");
  await until(asker, (state) => strangersIn(state).some(({ layers }) => layers));
  step("the first one is connected and has a slice");
  await until(asker, ({ model, next }) => model?.name === bigger && !next, 300);
  step(`${bigger} takes over`);
  const isAtWork = (state) => strangersIn(state).filter(({ step, layers }) => step === "ready" && layers).length === STRANGERS;
  await until(asker, isAtWork, 120);
  step("all three are ready");

  // Whoever came while the tiny model was still telling a tale has checked that, and is paid for it.
  const before = new Map(strangersIn(await stateOf(asker)).map(({ id, earned }) => [id, earned]));
  step(`they have earned ${[...before.values()].join(" + ")} units with tales`);
  await ask(asker, QUESTION);
  const hasBegun = (state) => state.turns.at(-1)?.words.length >= 5 && strangersIn(state).every(({ words }) => words > 0);
  const begun = await until(asker, hasBegun, 120);
  step(`${begun.turns.at(-1).words.length} words are there, and everybody has worked on them`);
  const leads = strangersIn(begun).filter(({ job }) => job === "run");
  const leaver = ids.indexOf((leads[0] ?? strangersIn(begun)[0]).id);
  const left = (await stateOf(asker)).turns.at(-1);
  await strangers[leaver].close({ runBeforeUnload: false });
  assert.equal(left.step, "writing", "it leaves in the middle of the answer");
  step(`one that ${leads.length ? "runs a slice" : "checks others"} leaves after ${left.words.length} words`);

  const { turns } = await until(asker, ({ turns }) => !["waiting", "writing"].includes(turns.at(-1).step), 300);
  const [turn] = turns;
  step(`the answer has ${turn.words.length} words`);
  assert.equal(turn.step, "done", turn.problem);
  assert.equal(turn.proof.model, bigger);
  assert.equal(turn.words.join(""), await alone(bigger, QUESTION));
  step(`one device with the whole model writes the same: ${JSON.stringify(turn.words.join(""))}`);

  // What the contract says, and not what the pages say.
  const chain = await Chain.open(network, { owner: randomBytes(32), courier: randomBytes(32), sleep });
  t.after(() => chain.close());
  const wages = [];
  for (const id of ids) {
    assert(paidTo(turn, id) > 0, "everybody did something");
    const promised = before.get(id) + paidTo(turn, id);
    // The receipt rounds each part that a device had. The page and the contract add up first, and leave out what is
    // less than a unit.
    const parts = turn.proof.shares.filter(({ device }) => device === id).length;
    const paid = async () => Number((await chain.device(bytes(id))).funds - STAKE);
    for (let tries = 0; (await paid()) <= promised - parts / 2 - 1; tries++) {
      assert(tries < 300, `${id} got ${await paid()} units instead of ${promised}`);
      await sleep(200);
    }
    wages.push(await paid());
    assert(wages.at(-1) <= promised + parts / 2 + 1, `${id} got ${wages.at(-1)} units instead of ${promised}`);
  }
  step(`the contract has paid them ${wages.join(" + ")} units`);
  for (const [i, tab] of strangers.entries()) {
    if (i !== leaver) await until(tab, ({ devices }) => devices[0].earned > 0);
  }
}

test("devices work for two people at the same time, and wait for others when they have gone", { skip, timeout: 900_000 }, async (t) => {
  const step = stopwatch(t);
  // Two phones are too small for a model that answers, but with these two computers it runs twice.
  const COUNT = 2;
  const offered = await Promise.all(Array.from({ length: COUNT }, (_, i) => visit(t, `helper ${i + 1}`, { address: `${page.address}#earn` })));
  const ids = (await Promise.all(offered.map((tab) => until(tab, isWaiting, 240)))).map(({ me }) => me);
  const people = await Promise.all(["one", "the other"].map((who) => visit(t, who, { isPhone: true })));
  await Promise.all(people.map((tab) => until(tab, ({ stellar, lobby }) => stellar === "connected" && lobby?.devices === COUNT, 240)));
  step("two devices wait, and two people see them");
  for (const tab of people) await tab.getByRole("button", { name: "Let them help" }).click();
  await Promise.all(people.map((tab) => until(tab, (state) => helpers(state).length === COUNT, 240)));
  step("both work for both");

  await Promise.all(people.map((tab) => ask(tab, "What is the capital of France?")));
  const ends = await Promise.all(people.map((tab) => until(tab, ({ turns }) => turns.at(-1)?.proof?.payment, 240)));
  const paid = ids.map((id) => ends.map(({ turns }) => paidTo(turns[0], id)));
  assert(paid.flat().every((units) => units > 0), `${paid}`);
  // The answers show whole units, and so does the device.
  const isPaid = (sum) => ({ devices }) => devices[0].earned >= sum - 3;
  const before = await Promise.all(offered.map((tab, i) => until(tab, isPaid(paid[i][0] + paid[i][1]))));
  const what = before.map(({ devices: [{ words }] }, i) => `${paid[i].join(" + ")} units for ${words} words`);
  step(`both have their answer, and the devices have earned ${what.join(" and ")}`);

  await people[0].close({ runBeforeUnload: false });
  await ask(people[1], "And of Italy?");
  await until(people[1], ({ turns }) => turns.length === 2 && turns[1].step === "done", 120);
  step("one leaves, and the other gets the next answer");
  await people[1].close({ runBeforeUnload: false });
  const after = await Promise.all(offered.map((tab) => until(tab, isWaiting, 30)));
  for (const [i, { devices: [last] }] of after.entries()) {
    const [first] = before[i].devices;
    assert(last.earned > first.earned && last.words > first.words, "it still shows everything that it has done");
  }
  step("they wait again");

  await offered[0].reload();
  const { devices: [again], me: same } = await until(offered[0], isWaiting, 60);
  const [last] = after[0].devices;
  assert.deepEqual([same, again.words, again.earned], [ids[0], last.words, last.earned], "also after a reload");
  step("the page of one is loaded again, and it waits again");
});

test("a phone that came by the link is back by itself when its connection breaks", { skip, timeout: 900_000 }, async (t) => {
  const step = stopwatch(t);
  const asker = await visit(t, "asker", { isPhone: true });
  const { room } = await until(asker, ({ stellar, room }) => stellar === "connected" && room, 240);
  step("the link is there");
  const phone = await visit(t, "phone", { address: room.link, isPhone: true });
  const { devices: [device], me } = await until(phone, isWorking, 240);
  assert.equal(device.kind, "phone");
  assert.equal(new URL(phone.url()).hash, "", "nobody can read the invitation from the address bar");
  step("a phone has opened it and works");
  const { type, screen } = await phone.evaluate(() => ({ type: locks.at(-1)?.type, screen: locks.map(({ released }) => !released) }));
  t.diagnostic(`it keeps its screen on: ${type ?? "no, this browser does not allow it"} ${screen}`);
  if (nameOf(phone) === "chromium") assert(type === "screen" && screen.every(Boolean));

  await phone.evaluate(() => connections.forEach((connection) => connection.close()));
  await until(phone, ({ devices }) => devices[0].step !== "ready", 30);
  await until(phone, isWorking, 60);
  step("its connection broke, and it works again");
  await phone.reload();
  assert.equal((await until(phone, isWorking, 120)).me, me, "it is still the same device");
  step("its page was loaded again without the invitation in the address bar, and it works again");
});

test("the code lets one phone in at once, and everybody else who has it a little later", { skip, timeout: 900_000 }, async (t) => {
  const step = stopwatch(t);
  const asker = await visit(t, "asker", { isPhone: true });
  const { room } = await until(asker, ({ stellar, room }) => stellar === "connected" && room, 240);
  const chain = await Chain.open(network, { owner: randomBytes(32), courier: randomBytes(32), sleep });
  t.after(() => chain.close());
  const notes = [];
  chain.watch((event) => event.name === "said" && [2, 3].includes(event.data[0]) && notes.push(event.data[0]));
  /** The first bytes of all new notes: 2 for calls, 3 for answers. Two ledgers later, none is on its way any more. */
  const posted = async () => {
    const { ledger } = chain;
    while (chain.ledger < ledger + 2) await sleep(100);
    return notes.splice(0).sort();
  };
  /** The next code, once it has a gift. */
  const nextCode = async (last) => {
    const isNew = ({ room: { code } }) => code?.includes(".") && code !== last;
    const { room: { code } } = await until(asker, isNew, 30);
    const { ticket } = await readInvite(code);
    while (!(await takeGift(chain, ticket.gift))) await sleep(100);
    return code;
  };
  /** Somebody points a phone at a code. */
  const scan = async (who, code) => {
    const start = performance.now();
    const phone = await visit(t, who, { address: code, isPhone: true });
    const secret = code.split(".").at(-1);
    const seen = await phone.evaluate(() => JSON.stringify([location.href, history.state, { ...localStorage }, { ...sessionStorage }]));
    assert(!seen.includes(secret), "the secret is only in the memory of the page");
    const { me } = await until(phone, isWorking, 120);
    t.diagnostic(`${who} works after ${((performance.now() - start) / 1_000).toFixed(1)} s`);
    await until(asker, (state) => helpers(state).some(({ id }) => id === me), 30);
    return phone;
  };
  const leave = (...phones) => Promise.all(phones.map((phone) => phone.close({ runBeforeUnload: false })));

  await asker.getByRole("button", { name: "Add a device" }).click();
  const first = await nextCode();
  assert(first.startsWith(`${room.link}.`));
  step("the code is there, and so is its gift");
  // The network also tells what was posted a while ago, in another test.
  await posted();
  const phone = await scan("a phone", first);
  step("a phone has scanned it and works");
  assert.deepEqual(await posted(), [2], "one note was enough");
  assert.equal(await takeGift(chain, (await readInvite(first)).ticket.gift), null, "it has taken the gift");
  const second = await nextCode(first);
  step("the next code is there, and so is its gift");
  await phone.reload();
  await until(phone, isWorking, 60);
  step("the first phone was loaded again, and works again without a code");
  assert.deepEqual(await posted(), [2, 3]);
  await leave(phone);

  step("it leaves");
  const late = await scan("a photograph", first);
  step("somebody has a photograph of the used code, and works");
  assert.deepEqual(await posted(), [2, 3]);
  await leave(late);

  step("it leaves");
  const both = await Promise.all([scan("one of two", second), scan("the other of two", second)]);
  step("two have scanned the next code at the same moment, and both work");
  assert.deepEqual(await posted(), [2, 2, 3]);
  await leave(...both);

  // Nothing in it is there any more but the room.
  const { ticket } = await readInvite(second);
  const [gift, name] = [randomBytes(16), "gone"];
  const { id, door } = await readInvite(room.link);
  step("they leave");
  const old = await scan("a phone with a code from yesterday", inviteLink({ id, door: { key: door } }, room.link, { gift, shown: { ...ticket.shown, name } }));
  step("somebody has a code from yesterday, and works");
  assert.deepEqual(await posted(), [2, 3]);
  await leave(old);
});

test("a phone in the lobby is gone while nobody looks at it", { skip, timeout: 900_000 }, async (t) => {
  const step = stopwatch(t);
  const asker = await visit(t, "asker", { isPhone: true });
  // Whoever has helped in another test may have been torn away without a goodbye.
  await until(asker, ({ lobby }) => lobby?.devices === 0, 240);
  step("nobody is in the lobby");
  const phone = await visit(t, "phone", { address: `${page.address}#earn`, isPhone: true });
  await until(phone, isWaiting, 240);
  step("a phone waits in the lobby");
  await until(asker, ({ lobby }) => lobby.devices === 1, 30);
  step("somebody else sees it there");
  await phone.evaluate(() => hide(true));
  await until(asker, ({ lobby }) => lobby.devices === 0, 30);
  step("it is in a pocket, and nobody calls it");
  await phone.evaluate(() => hide(false));
  await until(asker, ({ lobby }) => lobby.devices === 1, 30);
  step("somebody looks at it, and it waits again");
  await phone.close({ runBeforeUnload: false });
  await until(asker, ({ lobby }) => lobby.devices === 0, 30);
  step("its page was closed, and nobody calls it");
});

test("somebody with a VPN hears of it before anything else", { skip, timeout: 300_000 }, async (t) => {
  const step = stopwatch(t);
  const helper = await visit(t, "helper", { address: `${page.address}#earn`, isStrict: true });
  const { problem, me, stellar } = await until(helper, ({ problem }) => problem);
  assert.match(problem, /VPN/);
  assert.deepEqual([me, stellar], [null, "connecting"], "nothing was paid for yet");
  step("the page says that a VPN hides the device");
});
