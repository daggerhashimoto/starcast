// A device among strangers: what it remembers, what it believes, and when it refuses.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { settle } from "../src/swarm/dispute.ts";
import { accusation, bytesOf, claimBytes, join, judged, sameBytes, sessionBytes, u32 } from "../src/swarm/engine.ts";
import { Member, Seat } from "../src/swarm/member.ts";
import { LAST_NORM, LAYERS, TURNS, WORDS_IN, WORDS_OUT } from "../src/swarm/parts.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { decode, encode, hiring } from "../src/swarm/protocol.ts";
import { graphicsFor, loadEngine, meet, openSlice, place, reference, tiny } from "./swarm.mjs";

const { tokens } = reference;
const LO = 0;
const HI = 2;

const devices = [];
after(() => devices.forEach((device) => device.stop()));

/** Somebody who asks, and a device whose clock can be moved. */
async function begin(own = {}) {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(254));
  const clock = { now: 1000 };
  const time = { ledger: () => clock.now, window: 60, turn: 12 };
  const session = { network: new Uint8Array(32).fill(1), contract: new Uint8Array(32).fill(2), id: 3n };
  const { model } = tiny;
  const terms = { engine, session, payer, model, modelId: engine.fingerprint(model), price: () => 1000, time };
  const got = await meet({ time, ...own });
  devices.push(got.device);
  return { ...got, engine, clock, terms };
}

const hire = async (terms, member, lo = LO, hi = HI) => {
  const seat = new Seat(terms, member, lo, hi, () => undefined);
  await seat.ready;
  return seat;
};

/** Has a device read some tokens from position `from` on. */
async function read({ engine }, seat, from, some, asked = 1e6) {
  const into = some.map((token) => engine.digest(u32(token)));
  const { passed, signed } = seat.run(from, Uint32Array.from(some), into, asked);
  await passed;
  await signed;
}

/** What the contract would ask about a position. */
const ask = ({ session }, { lo, hi, hashes }, position, work = hashes[position]) => ({
  session: sessionBytes(session),
  lo,
  hi,
  position,
  work,
});

/** Until a message has arrived on the other side. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

/** Waits until something is as it should be, but not for ever. */
async function until(isRight) {
  for (let i = 0; i < 100 && !isRight(); i++) await pause();
}

/** Whether a connection ends soon. */
const ends = async ({ port }) => (await until(() => port.ended), port.ended);

/** Lets in what others have sent until now. */
async function knock() {
  const { port1, port2 } = new MessageChannel();
  port2.postMessage(null);
  await new Promise((resolve) => (port1.onmessage = resolve));
  port1.close();
}

/** Has all slices of an engine take 5 ms longer for one thing that they do. Returns what counts how often they did it. */
function slowDown(engine, name) {
  let count = 0;
  const open = engine.open.bind(engine);
  engine.open = (...given) => {
    const slice = open(...given);
    const work = slice[name].bind(slice);
    slice[name] = (...asked) => {
      count++;
      for (const start = performance.now(); performance.now() - start < 5; );
      return work(...asked);
    };
    return slice;
  };
  return () => count;
}

/** Whether the device can show the bytes behind the work hash that it signed. */
async function explains({ device, terms: { engine, model } }, accusation) {
  const { lo, hi, work } = accusation;
  const opening = await device.explain(accusation);
  return !!opening && engine.isOpening(model, lo, hi, device.place.key, work, opening);
}

test("a device can explain everything it signed, long after the job", async () => {
  const swarm = await begin();
  const { terms, member, device, clock } = swarm;
  const seat = await hire(terms, member);
  await read(terms, seat, 0, tokens.slice(0, 20));
  await read(terms, seat, 20, tokens.slice(20, 30));
  // The last six positions are dropped again, and others take their place.
  const dropped = ask(terms, seat, 27);
  await read(terms, seat, 24, [5, 6, 7, 8]);
  const kept = [0, 19, 23, 27].map((position) => ask(terms, seat, position));
  assert.notDeepEqual(dropped.work, kept[3].work);

  assert.ok(await explains(swarm, kept[3]), "while the job goes on");
  seat.leave();
  await until(() => device.jobs.length === 0);
  assert.equal(device.jobs.length, 0);
  for (const one of [...kept, dropped]) assert.ok(await explains(swarm, one), `position ${one.position}`);
  member.port.close();
  await pause();
  assert.ok(await explains(swarm, dropped), "after the connection has ended");

  assert.equal(await device.explain({ ...kept[0], work: new Uint8Array(32) }), null, "never signed");
  assert.equal(await device.explain({ ...kept[0], hi: 3 }), null, "other layers");
  assert.equal(await device.explain({ ...kept[0], position: 40 }), null, "no such position");
  const other = sessionBytes({ ...terms.session, id: 4n });
  assert.equal(await device.explain({ ...kept[0], session: other }), null, "another session");

  // It could be accused until ledger 1060, and after four turns of twelve ledgers it would have heard of it.
  await device.rest();
  clock.now = 1060 + 48;
  const second = await swarm.call();
  (await hire(terms, second)).leave();
  await pause();
  assert.ok(await explains(swarm, kept[0]), "on the last ledger");
  clock.now += 1000;
  device.look();
  assert.ok(await explains(swarm, kept[1]), "as long as somebody asks");
  await device.rest();
  device.look();
  assert.equal(await device.explain(kept[0]), null, "when nobody can ask any more");
});

test("a job that nobody pays for takes no room from others", async () => {
  // It takes a while to find out whether there is money in a session.
  let tell;
  const isFunded = (_, payer) => (payer[0] === poor[0] ? new Promise((resolve) => (tell = resolve)) : Promise.resolve(true));
  const { terms, member, device, call } = await begin({ isFunded });
  const engine = await loadEngine();
  const poor = engine.becomeDevice(new Uint8Array(32).fill(249));
  const model = join(u32(16384, 128, 32, 32, 512, 24575, 2 ** 20, 4096, 2 ** 18), new Uint8Array(32 * 132));
  const large = { ...terms, engine, payer: poor, model, modelId: engine.fingerprint(model), price: () => 4e9 };
  large.session = { ...terms.session, id: 9n };
  const room = device.offer;
  const refused = assert.rejects(hire(large, await call(), 0, 1), /no money/);
  await pause();
  device.look();
  assert.equal(device.offer, room);
  assert.ok(!device.isFull);
  await read(terms, await hire(terms, member), 0, tokens.slice(0, 4));
  tell(false);
  await refused;
});

test("a job that goes on for hours keeps only what it needs", async () => {
  const swarm = await begin({ isOwn: true });
  const { terms, member, device, clock } = swarm;
  const seat = await hire(terms, member);
  await read(terms, seat, 0, tokens.slice(0, 8));
  for (let i = 0; i < 700; i++) {
    await read(terms, seat, 8, [i % 500, 7]);
    clock.now += 5;
    if (i % 20 === 0) device.look();
  }
  const [{ trail }] = device.jobs;
  assert.ok(trail.log.length < 50, `${trail.log.length} messages`);
  assert.ok(await explains(swarm, ask(terms, seat, 9)));
  assert.ok(await explains(swarm, ask(terms, seat, 3)));
});

test("a device does old work only once more, however many questions there are and in whatever order", async () => {
  const swarm = await begin();
  const { terms, member, device } = swarm;
  const { place } = device;
  const seat = await hire(terms, member);
  // The talk goes back to position 8 again and again, and each time it takes another turn.
  await read(terms, seat, 0, tokens.slice(0, 16));
  const asked = [ask(terms, seat, 3), ask(terms, seat, 12)];
  for (let turn = 0; turn < 12; turn++) {
    await read(terms, seat, 8, [40 + turn, 41, 42, 43 + turn, 44, 45]);
    asked.push(ask(terms, seat, 8), ask(terms, seat, 13));
  }
  seat.leave();
  await pause();

  let [slices, positions] = [0, 0];
  const open = place.engine.open.bind(place.engine);
  place.engine.open = (...args) => {
    slices++;
    const slice = open(...args);
    const run = slice.run.bind(slice);
    slice.run = (from, input, asked) => ((positions += input.length), run(from, input, asked));
    return slice;
  };
  const mixed = asked.map((one, i) => [(7 * i) % asked.length, one]).sort(([a], [b]) => a - b);
  const answers = await Promise.all(mixed.map(([, one]) => explains(swarm, one)));
  assert.ok(answers.every((isRight) => isRight));
  assert.equal(slices, 1);
  assert.ok(positions <= asked.length * 22, `${positions} positions`);

  const entry = 2;
  const shown = await device.explain(asked[1], { layer: 0, place: entry });
  const opening = await device.explain(asked[1]);
  const hash = terms.engine.entryHash(terms.model, entry, shown);
  assert.deepEqual(hash, opening.slice(32 * (3 + entry), 32 * (4 + entry)));
  await device.rest();
  assert.ok(await explains(swarm, asked[5]), "also after a rest");
  assert.equal(slices, 2);
});

test("a device that lied cannot explain it away", async () => {
  for (const how of ["number", "layer", "copy", "silent"]) {
    const swarm = await begin();
    const { terms, member, device } = swarm;
    const seat = await hire(terms, member);
    await read(terms, seat, 0, tokens.slice(0, 5));
    const dropped = ask(terms, seat, 4);
    await read(terms, seat, 3, [5, 6]);
    device.lie(how);
    await read(terms, seat, 5, tokens.slice(5, 9));
    const [right, wrong] = [ask(terms, seat, 4), ask(terms, seat, 6)];
    assert.equal(await explains(swarm, wrong), how !== "silent", "showing the wrong numbers gives it away");
    seat.leave();
    await pause();
    // Whether it shows them or not, it cannot say that it did the right work.
    for (const one of [wrong, right, dropped, wrong]) {
      assert.equal(await explains(swarm, one), one !== wrong || how !== "silent", `${how}, position ${one.position}`);
    }
  }
});

test("a device says what its owner wants, and everybody can prove that it was a lie", async () => {
  for (const hasCard of [false, true]) {
    const own = { isOwn: true };
    const { terms, member, device } = hasCard ? (await twins(own))[0] : await begin(own);
    const { engine, session } = terms;
    const seat = await hire(terms, member, 0, 5);
    const prompt = tokens.slice(0, 8);
    member.port.send(encode("say", { job: seat.job, from: 7 }, u32(11, 12)));
    const next = async (from, some) => {
      const into = some.map((token) => engine.digest(u32(token)));
      const { passed, signed } = seat.run(from, Uint32Array.from(some), into, 7);
      await signed;
      return [...(await passed).rows];
    };
    assert.deepEqual(await next(0, prompt), [11]);
    assert.deepEqual(await next(8, [11]), [12]);
    await next(9, [12]);
    seat.leave();
    await until(() => device.jobs.length === 0);
    assert.equal(device.jobs.length, 0);

    const judge = await openSlice(engine, 0, 5);
    judge.run(0, Uint32Array.from([...prompt, 11, 12]), 7);
    const [first, second, honest] = await Promise.all([7, 8, 9].map((at) => device.explain(ask(terms, seat, at))));
    const { evidence } = judged(judge.accuse(7, accusation(seat.statement, seat.hashes.slice(7), first)));
    const { guilty, kind, position, device: key } = engine.look(session.network, session.contract, evidence);
    assert.deepEqual({ guilty, kind, position, key }, { guilty: true, kind: "next", position: 7, key: member.key });
    assert.equal(judge.difference(8, second).kind, "next");
    assert.equal(judge.difference(9, honest).kind, "none", "it only lied where it was told to");
  }
});

test("a device lies for nobody but its owner", async () => {
  const say = (count, from = 0) => (job) => encode("say", { job, from }, u32(...tokens.slice(0, count)));
  const lie = () => encode("lie", { how: "number" });
  const all = { isOwn: true, hi: 5 };
  const cases = [
    ["a stranger", { hi: 5 }, lie],
    ["a stranger with words", { hi: 5 }, say(2)],
    ["a device that never lies", { ...all, canLie: false }, lie],
    ["a device that never lies, with words", { ...all, canLie: false }, say(2)],
    ["no words", all, say(0)],
    ["half a word", all, (job) => encode("say", { job, from: 0 }, new Uint8Array(6))],
    ["words after the last position", all, say(2, 1023)],
    ["a slice that ends before the last layer", { ...all, hi: 4 }, say(2)],
  ];
  for (const [what, { hi, ...own }, write] of cases) {
    const { terms, member } = await begin(own);
    assert.equal(member.about.canLie, own.isOwn === true && own.canLie !== false, what);
    const { job } = await hire(terms, member, 0, hi);
    member.port.send(write(job));
    assert.ok(await ends(member), what);
  }
  const { terms, member } = await begin({ isOwn: true });
  member.port.send(say(2)(1e6));
  await hire(terms, member);
  assert.ok(!member.port.ended, "the job may have ended a moment ago");
});

test("a device answers from the numbers that it still has, and before it does anything else", async () => {
  const swarm = await begin();
  const { terms, member, device } = swarm;
  const old = await hire(terms, member);
  await read(terms, old, 0, tokens.slice(0, 40));
  const past = ask(terms, old, 39);
  old.leave();
  await pause();

  const seat = await hire(terms, member);
  await read(terms, seat, 0, tokens.slice(0, 16));
  const dropped = ask(terms, seat, 12);
  await read(terms, seat, 10, [5, 6, 7, 8]);
  const { engine } = device.place;
  const open = engine.open.bind(engine);
  let slices = 0;
  engine.open = (...given) => (slices++, open(...given));
  for (const position of [0, 9, 10, 13]) assert.ok(await explains(swarm, ask(terms, seat, position)), `${position}`);
  assert.equal(slices, 0, "nothing had to be done again");
  assert.ok(await explains(swarm, dropped));
  assert.equal(slices, 1);

  const order = [];
  const explained = explains(swarm, past).then((isRight) => order.push(isRight && "explained"));
  const worked = read(terms, seat, 14, [9]).then(() => order.push("worked"));
  await Promise.all([explained, worked]);
  assert.deepEqual(order, ["explained", "worked"]);
});

test("a device promises no more than what is free and what it could explain in time", async () => {
  // A quarter of a turn of twelve ledgers is fifteen seconds. Hashing is a third of the work.
  const slow = await place();
  slow.engine.hashing = () => 10;
  const careful = await begin({ ...slow });
  assert.equal(careful.member.about.memory, 50);
  const own = await begin({ ...(await place()), isOwn: true });
  assert.equal(own.member.about.memory, 100, "nobody accuses their own device");

  const quick = await place();
  quick.engine.hashing = () => 1e6;
  const swarm = await begin({ ...quick, memory: 0.2 });
  const { terms, member, device, engine } = swarm;
  assert.equal(device.offer, 0.2);
  await hire(terms, member, 1, 3);
  const layers = (2 * engine.size(terms.model, 4) + engine.size(terms.model, 2)) / 1e6;
  assert.ok(Math.abs(device.offer - (0.2 - layers)) < 1e-9);

  const lame = await place();
  lame.engine.hashing = () => 0.001;
  const other = await begin({ ...lame });
  await assert.rejects(hire(other.terms, other.member, 3, 4), /too slow/);
});

test("a device is as fast as the best of its last measurements", async () => {
  const home = await place();
  const measured = [300, 4000, 90, 700, ...new Array(20).fill(2500)];
  home.engine.speed = () => measured.shift();
  const { device, member } = await begin(home);
  assert.equal(member.about.speed, 4000);
  for (let i = 0; i < 10; i++) device.measure();
  assert.equal(device.speed, 4000);
  for (let i = 0; i < 2; i++) device.measure();
  assert.equal(device.speed, 2500, "after a while it knows that it has become slower");
});

test("a device stops working for a session that is empty, until somebody pays into it again", async () => {
  let isFunded = true;
  const { terms, member, device } = await begin({ isFunded: async () => isFunded });
  const seat = await hire(terms, member);
  await read(terms, seat, 0, tokens.slice(0, 4));
  device.quit(4n);
  await read(terms, seat, 4, tokens.slice(4, 6));
  device.quit(3n);
  await assert.rejects(read(terms, seat, 6, tokens.slice(6, 8)), /no money left/);
  isFunded = false;
  await assert.rejects(hire(terms, member), /no money/);
  isFunded = true;
  await read(terms, await hire(terms, member), 0, tokens.slice(0, 4));
});

test("a high price for one job buys no patience for another one", async () => {
  const { terms, member } = await begin();
  await hire({ ...terms, price: () => 4e9 }, member, 0, 1);
  const cheap = await hire(terms, member);
  for (let i = 0; i < 1024; i += 32) await read(terms, cheap, 0, tokens.slice(0, 32));
  await read(terms, cheap, 0, tokens.slice(0, 1));
  await assert.rejects(read(terms, cheap, 0, tokens.slice(0, 1)), /not been paid/);
});

test("a device takes the last list even when it has no job any more, and calling again brings no new patience", async () => {
  const paid = [];
  const swarm = await begin({ onpaid: (session, list) => paid.push([session.id, list]) });
  const { terms, member, device, engine } = swarm;
  const seat = await hire(terms, member);
  // It works on 1,024 positions without money. The message that goes beyond is the last one.
  for (let i = 0; i < 65; i++) await read(terms, seat, 0, tokens.slice(0, 16));
  assert.equal(device.earned, 1_040_000);
  await assert.rejects(read(terms, seat, 0, tokens.slice(0, 1)), /has not been paid/);
  const again = await swarm.call();
  const second = await hire(terms, again);
  await assert.rejects(read(terms, second, 0, tokens.slice(0, 1)), /has not been paid/);

  seat.leave();
  second.leave();
  const pay = (number, total, key = engine) => {
    const list = engine.payment(terms.session, number, [{ device: member.key, total }]);
    member.port.send(encode("paid", { number: Number(number) }, join(key.sign(list), list)));
  };
  pay(2n, 1040n);
  pay(1n, 1100n); // An older list.
  pay(3n, 1000n); // Less than before.
  await until(() => paid.length > 0);
  assert.deepEqual(paid.map(([id]) => id), [3n]);
  await read(terms, await hire(terms, again), 0, tokens.slice(0, 1));

  const stranger = await loadEngine();
  stranger.becomeDevice(new Uint8Array(32).fill(253));
  pay(4n, 1200n, stranger);
  assert.ok(await ends(member), "a list with a wrong signature ends the connection");
  const totals = Array.from({ length: 65 }, (_, i) => ({ device: new Uint8Array(32).fill(i), total: 5000n }));
  const long = engine.payment(terms.session, 5n, [...totals.slice(1), { device: member.key, total: 5000n }]);
  again.port.send(encode("paid", { number: 5 }, join(engine.sign(long), long)));
  assert.ok(await ends(again), "the contract would not take a list with 65 names");
  assert.equal(paid.length, 1);
});

test("a device takes no more than twice what it has room for, and holds the same numbers only once", async () => {
  const swarm = await begin({ memory: 0.1 });
  const { terms, member, engine, device } = swarm;
  const layer = engine.size(terms.model, 4);
  assert.ok(layer > 40_000 && layer < 80_000, `${layer} bytes`);
  const [one, two] = [await hire(terms, member, 1, 3), await hire(terms, member, 1, 3)];
  assert.equal(device.jobs.length, 2);
  await assert.rejects(hire(terms, member, 3, 5), /no room/);
  one.leave();
  two.leave();
  await hire(terms, member, 3, 4);
});

test("a device works for nobody without money, for a stranger's key, or below its price", async () => {
  const swarm = await begin({ isFunded: async ({ id }) => id === 3n, wants: 1e6 });
  const { terms, member, call } = swarm;
  await assert.rejects(hire({ ...terms, session: { ...terms.session, id: 9n } }, member), /no money/);
  await assert.rejects(hire({ ...terms, price: () => 1 }, member), /too little/);
  await hire(terms, member);
  const thief = await call();
  const seat = new Seat({ ...terms, payer: new Uint8Array(32) }, thief, LO, HI, () => undefined);
  await assert.rejects(seat.ready);
  assert.ok(thief.port.ended);
  assert.ok(!member.port.ended);
});

test("a stranger cannot take a session away from whoever pays for it", async () => {
  const stranger = await loadEngine();
  const key = stranger.becomeDevice(new Uint8Array(32).fill(253));
  const isFunded = async (_, payer) => !sameBytes(payer, key);
  const { terms, member, call } = await begin({ isFunded });
  await assert.rejects(hire({ ...terms, engine: stranger, payer: key }, member), /no money/);
  await read(terms, await hire(terms, await call()), 0, tokens.slice(0, 4));
});

test("nobody can hire a device in the name of somebody else", async () => {
  const stranger = await loadEngine();
  const key = stranger.becomeDevice(new Uint8Array(32).fill(253));
  for (const [isOwn, id] of [[false, 3n], [true, 3n], [true, 0n]]) {
    const swarm = await begin({ isOwn });
    const terms = { ...swarm.terms, session: { ...swarm.terms.session, id } };
    const { engine, payer, session } = terms;
    const sign = (by, session, device) => by.sign(hiring(sessionBytes(session), device));
    const right = sign(engine, session, swarm.member.key);
    const wrong = {
      "somebody else signed": sign(stranger, session, swarm.member.key),
      "another session": sign(engine, { ...session, id: id + 1n }, swarm.member.key),
      "another device": sign(engine, session, key),
      "a payment": engine.sign(engine.payment(session, 1n, [{ device: swarm.member.key, total: 1n }])),
      "one wrong bit": right.with(0, right[0] ^ 1),
    };
    for (const [what, signature] of Object.entries(wrong)) {
      const member = await swarm.call();
      member.passFor = () => signature;
      await assert.rejects(hire(terms, member));
      assert.ok(member.port.ended, what);
    }
    assert.equal(swarm.device.jobs.length, 0);
    const seat = await hire(terms, swarm.member);
    await read(terms, seat, 0, tokens.slice(0, 4));
    assert.deepEqual(swarm.device.jobs[0].account.payer, payer);
  }
});

test("nobody gets more than a few jobs at once, and all of them after another", async () => {
  // The contract takes its time.
  let tell;
  const told = new Promise((resolve) => (tell = resolve));
  const { terms, member, device, call } = await begin({ isFunded: () => told });
  const seats = Array.from({ length: 100 }, () => hire(terms, member).then(() => "hired", () => "refused"));
  assert.ok((await Promise.all(seats)).every((what) => what === "refused"));
  assert.ok(member.port.ended);
  assert.equal(device.jobs.length, 0);

  tell(true);
  const second = await call();
  for (let i = 0; i < 100; i++) (await hire(terms, second)).leave();
  await read(terms, await hire(terms, second), 0, tokens.slice(0, 4));
});

test("nobody can make a device ask the contract again and again", async (t) => {
  const clock = performance.now.bind(performance);
  let skipped = 0;
  t.mock.method(performance, "now", () => clock() + skipped);
  const asked = [];
  const isFunded = async ({ id }) => (asked.push(id), await pause(), id === 3n);
  const { terms, member, call } = await begin({ isFunded });
  for (let i = 0; i < 10; i++) (await hire(terms, member)).leave();
  assert.deepEqual(asked, [3n]);
  skipped += 61_000;
  await hire(terms, member);
  assert.deepEqual(asked, [3n, 3n], "there may be nothing left after a while");

  asked.length = 0;
  const empty = { ...terms, session: { ...terms.session, id: 9n } };
  const [second, third] = [await call(), await call()];
  for (let i = 0; i < 100; i++) new Seat(empty, second, LO, HI, () => undefined).leave();
  for (let i = 0; i < 2; i++) await assert.rejects(hire(empty, third), /no money/);
  assert.ok(!third.port.ended);
  await assert.rejects(hire(empty, third));
  assert.ok(third.port.ended && !member.port.ended);
  assert.ok(asked.length <= 6, `it asked ${asked.length} times`);
});

test("nobody can fill the memory of a device with questions that wait", async () => {
  const { terms, member, device, call } = await begin();
  const goOn = hold(device);
  const seat = new Seat(terms, member, LO, HI, () => undefined);
  const flood = async (count, body) => {
    const stranger = await call();
    const { job } = new Seat(terms, stranger, LO, HI, () => undefined);
    const send = (id) => stranger.port.send(encode("run", { id, job, from: 0, asked: 0 }, body));
    for (let id = 0; id < count; id++) send(id);
    await pause();
    const isFine = !stranger.port.ended;
    for (let id = 0; id < 10; id++) send(count + id);
    return isFine && (await ends(stranger));
  };
  assert.ok(await flood(12, new Uint8Array(5e6)), "long ones");
  assert.ok(await flood(63_995, new Uint8Array(4)), "many");
  goOn();
  await seat.ready;
  await read(terms, seat, 0, tokens.slice(0, 4));
});

test("a slow device may fall behind by a whole answer", async () => {
  const { terms, member } = await begin();
  const seat = await hire(terms, member);
  const words = Array.from({ length: 1000 }, (_, i) => tokens[i % tokens.length]);
  await Promise.all(words.map((token, i) => read(terms, seat, i, [token])));
  assert.equal(seat.hashes.length, 1000);
});

test("a question of the contract comes before everything that others ask", async () => {
  for (const hasCard of [false, true]) {
    const home = await place();
    const count = slowDown(home.engine, "shown");
    const graphics = hasCard ? await graphicsFor(home.key) : undefined;
    const { device, terms, member } = await begin({ ...home, graphics });
    const seat = await hire(terms, member);
    await read(terms, seat, 0, tokens.slice(0, 8));
    const about = (i) => ({ job: seat.job, position: i % 8, layer: 1, place: i % 22 });
    const others = Array.from({ length: 200 }, (_, i) => member.ask("show", about(i)));
    await knock();
    assert.ok(await device.explain(ask(terms, seat, 3), { layer: 1, place: 0 }));
    assert.ok(count() < 10, `${count()} of others came first`);
    await Promise.all(others);
    await assert.rejects(read(terms, seat, 8, new Array(65).fill(1)), /too much at once/);
  }
});

test("a question of the contract comes before the work of all jobs, however many there are", async () => {
  const home = await place();
  const count = slowDown(home.engine, "run");
  const { device, terms, member } = await begin(home);
  const seats = [];
  for (let i = 0; i < 20; i++) seats.push(await hire(terms, member));
  for (const seat of seats) await read(terms, seat, 0, tokens.slice(0, 8));
  const work = seats.flatMap((seat) => [8, 9, 10].map((at) => read(terms, seat, at, [tokens[at]])));
  // All of them wait for the first answer. The next question has to come before them too.
  for (const seat of seats.slice(0, 4)) {
    const before = count();
    await knock();
    assert.ok(await device.explain(ask(terms, seat, 3)));
    assert.ok(count() - before < 5, `${count() - before} of others came first`);
  }
  await Promise.all(work);
});

test("whoever found a device in the lobby and does not use it has to let it go when somebody else calls", async (t) => {
  const clock = performance.now.bind(performance);
  let skipped = 0;
  t.mock.method(performance, "now", () => clock() + skipped);
  const wait = async (device, seconds) => {
    skipped += 1000 * seconds;
    device.look();
    await pause();
  };
  const guests = await Promise.all([begin({ isBrief: true }), begin({ isBrief: true, memory: 1 }), begin()]);
  const [idle, busy, friend] = guests;
  const seat = await hire(busy.terms, busy.member);
  for (const { device } of guests) await wait(device, 17);
  assert.ok(guests.every(({ member }) => !member.port.ended));
  await wait(idle.device, 20);
  assert.ok(idle.member.port.ended, "a minute without a job");

  // With a job it is five minutes, and every word counts.
  const { device } = busy;
  const room = device.offer;
  await wait(device, 200);
  await read(busy.terms, seat, 0, tokens.slice(0, 5));
  await wait(device, 200);
  assert.equal(device.idle, 0);
  const second = await busy.call();
  assert.ok(!busy.member.port.ended, "somebody uses it");
  await wait(device, 110);
  assert.ok(second.port.ended, "a minute without a job");
  assert.equal(device.idle, 1);
  assert.ok(device.offer > room, "the next one can have all of it");

  // Nobody else needs it, so it still works for whoever reads for an hour.
  await wait(device, 3_600);
  assert.ok(!busy.member.port.ended);
  await read(busy.terms, seat, 5, tokens.slice(5, 9));
  assert.equal(device.idle, 0);
  assert.ok(device.offer < room && device.offer > room - 0.1, "it has to remember a few words");
  await wait(device, 301);
  const third = await busy.call();
  assert.ok((await ends(busy.member)) && !third.port.ended);
  assert.equal(device.jobs.length, 0);

  await wait(friend.device, 1e5);
  await friend.call();
  assert.ok(!friend.member.port.ended, "whoever made a link can take their time");
});

test("nonsense ends the connection and nothing else", async () => {
  const swarm = await begin();
  const { terms, member, call } = swarm;
  await hire(terms, member);
  const about = sessionBytes(terms.session);
  const body = join(about, terms.payer, terms.engine.sign(hiring(about, member.key)), terms.model);
  const bad = [
    new Uint8Array(3),
    u32(1000, 1),
    encode("hello", { version: 1, kind: "phone", memory: 1, speed: 1, canLie: true }, new Uint8Array(32)),
    encode("job", { job: 1, lo: 0, hi: 2, price: 1, isAnswer: false }, new Uint8Array(50)),
    encode("job", { job: 1, lo: 3, hi: 2, price: 1000, isAnswer: false }, body),
    encode("job", { job: 1, lo: 0, hi: 99, price: 1000, isAnswer: false }, body),
    encode("paid", { number: 1 }, bytesOf(new Uint32Array(20))),
  ];
  for (const bytes of bad) {
    const one = await call();
    const text = new TextDecoder().decode(bytes.slice(0, 60));
    one.port.send(bytes);
    assert.ok(await ends(one), text);
  }
  assert.ok(!member.port.ended);
});

/** Two devices with the same key and the same work. One has a graphics card. Returns that one first. */
async function twins(own = {}) {
  const home = await place();
  const graphics = await graphicsFor(home.key);
  return [await begin({ ...home, graphics, ...own }), await begin({ ...(await place(home)), ...own })];
}

/** A talk that goes back twice: the first position of every message, and how many there are. */
const TALK = [[0, 16], [16, 5], [21, 1], [18, 2], [20, 3], [7, 9], [16, 1]];

test("a graphics card and the processor sign the same, and can show the same", async () => {
  const both = await twins();
  const seats = await Promise.all(both.map(({ terms, member }) => hire(terms, member, 0, 3)));
  for (const [from, count] of TALK) {
    await Promise.all(both.map(({ terms }, i) => read(terms, seats[i], from, tokens.slice(from + 1, from + 1 + count))));
  }
  const [{ device, terms, member }, { member: other }] = both;
  assert.deepEqual(seats[0].statement, seats[1].statement);
  assert.deepEqual(seats[0].hashes, seats[1].hashes);
  assert.equal(member.about.speed, 50_000);
  assert.equal(device.place.graphics.slices, 1);

  const claim = (position) => claimBytes(seats[0].statement, seats[0].hashes.slice(position));
  const questions = [0, 7, 16].flatMap((position) => [
    ["open", { position }],
    ["show", { position, layer: 1, place: 4 }],
    ["confirm", { position, layer: 2, place: 0, index: 1 }, claim(position)],
  ]);
  for (const [type, about, body] of questions) {
    const answers = [member, other].map((one, i) => one.ask(type, { job: seats[i].job, ...about }, body));
    const [found, right] = await Promise.all(answers);
    assert.ok(right.length > 0);
    assert.ok(sameBytes(found, right), `${type} at ${about.position}`);
  }
  for (const type of ["open", "show"]) {
    const about = { job: seats[0].job, position: 17, layer: 1, place: 4 };
    await assert.rejects(member.ask(type, about), /makes no sense/, `${type} what is not there`);
  }
  assert.ok(device.jobs[0].card, "it is still on the graphics card");
});

test("a graphics card can prove that somebody lied, and a device with one can be proven wrong", async () => {
  for (const isLiar of [false, true]) {
    const [{ device, terms, member }] = await twins();
    const { terms: _, ...rival } = await begin();
    const seats = [await hire(terms, member), await hire(terms, rival.member)];
    for (const seat of seats) await read(terms, seat, 0, tokens.slice(0, 9));
    (isLiar ? device : rival.device).lie("number");
    for (const seat of seats) await read(terms, seat, 9, tokens.slice(9, 12));
    const { wrong, caught, isOpen } = await settle(terms, 9, ...seats);
    assert.deepEqual(wrong, [seats[isLiar ? 0 : 1]]);
    assert.equal(caught[0].finder, seats[isLiar ? 1 : 0].member);
    assert.ok(!isOpen);
    assert.equal(device.jobs[0].card === null, isLiar, "the graphics card itself never lies");
    assert.equal(device.place.graphics.slices, isLiar ? 0 : 1);
  }
});

test("if a graphics card is lost at any moment, the processor goes on, and nobody notices", async () => {
  for (let steps = 0; steps <= 2 * TALK.length; steps++) {
    const both = await twins();
    const [{ device, port, terms, member }] = both;
    const { graphics } = device.place;
    const sent = [];
    const send = port.send.bind(port);
    port.send = (bytes) => (sent.push(decode(bytes).type), send(bytes));
    const seats = await Promise.all(both.map(({ terms, member }) => hire(terms, member, 0, 3)));
    graphics.steps = steps;
    for (const [from, count] of TALK) {
      await Promise.all(both.map(({ terms }, i) => read(terms, seats[i], from, tokens.slice(from + 1, from + 1 + count))));
    }
    assert.deepEqual(seats[0].statement, seats[1].statement, `lost after ${steps} steps`);
    const work = sent.filter((type) => type === "rows" || type === "work");
    assert.deepEqual(work, TALK.flatMap(() => ["rows", "work"]));
    const isLost = steps < 2 * TALK.length;
    assert.equal(device.jobs[0].card === null, isLost);
    assert.equal(graphics.slices, isLost ? 0 : 1);
    assert.ok(await explains(both[0], ask(terms, seats[0], 16)));

    const next = await hire(terms, member, 0, 3);
    await read(terms, next, 0, tokens.slice(1, 17));
    assert.deepEqual(next.hashes, (await hashesOf(both[1], tokens.slice(1, 17))), "a job without a graphics card");
  }
});

/** What a device signs for the first positions of a new job. */
async function hashesOf({ terms, member }, some) {
  const seat = await hire(terms, member, 0, 3);
  await read(terms, seat, 0, some);
  return seat.hashes;
}

/** Makes a device wait for its weights until it may go on. */
function hold({ place }) {
  const { load } = place;
  let goOn;
  const told = new Promise((resolve) => (goOn = resolve));
  place.load = async (slice, model, options) => {
    const { signal } = options;
    const over = new Promise((_, reject) => signal?.addEventListener("abort", () => reject(signal.reason)));
    await Promise.race([told, over]);
    return load(slice, model, options);
  };
  return goOn;
}

test("a graphics card goes on while the processor explains what it did", async () => {
  const [swarm] = await twins();
  const { terms, member, device } = swarm;
  const goOn = hold(device);
  const seat = await hire(terms, member);
  for (let from = 0; from < 40; from += 8) await read(terms, seat, from, tokens.slice(from, from + 8));
  const dropped = ask(terms, seat, 39);

  let isShown = false;
  const shown = member.ask("show", { job: seat.job, position: 39, layer: 1, place: 0 });
  void shown.then(() => (isShown = true));
  const explained = explains(swarm, dropped);
  // This takes the place of what the question is about.
  await read(terms, seat, 36, [5, 6, 7, 8]);
  assert.ok(!isShown, "the processor still waits for a layer");
  goOn();
  assert.ok(await explained);
  const entry = terms.engine.entryHash(terms.model, 0, await shown);
  const lists = (await device.explain(dropped)).slice(96);
  assert.ok(sameBytes(entry, lists.slice(lists.length / 2).slice(0, 32)), "the first entry of the second layer");

  seat.leave();
  await until(() => device.place.graphics.slices === 0);
  assert.equal(device.place.graphics.slices, 0);
  for (const one of [dropped, ask(terms, seat, 3)]) assert.ok(await explains(swarm, one), "after the job");
});

test("if the engine of a device ever breaks, another one takes over all of its work", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  // A length that nobody has. The engine stops in the middle of what it does.
  const breakIt = ({ device: { place } }) => assert.throws(() => place.engine.call((e) => e.input(2 ** 32 - 1)), /broke/);
  for (const [hasCard, how] of [[false], [true], [false, "number"], [false, "copy"]]) {
    const both = await twins({ isOwn: true });
    if (!hasCard) delete both[0].device.place.graphics;
    const [{ device, terms, member }] = both;
    const seats = await Promise.all(both.map(({ terms, member }) => hire(terms, member, 0, 3)));
    const old = await hire(terms, member, 0, 3);
    await read(terms, old, 0, tokens.slice(5, 15));
    old.leave();
    for (const [i, [from, count]] of TALK.entries()) {
      if (how && i === 2) both.forEach(({ device }) => device.lie(how));
      if (i % 2 === 1) breakIt(both[0]);
      const some = tokens.slice(from + 1, from + 1 + count);
      await Promise.all(both.map(({ terms }, i) => read(terms, seats[i], from, some)));
      if (i % 3 === 1) breakIt(both[0]);
      const layer = (i + 1) % 3;
      const [found, right] = await Promise.all(both.map(({ member }, i) => {
        return member.ask("show", { job: seats[i].job, position: from, layer, place: 4 });
      }));
      assert.ok(sameBytes(found, right), `layer ${layer} at ${from}`);
    }
    assert.deepEqual(seats[0].statement, seats[1].statement);
    assert.equal(!!device.jobs[0].card, hasCard, "a graphics card does not even notice");
    breakIt(both[0]);
    for (const seat of [old, seats[0]]) {
      for (const position of [0, 9]) assert.ok(await explains(both[0], ask(terms, seat, position)), `${how} ${position}`);
    }
    assert.ok(!member.port.ended);
  }
});

test("if the engine breaks while a device loads its part, only that job fails", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const home = await place();
  const { terms, member, device } = await begin(home);
  const { load } = home;
  device.place.load = async (slice, model, options) => {
    device.place.load = load;
    const [section] = slice.missing();
    const pieces = tiny.pieces(home.engine, section);
    const torn = function* () {
      yield [...pieces][0].subarray(0, 100);
      assert.throws(() => home.engine.call((e) => e.input(2 ** 32 - 1)), /broke/);
      yield new Uint8Array(100);
    };
    await slice.add(section, torn());
    await load(slice, model, options);
  };
  await assert.rejects(hire(terms, member), /broke/);
  await read(terms, await hire(terms, member), 0, tokens.slice(0, 4));
});

/** Notes what a device does to explain its work: the parts of the model that it loads, and the positions that it runs. */
function watchWork({ engine }) {
  const seen = { sections: [], positions: 0 };
  const open = engine.open.bind(engine);
  engine.open = (...given) => {
    const slice = open(...given);
    const { add, run } = slice;
    slice.add = (section, pieces) => (seen.sections.push(section), add.call(slice, section, pieces));
    slice.run = (from, input, asked) => ((seen.positions += input.length), run.call(slice, from, input, asked));
    return slice;
  };
  return seen;
}

test("one position through one layer explains any number", async () => {
  const [{ device, terms, member }, { member: twin }] = await twins();
  const seats = await Promise.all([member, twin].map((one) => hire(terms, one, 0, 5)));
  for (const [from, count] of TALK) {
    for (const seat of seats) await read(terms, seat, from, tokens.slice(from + 1, from + 1 + count), 0);
  }
  const seen = watchWork(device.place);
  /** What a device with a graphics card needs for an answer. It has to be the answer of the other one, too. */
  const costs = async (type, about, body) => {
    await device.rest();
    Object.assign(seen, { sections: [], positions: 0 });
    const answers = [member, twin].map((one, i) => one.ask(type, { job: seats[i].job, ...about }, body));
    const [found, right] = await Promise.all(answers);
    assert.ok(sameBytes(found, right), `${type} ${JSON.stringify(about)}`);
    assert.equal(seen.positions, 0, "nothing is done again");
    return seen.sections;
  };
  const { statement, hashes } = seats[0];
  assert.deepEqual(await costs("open", { position: 9 }), []);
  for (const layer of [0, 2, 4]) {
    const about = { position: 7 + layer, layer, place: 9 };
    assert.deepEqual(await costs("show", about), [TURNS, LAYERS + layer]);
    const claim = claimBytes(statement, hashes.slice(about.position));
    assert.deepEqual(await costs("confirm", { ...about, index: 3 }, claim), [TURNS, LAYERS + layer]);
  }

  // Another device lies, and this one builds the case.
  for (const [lie, sections] of [["number", [TURNS, LAYERS + 2]], ["say", [WORDS_OUT, LAST_NORM]]]) {
    const { terms: _, ...rival } = await begin({ isOwn: true });
    const liar = await hire(terms, rival.member, 0, 5);
    await read(terms, liar, 0, tokens.slice(1, 8), 0);
    rival.member.port.send(lie === "say" ? encode("say", { job: liar.job, from: 7 }, u32(11)) : encode("lie", { how: lie }));
    await read(terms, liar, 7, tokens.slice(8, 18), 0);
    const opening = await rival.member.ask("open", { job: liar.job, position: 7 });
    const judge = await openSlice(terms.engine, 0, 5);
    judge.run(0, Uint32Array.from(tokens.slice(1, 18)), 0);
    const { kind, layer, place } = judge.difference(7, opening);
    assert.equal(kind, lie === "say" ? "next" : "entry");
    const shown = kind === "entry" ? await rival.member.ask("show", { job: liar.job, position: 7, layer, place }) : undefined;
    const case_ = accusation(liar.statement, liar.hashes.slice(7), opening, shown);
    assert.deepEqual(new Set(await costs("accuse", { position: 7 }, case_)), new Set(sections), lie);
  }

  // After the job there is no graphics card that knows the rows between the layers.
  for (const seat of seats) seat.leave();
  await pause();
  for (const [layer, sections] of [[0, [WORDS_IN, TURNS, LAYERS]], [1, [WORDS_IN, TURNS, LAYERS, LAYERS + 1]]]) {
    await device.rest();
    Object.assign(seen, { sections: [], positions: 0 });
    const asked = ask(terms, seats[0], 9);
    assert.ok(await explains({ device, terms }, asked));
    assert.deepEqual(seen, { sections: [], positions: 0 }, "what is behind a work hash is there");
    const shown = await device.explain(asked, { layer, place: 9 });
    const hash = terms.engine.entryHash(terms.model, 9, shown);
    const opening = await device.explain(asked);
    assert.ok(sameBytes(hash, opening.slice(96 + 32 * (22 * layer + 9)).slice(0, 32)));
    assert.deepEqual(new Set(seen.sections), new Set(sections));
    assert.equal(seen.positions, 0);
  }
});

test("a wrong bit in what a device keeps never gets out", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const flip = (bytes, at) => (bytes[at % bytes.length] ^= 1 << (at % 8));
  const spoil = {
    "the keys and values": ({ log }) => flip(log[1].kept[2].memory, 12_345),
    "the values of the last position": ({ log }) => flip(log.at(-1).kept.at(-1).memory, 4_095),
    "in, out or base": ({ log }) => flip(log[0].kept[3].opening, 35),
    "a list": ({ log }) => flip(log[0].kept[5].opening, 1_111),
    "all of it": ({ log }) => log.forEach(({ kept }) => kept.forEach(({ opening }, i) => flip(opening, 97 * i))),
    "a row of the card": (_, card) => {
      const { state } = card;
      card.state = async (...given) => {
        const row = await state(...given);
        return row.with(5, row[5] ^ 1);
      };
    },
    "a card that is gone": (_, card) => (card.state = () => Promise.reject(new Error("gone"))),
  };
  for (const [what, damage] of Object.entries(spoil)) {
    for (const then of ["a question", "the card is lost", "the job is over"]) {
      const both = await twins();
      const seats = await Promise.all(both.map(({ terms, member }) => hire(terms, member, 0, 3)));
      const talk = async (from, count) => {
        const some = tokens.slice(from + 1, from + 1 + count);
        await Promise.all(both.map(({ terms }, i) => read(terms, seats[i], from, some)));
      };
      for (const [from, count] of [[0, 9], [9, 6], [15, 1], [16, 4]]) await talk(from, count);
      const [{ device, terms }] = both;
      const [{ trail, card }] = device.jobs;
      damage(trail, card);
      if (then === "the job is over") {
        seats[0].leave();
        await pause();
        for (const position of [3, 11, 19]) {
          assert.ok(await explains(both[0], ask(terms, seats[0], position)), `${what}, then ${then}`);
        }
        continue;
      }
      if (then === "the card is lost") {
        device.place.graphics.steps = 0;
        await talk(18, 5);
        assert.deepEqual(seats[0].statement, seats[1].statement, `${what}, then ${then}`);
      }
      for (const [position, layer, place] of [[17, 2, 1], [3, 1, 9], [11, 0, 22]]) {
        const asks = both.map(({ member }, i) => member.ask("show", { job: seats[i].job, position, layer, place }));
        const [found, right] = await Promise.all(asks);
        assert.ok(sameBytes(found, right), `${what}, then ${then}: position ${position}`);
      }
    }
  }
});

test("a full memory offers less, then refuses strangers, but never the owner", async () => {
  const home = await place();
  const { terms, member, device } = await begin({ ...home, memory: 0.4 });
  const wire = await loadEngine();
  const owner = { ...terms, engine: wire, payer: wire.becomeDevice(new Uint8Array(32).fill(250)) };
  owner.session = { ...terms.session, id: 5n };
  const { port1, port2 } = new MessageChannel();
  device.serve(new LocalPort(port1), true);
  const own = await Member.meet(new LocalPort(port2));
  const [talk, answer] = [await hire(owner, own), await hire({ ...owner, isAnswer: true }, own)];
  const seat = await hire(terms, member);
  const some = tokens.slice(0, 40);
  const offers = [device.offer];
  await read(owner, talk, 0, some);
  await read(owner, answer, 0, some);
  offers.push(device.offer);
  assert.ok(offers[1] < offers[0], "it offers less");

  let words = 0;
  const fill = async () => {
    for (; words < 4_000; words += some.length) {
      await read(terms, seat, 0, some);
      device.look();
    }
  };
  await assert.rejects(fill(), /too much to remember/);
  assert.equal(device.offer, 0);
  assert.ok(!member.port.ended);
  const trailOf = ({ statement }) => device.jobs.find(({ trail }) => trail.session.id === statement.session.id && trail.isPrivate);
  assert.ok(trailOf(talk).trail.log.every(({ kept }) => !kept), "what only the owner knows of goes first");
  const [open] = device.jobs.filter(({ isAnswer }) => isAnswer);
  assert.ok(open.trail.log.every(({ kept }) => kept), "anybody can ask about an answer for a contract");
  await read(owner, talk, 40, tokens.slice(40, 44));
  await read(owner, answer, 40, tokens.slice(40, 44));
  for (const [who, one] of [[owner, talk], [owner, answer], [terms, seat]]) {
    assert.ok(await explains({ device, terms: who }, ask(who, one, 30)));
  }
});

test("a device that needs long to go on shows that it is still there", async () => {
  const [{ device, terms, member: _, call }] = await twins({ patience: 2_500 });
  const { place } = device;
  const load = place.load;
  place.load = async (...given) => {
    await new Promise((resolve) => setTimeout(resolve, 4_000));
    return load(...given);
  };
  const member = await call();
  const seat = await hire(terms, member);
  await read(terms, seat, 0, tokens.slice(0, 8));
  place.graphics.steps = 0;
  await read(terms, seat, 8, tokens.slice(8, 10));
  assert.ok(!member.port.ended);
});

test("a device lets go of work that it did again, after a while or when the job is taken away", async (t) => {
  const clock = performance.now.bind(performance);
  let skipped = 0;
  t.mock.method(performance, "now", () => clock() + skipped);
  const [{ device, terms, member }] = await twins();
  const { engine, graphics } = device.place;
  let slices = 0;
  const open = engine.open.bind(engine);
  engine.open = (...given) => {
    const slice = open(...given);
    const close = slice.close.bind(slice);
    slices++;
    slice.close = () => (slices--, close());
    return slice;
  };
  const seat = await hire(terms, member);
  await read(terms, seat, 0, tokens.slice(0, 8));
  const about = { job: seat.job, position: 3, layer: 1, place: 0 };
  await member.ask("show", about);
  assert.equal(slices, 2, "the empty one of the job, and one that did its work again");
  skipped += 50_000;
  await member.ask("show", about);
  skipped += 50_000;
  device.look();
  await pause();
  assert.equal(slices, 2, "somebody has asked again");
  skipped += 61_000;
  device.look();
  await until(() => slices === 1);
  assert.equal(slices, 1);

  // The job ends in the middle of the move to the processor. Then the rest of the model is not needed any more.
  hold(device);
  graphics.steps = 0;
  const lost = assert.rejects(read(terms, seat, 8, tokens.slice(8, 10)), /This job has ended/);
  await pause();
  seat.leave();
  await lost;
  skipped += 61_000;
  await until(() => (device.look(), slices + graphics.slices === 0));
  assert.deepEqual([slices, graphics.slices], [0, 0]);
  assert.ok(!member.port.ended);
});
