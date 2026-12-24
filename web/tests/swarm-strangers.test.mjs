// Whom the person who asks takes in from the lobby. WebRTC, the ledger and the time are simulated, the crypto is real.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { writeAnnouncement } from "../src/swarm/link/announcement.ts";
import { EVERYONE } from "../src/swarm/link/board.ts";
import { announce } from "../src/swarm/link/lobby.ts";
import { joinRoom, readInvite } from "../src/swarm/link/room.ts";
import { newKeyPair } from "../src/swarm/link/secrets.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { hex } from "../src/swarm/protocol.ts";
import { STAKE } from "../src/swarm/stakes.ts";
import { createSwarm } from "../src/swarm/state.ts";
import { Strangers } from "../src/swarm/strangers.ts";
import { Clock, FakeConnection, HostileBoard, newPerson, page } from "./swarm-link-fakes.mjs";

const CALL = 2;
const offer = { kind: "phone", memory: 200, speed: 4_000, wants: 1, gpu: false, holds: [] };

/** As much of the contract as the lobby needs: notes, and what devices have at stake. */
class FakeChain {
  /** Seconds that a ledger takes. */
  pace = 5;
  isReachable = true;
  /** A post takes half a ledger to get into one, and a moment until others see it. */
  board = new HostileBoard(3_000);
  records = new Map();
  /** How many keys every request asked about. */
  asked = [];

  now = () => this.board.now();
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  openCourier = async () => undefined;

  async say(_room, posts) {
    await Promise.all(posts.map(({ to, data }) => this.board.say(to, data)));
  }

  watch(listener) {
    return this.board.listen(({ to, data, at }) => listener({ name: "said", to, data, at }));
  }

  async devices(keys) {
    this.asked.push(keys.length);
    const nothing = { funds: 0n, leaving: 0n, caught: false };
    return new Map(keys.map((key) => [hex(key), this.records.get(hex(key)) ?? nothing]));
  }
}

let clock, chain;
beforeEach(() => {
  clock = new Clock();
  chain = new FakeChain();
  globalThis.location = { href: "https://example.org/swarm/" };
  globalThis.RTCPeerConnection = FakeConnection;
  FakeConnection.network = FakeConnection.hostNetwork = "open";
});
afterEach(() => {
  page.dispatchEvent(new Event("pagehide"));
  for (const connection of FakeConnection.all) connection.close();
  clock.stop();
});

/**
 * The page of somebody who asks. `pick` says whom of the others the next bigger model takes, and `isUseful`
 * who else would get something to do.
 */
async function openPage(pick = () => [], isUseful = () => true) {
  const swarm = createSwarm();
  const [small, big] = ["small", "big"].map((name) => ({ name, size: 1, layers: 1, row: 1, missing: 0 }));
  swarm.set({ stellar: "connected", model: small, models: [small, big] });
  /** What the desk knows, and who is barred. */
  const [known, barred, picks] = [new Map(), new Set(), []];
  let strangers;
  const tell = () => {
    const coming = (strangers?.coming ?? []).filter(({ id }) => !known.has(id));
    swarm.set({ devices: [...known.values(), ...coming] });
  };
  const worker = {
    async join(channel, key, isOwn) {
      assert.equal(isOwn, false);
      const [id, port] = [hex(key), new LocalPort(channel)];
      const nothing = { checks: [], layers: null, bytes: 0, loaded: 0, words: 0, earned: 0, stake: 0, checked: 0 };
      known.set(id, { ...nothing, id, kind: "phone", here: false, job: "run", step: "connecting", canLie: false });
      port.listen({ message: () => undefined, closed: () => (known.delete(id), tell()) });
      tell();
    },
    async pick(others) {
      picks.push(others);
      const needed = pick(others);
      const useful = others.map((_, i) => i).filter((i) => !needed.includes(i) && isUseful(others[i]));
      return { needed, useful };
    },
  };
  strangers = new Strangers({
    swarm,
    chain,
    desk: { me: await newPerson(), worker },
    stakes: { expect: async (key) => assert(chain.records.get(hex(key))?.funds >= STAKE) },
    isBarred: (id) => barred.has(id),
    onchange: tell,
  });
  void strangers.open();
  /** What the desk says about a device from now on. */
  const change = (id, changes) => {
    known.set(id, { ...known.get(id), ...changes });
    tell();
  };
  const here = () => [...known.keys()];
  return { swarm, strangers, known, barred, picks, change, here };
}

/** Somebody who offers a device in the lobby, and what comes of that. */
async function offerDevice(changes = {}, { funds = STAKE, ...record } = {}) {
  const me = await newPerson();
  const id = hex(me.key);
  chain.records.set(id, { funds, leaving: 0n, caught: false, ...record });
  const over = new AbortController();
  const callers = announce(chain.board, me, () => ({ ...offer, ...changes }), { signal: over.signal });
  const ports = [];
  void (async () => {
    for await (const { port } of callers) ports.push(port);
  })();
  return { id, me, ports, leave: () => (over.abort(), ports.forEach((port) => port.close())) };
}

/** Devices in the lobby that nobody runs. Whether they have a stake is said by `funds`. */
async function pretend(count, funds = 0n) {
  const until = Math.floor(chain.now()) + 600;
  const { key: door } = await newKeyPair();
  const people = await Promise.all(Array.from({ length: count }, newPerson));
  const said = await Promise.all(people.map((person) => writeAnnouncement(person, { offer, until, door })));
  for (const { key } of people) chain.records.set(hex(key), { funds, leaving: 0n, caught: false });
  for (const data of said) chain.board.inject(EVERYONE, data);
  return people.map(({ key }) => hex(key));
}

const many = (count, make) => Promise.all(Array.from({ length: count }, make));
const calls = () => chain.board.of(CALL).length;
const waiting = ({ swarm }) => swarm.state.lobby?.devices;
/** The person does something on the page. */
const touch = () => page.dispatchEvent(new Event("pointermove"));

test("one tap, and as many come as the next bigger model takes, with two spare ones", async () => {
  const devices = await many(9, () => offerDevice());
  const home = await openPage((others) => others.slice(0, 3).map((_, i) => i));
  await clock.until(() => waiting(home) === 9, 20_000);
  await clock.pass(20_000);
  assert.deepEqual([calls(), home.picks.length], [0, 0], "nobody is called before the person says so");

  home.strangers.setOpen(true);
  assert.equal(home.swarm.state.open, true);
  await clock.until(() => home.swarm.state.devices.length === 5);
  assert(home.swarm.state.devices.every(({ step, here }) => step === "connecting" && !here), "they are seen at once");
  await clock.until(() => home.here().length === 5, 20_000);
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 1] });
  await clock.pass(60_000);
  assert.deepEqual([home.here().length, calls(), waiting(home)], [5, 5, 4]);
  assert.equal(devices.filter(({ ports }) => ports.length > 0).length, 5);
  assert.equal(home.picks.length, 1, "it is worked out once, as long as nothing changes");
});

test("one model after the other: nobody else is called while the next one gets ready", async () => {
  await many(12, () => offerDevice());
  let most = 1;
  const home = await openPage((others) => others.slice(0, most).map((_, i) => i));
  await clock.until(() => waiting(home) === 12, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 3, 20_000);
  most = 4;
  home.swarm.set({ next: { name: "big", loaded: 0.5 } });
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 1] });
  await clock.pass(30_000);
  assert.equal(home.here().length, 3);
  home.swarm.set({ next: null, model: home.swarm.state.models[1] });
  await clock.until(() => home.here().length === 9, 30_000);
});

test("chance decides who is called, so not everybody runs to the same devices", async () => {
  await many(8, () => offerDevice());
  const teams = new Set();
  for (let i = 0; i < 5; i++) {
    const home = await openPage();
    await clock.until(() => waiting(home) === 8, 20_000);
    home.strangers.setOpen(true);
    await clock.until(() => home.here().length === 2, 30_000);
    teams.add(home.here().sort().join());
    home.strangers.setOpen(false);
    await clock.until(() => home.here().length === 0);
  }
  assert(teams.size > 1, "28 pairs are possible, so five times the same one is no chance");
});

test("only devices that can lose something and are of use are counted and called", async () => {
  const good = await offerDevice();
  const own = await offerDevice();
  await offerDevice({}, { funds: STAKE - 1n });
  await offerDevice({}, { leaving: 1n });
  await offerDevice({}, { caught: true });
  await offerDevice({ memory: 39 });
  await offerDevice({ wants: 7_630 });
  const home = await openPage();
  home.barred.add(own.id);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length > 0, 30_000);
  home.change(good.id, { step: "ready", layers: [0, 9] });
  await clock.pass(60_000);
  assert.deepEqual([home.here(), calls()], [[good.id], 1]);
  assert.equal(waiting(home), 0);
});

test("nobody is called who would have nothing to do", async () => {
  await many(5, () => offerDevice({ memory: 60 }));
  const home = await openPage(() => [], ({ memory }) => memory > 100);
  await clock.until(() => waiting(home) === 5, 20_000);
  home.strangers.setOpen(true);
  await clock.pass(60_000);
  assert.deepEqual([calls(), home.picks.length], [0, 1]);
  const big = await offerDevice({ memory: 200 });
  await clock.until(() => home.here().includes(big.id), 30_000);
  assert.equal(calls(), 1);
});

test("a device can be called again after it has renewed its announcement", async () => {
  const devices = await many(3, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 3, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 20_000);
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 9] });
  // Longer than an announcement counts.
  await clock.pass(200_000);
  assert.deepEqual([home.here().length, waiting(home), home.picks.length], [2, 1, 1]);
  devices.find(({ id }) => id === home.here()[0]).leave();
  await clock.until(() => home.here().length === 1);
  await clock.until(() => home.here().length === 2, 20_000);
});

test("a device that took its stake back since it was listed is not called", async () => {
  const devices = await many(4, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 4, 20_000);
  for (const { id } of devices.slice(0, 3)) chain.records.get(id).leaving = STAKE;
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length > 0, 40_000);
  assert.deepEqual([home.here(), calls()], [[devices[3].id], 1]);
});

test("thousands of made-up devices change nothing, and cost few questions", async () => {
  await pretend(2_000);
  const devices = await many(3, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 3, 60_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 30_000);
  assert(home.here().every((id) => devices.some((device) => device.id === id)));
  assert.equal(calls(), 2);
  assert(chain.asked.length <= 15, `${chain.asked.length} questions about ${chain.asked.reduce((a, b) => a + b)} devices`);
});

test("devices that have a stake but never answer only cost time", async () => {
  await pretend(12, STAKE);
  const devices = await many(3, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 15, 30_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 180_000);
  assert(home.here().every((id) => devices.some((device) => device.id === id)));
  assert(calls() < 40, `${calls()} calls`);
});

test("if somebody does not answer in time, somebody else is called, and whoever comes too late has to go", async () => {
  const [first, second, third] = await many(3, () => offerDevice());
  // The first two hear nothing for a while.
  const home = await openPage();
  await clock.until(() => waiting(home) === 3, 20_000);
  const { board } = chain;
  const held = [];
  const add = board.add.bind(board);
  board.add = (post) => (post.data[0] === CALL && held.length < 2 ? void held.push(post) : add(post));
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 1, 40_000);
  assert.equal(home.swarm.state.devices.length, 1, "the page does not show those who are late");
  for (const post of held) add({ ...post, at: Math.floor(board.now()) });
  await clock.pass(15_000);
  assert.equal(home.here().length, 2, "one of them is still of use");
  const connected = [first, second, third].filter(({ ports }) => ports.some((port) => !port.ended));
  assert.equal(connected.length, 2);
});

test("a device that does nothing has to go, and the next one comes", async () => {
  const devices = await many(3, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 3, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 20_000);
  const [lazy, good] = home.here();
  home.change(good, { step: "ready", layers: [0, 9] });
  home.change(lazy, { step: "downloading", layers: [9, 18], bytes: 1e8 });
  await clock.pass(40_000);
  assert(home.here().includes(lazy));
  await clock.until(() => !home.here().includes(lazy), 10_000);
  await clock.until(() => home.here().length === 2, 30_000);
  const third = devices.find(({ id }) => id !== lazy && id !== good).id;
  assert.deepEqual(home.here().sort(), [good, third].sort());
});

test("a slow device may stay as long as it gets on, but not if it only pretends to", async () => {
  await many(2, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 2, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 20_000);
  const [slow, liar] = home.here();
  for (const id of [slow, liar]) home.change(id, { step: "downloading", layers: [0, 9], bytes: 1e8 });
  for (let i = 1; i <= 12; i++) {
    await clock.pass(10_000);
    if (home.here().includes(slow)) home.change(slow, { loaded: i * 0.02 });
    if (home.here().includes(liar)) home.change(liar, { loaded: i * 0.001 });
  }
  assert.deepEqual([home.here().includes(slow), home.here().includes(liar)], [true, false]);
});

test("whoever is no help waits longer each time, and whoever has worked can soon come back", async () => {
  const lazy = await offerDevice();
  const home = await openPage();
  await clock.until(() => waiting(home) === 1, 20_000);
  home.strangers.setOpen(true);
  setInterval(touch, 60_000);
  const comes = () => clock.until(() => home.here().includes(lazy.id), 400_000);
  const goes = () => clock.until(() => !home.here().includes(lazy.id), 60_000);
  const waits = [];
  for (let i = 0; i < 4; i++) {
    await comes();
    await goes();
    const start = performance.now();
    await clock.until(() => home.swarm.state.devices.length > 0, 400_000);
    waits.push(Math.round((performance.now() - start) / 1_000));
  }
  assert(waits.every((seconds, i) => seconds >= 20 * 2 ** i && seconds <= 20 * 2 ** i + 8), `${waits}`);

  await comes();
  home.change(lazy.id, { step: "ready", layers: [0, 9], words: 1 });
  await clock.pass(3_000);
  lazy.ports.at(-1).close();
  await goes();
  // It could have said goodbye, and three ledgers later that would be known.
  await clock.pass(12_000);
  assert.equal(home.swarm.state.devices.length, 0);
  await clock.until(() => home.here().includes(lazy.id), 15_000);
});

test("when somebody leaves, somebody else takes the place", async () => {
  const devices = await many(4, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 4, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 20_000);
  const [gone] = home.here();
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 9] });
  devices.find(({ id }) => id === gone).leave();
  await clock.until(() => !home.here().includes(gone));
  await clock.until(() => home.here().length === 2, 20_000);
  assert(!home.here().includes(gone));
});

test("when the person closes the lobby again, strangers go after the answer, but not those with the link", async () => {
  await many(4, () => offerDevice());
  const home = await openPage();
  const { swarm, strangers } = home;
  const { link } = await clock.until(() => swarm.state.room);
  const friend = await newPerson();
  chain.records.set(hex(friend.key), { funds: STAKE, leaving: 0n, caught: false });
  await clock.outcome(joinRoom(chain.board, friend, await readInvite(link)));
  await clock.until(() => home.here().length === 1);

  await clock.until(() => waiting(home) === 4, 20_000);
  strangers.setOpen(true);
  await clock.until(() => home.here().length === 3, 20_000);
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 9] });
  swarm.set({ turns: [{ step: "writing" }] });
  strangers.setOpen(false);
  await clock.pass(20_000);
  assert.equal(home.here().length, 3, "nobody goes in the middle of an answer");
  swarm.set({ turns: [{ step: "done" }] });
  await clock.until(() => home.here().length === 1);
  assert.deepEqual(home.here(), [hex(friend.key)]);
  await clock.pass(30_000);
  assert.deepEqual([home.here().length, waiting(home)], [1, 4], "and nobody new comes");
});

test("somebody whose network lets nobody in is told, and nobody is called for nothing", async () => {
  await many(3, () => offerDevice());
  await clock.pass(5_000);
  FakeConnection.network = "hidden";
  const home = await openPage();
  await clock.until(() => home.swarm.state.unreachable !== null);
  assert.match(home.swarm.state.unreachable, /VPN/);
  await clock.until(() => waiting(home) === 3, 20_000);
  home.strangers.setOpen(true);
  await clock.pass(40_000);
  assert.equal(calls(), 0);
  FakeConnection.network = "open";
  await clock.until(() => home.swarm.state.unreachable === null, 20_000);
  await clock.until(() => home.here().length === 2, 20_000);
});

test("if the last look at their stakes fails, the same devices are called a little later", async () => {
  await many(3, () => offerDevice());
  const home = await openPage((others) => others.map((_, i) => i));
  await clock.until(() => waiting(home) === 3, 20_000);
  const { devices } = chain;
  chain.devices = async () => assert.fail("The connection broke.");
  home.strangers.setOpen(true);
  await clock.pass(10_000);
  assert.equal(calls(), 0);
  chain.devices = devices;
  await clock.until(() => home.here().length === 3, 40_000);
});

test("nobody knows who is there as long as Stellar cannot be reached", async () => {
  await many(2, () => offerDevice());
  chain.isReachable = false;
  const home = await openPage();
  await clock.pass(10_000);
  assert.equal(home.swarm.state.lobby, null);
  chain.isReachable = true;
  await clock.until(() => waiting(home) === 2);
});

test("nobody is called while nobody is at the page, but those who are here may stay", async () => {
  const devices = await many(4, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 4, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 20_000);
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 9] });
  await clock.pass(310_000);
  assert.equal(home.here().length, 2);

  // The board has forgotten the first two calls by now.
  devices.find(({ id }) => id === home.here()[0]).leave();
  await clock.pass(60_000);
  assert.deepEqual([home.here().length, calls()], [1, 0], "nobody would see what the next one does");
  touch();
  await clock.until(() => home.here().length === 2, 20_000);
});

test("a device that was ready can leave while nobody asks for anything, and is soon called again", async () => {
  const device = await offerDevice();
  const home = await openPage();
  await clock.until(() => waiting(home) === 1, 20_000);
  home.strangers.setOpen(true);
  const isHere = () => home.here().includes(device.id);
  const comesAndGoes = async () => {
    await clock.until(isHere, 30_000);
    home.change(device.id, { step: "ready", layers: [0, 9] });
    await clock.pass(3_000);
    device.ports.at(-1).close();
    await clock.until(() => !isHere());
  };
  // Somebody else needs it more.
  for (let i = 0; i < 3; i++) await comesAndGoes();
  // In the middle of an answer it is no help.
  home.swarm.set({ turns: [{ step: "writing" }] });
  await comesAndGoes();
  await clock.pass(18_000);
  assert.equal(home.swarm.state.devices.length, 0);
  await clock.until(isHere, 15_000);
});

test("whoever has just left is not called before its goodbye is here", async () => {
  const devices = await many(2, () => offerDevice());
  const home = await openPage();
  await clock.until(() => waiting(home) === 2, 20_000);
  home.strangers.setOpen(true);
  await clock.until(() => home.here().length === 2, 20_000);
  for (const id of home.here()) home.change(id, { step: "ready", layers: [0, 9], words: 1 });
  await clock.pass(1_000);
  for (const device of devices) device.leave();
  await clock.until(() => home.here().length === 0);
  await clock.pass(60_000);
  assert.deepEqual([calls(), waiting(home)], [2, 0]);
});
