// The desk of the person who asks: what the page gets to see while devices answer, lie and leave.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Desk } from "../src/swarm/desk.ts";
import { Device } from "../src/swarm/device.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { chain, createSwarm } from "../src/swarm/state.ts";
import { hex, loadEngine, place, time } from "./swarm.mjs";

// On the page, the tiny model only tells tales.
const TINY = { ...MODELS[0], job: "answers" };
const QUESTION = "Once upon a time";

const desks = [];
after(() => desks.forEach((desk) => desk.close()));

/** A desk, and a page that draws nothing but keeps what it hears. */
async function open({ id = 5n } = {}) {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
  const session = { network: new Uint8Array(32).fill(7), contract: new Uint8Array(32).fill(8), id };
  const page = createSwarm();
  const seen = { flashes: [], proofs: [], matters: [], lists: [], steps: [] };
  const replace = (list, items) => items.reduce((all, item) => [...all.filter((one) => one.id !== item.id), item], list);
  const desk = new Desk(engine, payer, { session, deposit: 1e7, time }, {
    tell({ turns, catches, flashes, ...rest }) {
      const { state } = page;
      page.set({ ...rest, turns: replace(state.turns, turns), catches: replace(state.catches, catches) });
      seen.flashes.push(...flashes);
      for (const { step } of turns) if (seen.steps.at(-1) !== step) seen.steps.push(step);
    },
    prove: (...proof) => seen.proofs.push(proof),
    pursue: (...matter) => seen.matters.push(matter),
    keep: (list, signature) => seen.lists.push({ list, signature }),
  });
  desks.push(desk);
  await desk.learn(TINY);
  return { desk, engine, payer, session, page, seen };
}

async function bring(desk, own = {}, isOwn = false) {
  const device = new Device({ ...(await place()), ...own });
  const { port1, port2 } = new MessageChannel();
  device.serve(new LocalPort(port1), isOwn);
  await desk.join(port2, device.place.key, isOwn);
  return { device, id: hex(device.place.key) };
}

const until = async (what, isTrue) => {
  for (let i = 0; !isTrue(); i++) {
    if (i > 500) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
/** Waits until so many devices have a slice of their own, and everybody is there. */
const ready = (page, count) => {
  const isReady = ({ devices }) => chain(devices).length === count && devices.every(({ step }) => step === "ready");
  return until(`${count} slices`, () => isReady(page.state));
};
/** Asks, and waits until the page has the whole answer. */
const answer = async (desk, page, question) => {
  await desk.ask(question);
  await until("the end", () => page.state.turns.at(-1)?.proof || page.state.turns.at(-1)?.problem);
  return page.state.turns.at(-1);
};

test("the page sees who does what, and an answer grow with its proof", async () => {
  const { desk, page, seen, payer } = await open();
  await until("the models", () => page.state.models.length === 1);
  assert.equal(page.state.models[0].missing, 1);
  const own = await Promise.all([bring(desk), bring(desk), bring(desk)]);
  await ready(page, 3);
  const { devices, model } = page.state;
  assert.deepEqual(model, { name: TINY.name, size: 260032, layers: 5, row: 64, missing: 0 });
  assert.deepEqual(new Set(devices.map(({ id }) => id)), new Set(own.map(({ id }) => id)));
  const run = chain(devices);
  assert.equal(run.length, 3);
  assert.equal(run[0].layers[0], 0);
  assert.equal(run[2].layers[1], 5);
  assert.ok(run.every((device, i) => i === 0 || device.layers[0] === run[i - 1].layers[1]));
  assert.ok(devices.every(({ checks, id, loaded, job }) => checks && checks !== id && loaded === 1 && job === "run"));

  await desk.ask(QUESTION);
  await until("the end", () => page.state.turns[0]?.step === "done");
  const [turn] = page.state.turns;
  assert.deepEqual(seen.steps.slice(-2), ["writing", "done"]);
  const text = turn.words.join("");
  assert.match(text, /^, there was a little /);
  assert.ok(turn.words.length > 100 && turn.cost > 0 && turn.speed > 0);
  const { proof } = turn;
  assert.equal(proof.modelId, TINY.id);
  assert.equal(proof.payment.key, hex(payer));
  assert.equal(proof.payment.total, seen.lists.length > 0 ? proof.payment.total : -1);
  assert.equal(proof.shares.length, 6);
  for (const share of proof.shares) {
    assert.ok(share.checked >= turn.words.length, `${share.checked} of ${turn.words.length} checked`);
    assert.ok(share.words >= turn.words.length && !share.caught && share.work.length === 64);
  }
  const paid = proof.shares.reduce((sum, share) => sum + share.paid, 0);
  assert.ok(Math.abs(paid - turn.cost) <= 3, `${paid} and ${turn.cost}`);
  for (const { earned, words, checked } of page.state.devices) {
    assert.ok(earned > 0 && words > 0 && checked > 0, `${earned} earned, ${words} words, ${checked} checked`);
  }

  const lights = seen.flashes.filter(({ type }) => type === "light");
  assert.ok(lights.some(({ from, row }) => from === null && !row));
  assert.ok(lights.filter(({ from, to }) => from && to).every(({ row }) => row.length === 64));
  assert.equal(Math.max(...lights.map(({ word }) => word)), turn.words.length);
  assert.ok(seen.flashes.some(({ type, right }) => type === "check" && right));
  assert.ok(seen.flashes.some(({ type }) => type === "paid"));

  // The next question goes on with the same story, and nobody reads it again.
  const jobs = () => new Set(own.flatMap(({ device }) => device.jobs));
  const [before, jobsBefore] = [own.map(({ device }) => device.words), jobs()];
  await desk.ask("Then a dog came.");
  await until("the second end", () => page.state.turns[1]?.step === "done");
  const second = page.state.turns[1];
  assert.ok(second.words.length > 10);
  // On a busy computer, one of them can look so slow that the model is cut anew. Then they do have to read it again.
  if (jobs().symmetricDifference(jobsBefore).size > 0) return;
  const most = 2 * (second.words.length + 20);
  own.forEach(({ device }, i) => assert.ok(device.words - before[i] <= most, `${device.words - before[i]} positions`));
});

const right = answerOfOne();
/** What an honest device answers. */
async function answerOfOne() {
  const { desk, page } = await open();
  await bring(desk);
  const { words } = await answer(desk, page, QUESTION);
  return words.join("");
}

for (const how of ["number", "layer", "copy"]) {
  test(`a lie (${how}) is caught, shown with the right numbers around it, and the answer stays right`, async () => {
    const { desk, page, seen } = await open();
    // A device lies only for its owner.
    const crew = await Promise.all([1, 2, 3].map(() => bring(desk, {}, true)));
    await ready(page, 3);
    const liar = chain(page.state.devices)[1].id;
    const writing = answer(desk, page, QUESTION);
    await until("some words", () => page.state.turns[0]?.words.length > 10);
    desk.lie(liar, how);
    const turn = await writing;
    const { catches, devices } = page.state;
    assert.equal(turn.words.join(""), await right);
    assert.equal(catches.length, 1);
    const [found] = catches;
    assert.equal(found.device, liar);
    assert.ok(crew.some(({ id }) => id === found.by && id !== liar));
    assert.equal(found.turn, turn.id);
    assert.ok(found.word >= 0 && found.word <= turn.words.length);
    assert.equal(found.near[found.index - found.nearFrom], found.right);
    assert.ok(found.near.length <= 21 && found.index < found.row);
    assert.notEqual(found.said, found.right);
    assert.equal(devices.find(({ id }) => id === liar).step, "caught");
    assert.equal(chain(devices).length, 2);
    assert.ok(turn.proof.shares.some(({ caught, device }) => caught && device === liar));
    const [[number, accused, finder, evidence]] = seen.proofs;
    assert.deepEqual([number, accused, hex(finder)], [found.id, liar, found.by]);
    assert.ok(evidence.length > 1000);
    assert.ok(seen.flashes.some((flash) => flash.type === "check" && !flash.right && flash.of === liar));
    });
}

test("an answer can be stopped, and a question can wait for the first device", async () => {
  const { desk, page } = await open();
  const waiting = desk.ask(QUESTION);
  await until("the turn", () => page.state.turns[0]?.step === "waiting");
  await desk.ask("Not now");
  assert.equal(page.state.turns.length, 1);
  await bring(desk);
  await until("a few words", () => page.state.turns[0].words.length > 5);
  desk.stop();
  await waiting;
  await until("the end", () => page.state.turns[0].step === "stopped");
  assert.ok(page.state.turns[0].proof);

  const second = desk.ask(QUESTION);
  desk.stop();
  await second;
  await until("the second end", () => page.state.turns[1]?.step === "stopped");
  assert.deepEqual(page.state.turns[1].words, []);
});

test("a device that leaves stays in the picture until the next question", async () => {
  const { desk, page } = await open();
  const [one, two] = await Promise.all([bring(desk), bring(desk)]);
  await ready(page, 2);
  one.device.stop();
  await until("the end of one", () => page.state.devices.find(({ id }) => id === one.id).step === "gone");
  await desk.ask(QUESTION);
  await until("the answer", () => page.state.turns[0]?.step === "done");
  assert.deepEqual(page.state.devices.map(({ id }) => id), [two.id]);
});

test("without money the own devices still work, and nothing is paid", async () => {
  const { desk, page, seen, session } = await open({ id: 0n });
  await bring(desk, {}, true);
  await bring(desk);
  await ready(page, 1);
  assert.equal(page.state.devices.length, 2);
  await desk.ask(QUESTION);
  await until("the answer", () => page.state.turns[0]?.step === "done");
  assert.equal(page.state.turns[0].cost, 0);
  assert.equal(page.state.turns[0].proof.payment, null);
  desk.fund({ session: { ...session, id: 9n }, deposit: 1e7, time }, []);
  await ready(page, 2);
  await desk.ask(QUESTION);
  await until("the second answer", () => page.state.turns[1]?.step === "done");
  assert.ok(page.state.turns[1].cost > 0 && page.state.turns[1].proof.payment.number > 0);
  assert.ok(seen.lists.length > 0);
});

test("the page hears when a download has lost the connection, and when it goes on", async () => {
  const { desk, page } = await open();
  const gate = {};
  const reached = (step) => new Promise((go) => (gate[step] = go));
  const [lost, back] = [reached("lost"), reached("back")];
  const own = await place();
  const load = async (slice, model, { signal, onprogress }) => {
    onprogress(10, 1000);
    // This is too little to talk about, but the news is not.
    onprogress(11, 1000, true);
    await lost;
    onprogress(12, 1000, false);
    await back;
    await own.load(slice, model, { signal });
  };
  await bring(desk, { load });
  const step = () => page.state.devices[0]?.step;
  await until("lost", () => step() === "stalled");
  assert.equal(page.state.devices[0].loaded, 0.011);
  gate.lost();
  await until("back", () => step() === "downloading");
  gate.back();
  await until("there", () => step() === "ready");
});
