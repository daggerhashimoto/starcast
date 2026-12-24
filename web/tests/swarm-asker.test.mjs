// The whole swarm in one process: devices come and go, models change, everybody gets paid.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { Asker } from "../src/swarm/asker.ts";
import { sameBytes } from "../src/swarm/engine.ts";
import { Judge } from "../src/swarm/judge.ts";
import { MODELS, modelBytes } from "../src/swarm/models/catalog.ts";
import { partsOf } from "../src/swarm/parts.ts";
import { slice } from "../src/swarm/plan.ts";
import { decode, encode, readList } from "../src/swarm/protocol.ts";
import { keepWork, loadEngine, meet, meetForger, place, reference, time, tiny } from "./swarm.mjs";

const { tokens, prompt } = reference;
const story = tokens.slice(prompt);
const question = { prompt: tokens.slice(0, prompt), stops: new Set(), most: story.length };

const askers = [];
after(() => askers.forEach((asker) => asker.close()));

async function open(brains, { id = 5n, deposit = 1e7, ...events } = {}) {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
  const session = { network: new Uint8Array(32).fill(7), contract: new Uint8Array(32).fill(8), id };
  const seen = { out: [], paid: [], unsolved: [], checked: 0 };
  const asker = new Asker({ engine, payer, session, deposit, time }, brains, {
    out: (member, why, caught) => seen.out.push({ member, why, caught }),
    paid: (payment) => seen.paid.push(payment),
    checked: () => seen.checked++,
    // It goes to a worker.
    unsolved: (matter) => seen.unsolved.push(structuredClone(matter)),
    ...events,
  });
  askers.push(asker);
  return { asker, engine, payer, session, seen };
}

const small = { name: "small", model: tiny.model };
const big = { name: "big", model: tiny.model };
/** Somebody who does the work of a matter again. */
async function judgeOf(matter) {
  const { engine, load } = await place();
  return Judge.open(engine, matter, load);
}
/** For `onchange`: does something when there are so many words. */
const at = (count, act) => (words) => {
  if (words.length === count) act();
};
const until = async (what, isTrue) => {
  for (let i = 0; !isTrue(); i++) {
    if (i > 500) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("devices join, share a model, answer and get paid with one signature", async () => {
  const { asker, engine, payer, seen } = await open([small]);
  const paid = new Map();
  const devices = await Promise.all(
    [0, 1, 2].map((i) => meet({ onpaid: (_session, list, signature) => paid.set(i, { list, signature }) })),
  );
  devices.forEach(({ member }) => asker.add(member));
  await until("three slices", () => asker.team?.line.stages.length === 3);
  const { words, shares, payment } = await asker.answer(() => question);
  assert.deepEqual(words, story);
  assert.equal(new Set(shares.map(({ seat }) => seat.member)).size, 3);
  assert.equal(shares.length, 6);
  assert.ok(shares.every(({ positions, wasWrong }) => positions === tokens.length - 1 && !wasWrong));
  // The model is so small that everybody gets the least there is: one unit for every word.
  const positions = tokens.length - 1;
  assert.equal(payment.total, BigInt(6 * positions));
  assert.ok(engine.isSigned(payer, payment.list, payment.signature));
  assert.equal(asker.spent, 6 * positions);
  assert.ok(seen.paid.length < positions / 10, `${seen.paid.length} payments`);
  await until("the last payment arrives", () => [...paid.values()].every(({ list }) => sameBytes(list, payment.list)));
  assert.equal(paid.size, 3);
  for (const { signature } of paid.values()) assert.ok(sameBytes(signature, payment.signature));
  assert.deepEqual(seen.out, []);
});

test("others are picked for a bigger model only if they would get something to do, and those here count", async () => {
  const known = MODELS.find(({ name }) => name === "SmolLM2 360M");
  const middle = { name: "middle", model: modelBytes(known) };
  const [phone, tiny, slow] = [{ room: 350e6, speed: 4e9 }, { room: 12e6, speed: 4e9 }, { room: 350e6, speed: 5e8 }];
  const { asker } = await open([middle]);
  // Two of them hold every part, and 824 MB fit into three phones.
  assert.deepEqual(asker.pick([phone, phone, phone, phone, phone]), { needed: [0, 1, 2], useful: [3, 4] });
  assert.deepEqual(asker.pick([tiny, phone, tiny, phone, phone, phone]), { needed: [1, 3, 4], useful: [5] });
  const nobody = { needed: [], useful: [] };
  assert.deepEqual(asker.pick([phone, phone]), nobody);
  assert.deepEqual(asker.pick([slow, slow, slow, slow]), nobody, "too slow to be of use");
  assert.deepEqual(asker.pick([]), nobody);

  const { member } = await meet();
  Object.assign(member.about, { memory: 350, speed: 4_000 });
  asker.learn(small);
  asker.add(member);
  await until("the small model", () => asker.team?.brain === small);
  assert.deepEqual(asker.pick([phone, phone, phone]), { needed: [0, 1], useful: [2] }, "one is here already");
  // It has room for everything, and no other phone has enough to check that.
  member.about.memory = 500;
  assert.deepEqual(asker.pick([phone, phone]), nobody);
  // If they cannot make a bigger model possible, they can still help with the one that runs.
  member.about.memory = 1;
  assert.deepEqual(asker.pick([phone, { room: 100, speed: 4e9 }]), { needed: [], useful: [0] });
});

test("if whoever checked a stranger leaves, and nobody has room for it, the model is cut anew", async () => {
  const lines = new Set();
  const look = () => [asker.team, asker.next].forEach((team) => team && lines.add(team.line));
  const { asker, engine } = await open([small], { changed: () => look() });
  const all = slice(partsOf(engine, tiny.model), 0, tiny.layers).bytes / 1e6;
  const bring = async (share, isOwn = false) => {
    const { member } = await meet({ isOwn });
    Object.assign(member.about, { memory: share * all, speed: 10_000 });
    asker.add(member, isOwn);
    return member;
  };
  const [large, little] = [await bring(0.8, true), await bring(0.3, true)];
  const [stranger, checker] = [await bring(0.5), await bring(0.5)];
  const seats = () => asker.team?.line.stages.map((stage) => stage.seats.map(({ member }) => member));
  const isSpread = (...wanted) => {
    const now = seats()?.map((members) => new Set(members));
    return now?.length === wanted.length && wanted.every((members, i) => new Set(members).symmetricDifference(now[i]).size === 0);
  };
  const wanted = [[stranger, large], [checker, stranger], [little, checker], [large]];
  await until("the strangers check each other", () => isSpread(...wanted));
  assert.deepEqual(asker.hands(small).map(({ isOwn }) => isOwn), [true, true, false, false]);

  // Then the stranger runs a slice without a check, and nobody has room for it.
  const before = lines.size;
  checker.port.close();
  await until("the small device checks the stranger", () => isSpread([stranger, little], [large]));
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(lines.size, before + 1, "one new line is enough");
  assert.deepEqual((await asker.answer(() => question)).words, story);
});

test("a second model takes over between two answers", async () => {
  const { asker, seen } = await open([small]);
  (await Promise.all([meet(), meet(), meet()])).forEach(({ member }) => asker.add(member));
  const used = [];
  const ask = (brain) => {
    used.push(brain.name);
    return question;
  };
  await asker.answer(ask);
  asker.learn(big);
  await until("the big model", () => asker.team.brain.name === "big");
  assert.deepEqual((await asker.answer(ask)).words, story);
  assert.deepEqual(used, ["small", "big"]);
  assert.deepEqual(seen.out, []);
});

test("tales come first, then the smallest model that answers, and then the biggest", async () => {
  const teller = { name: "teller", model: tiny.model, job: "stories" };
  const helper = { name: "helper", model: tiny.model, job: "guesses" };
  const huge = { name: "huge", model: modelBytes(MODELS.find(({ name }) => name === "SmolLM2 360M")) };
  const teams = [];
  const { asker } = await open([teller, helper, small, big, huge], {
    changed: () => {
      const name = asker.team?.brain.name;
      if (name && name !== teams.at(-1)) teams.push(name);
    },
  });
  assert.deepEqual(asker.models.map(({ brain }) => brain.name), ["teller", "small", "big", "huge"]);
  (await Promise.all([meet(), meet()])).forEach(({ member }) => asker.add(member));
  // The question waits until somebody can answer it.
  const { brain, words } = await asker.answer(() => question);
  assert.equal(brain, small);
  assert.deepEqual(words, story);
  await until("the big model", () => asker.team.brain === big);
  assert.deepEqual(teams, ["teller", "small", "big"]);

  asker.prefer(small);
  await until("the model that is wanted", () => asker.team.brain === small);
  // Nobody can run this one, so the other goes on.
  asker.prefer(huge);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.deepEqual([asker.team.brain, asker.next], [small, null]);
  assert.deepEqual((await asker.answer(() => question)).words, story);
});

test("a liar loses its place, somebody else takes it, and the answer stays right", async () => {
  const { asker, seen } = await open([small]);
  const devices = await Promise.all([meet(), meet(), meet(), meet()]);
  devices.forEach(({ member }) => asker.add(member));
  await asker.ready();
  await until("four slices", () => asker.team.line.stages.length === 4 && !asker.next);
  const onchange = (words) => {
    if (words.length === 10) devices[1].device.lie("number");
  };
  const { words, shares } = await asker.answer(() => ({ ...question, onchange }));
  assert.deepEqual(words, story);
  assert.deepEqual(seen.out.map(({ member, why }) => [member, why]), [[devices[1].member, "wrong"]]);
  assert.ok(seen.out.every(({ caught }) => caught.verdict.guilty));
  assert.ok(shares.some(({ seat, wasWrong }) => wasWrong && seat.member === devices[1].member));
  assert.ok(asker.team.line.stages.every(({ seats, coming }) => seats.length + coming.length >= 2));
  await until("three slices", () => asker.team.line.stages.length === 3 && !asker.next);
  // Whoever lied is not on the list any more.
  const { payment } = await asker.answer(() => question);
  const listed = (key) => Buffer.from(payment.list).includes(Buffer.from(key));
  assert.ok(!payment || !listed(devices[1].member.key));
});

for (const how of ["silent", "gone", "stubborn"]) {
  test(`a liar that does not show its work is found out by doing the work again (${how})`, async () => {
    const { asker, engine, seen } = await open([small]);
    const devices = await Promise.all([meet(), meet(), meet()]);
    devices.forEach(({ member }) => asker.add(member));
    const liar = devices[1];
    let work;
    const onchange = (words) => {
      if (words.length !== 5) return;
      liar.device.lie(how === "silent" ? "silent" : "number");
      work = keepWork(liar.device);
      // It answers what it is asked, but not the questions that would give it away.
      const send = liar.port.send.bind(liar.port);
      if (how === "stubborn") liar.port.send = (bytes) => decode(bytes).type !== "shown" && send(bytes);
      if (how === "gone") liar.port.send = (bytes) => (decode(bytes).type === "shown" ? liar.port.close() : send(bytes));
    };
    const { words } = await asker.answer(() => ({ ...question, onchange }));
    assert.deepEqual(words, story);
    await until("a matter", () => seen.unsolved.length > 0);
    assert.ok(seen.out.length > 0 && seen.out.every(({ member }) => member === liar.member));
    assert.equal(seen.out.at(-1).why, "wrong");
    // It gets no money and no other place, also if it left before anybody noticed.
    const again = await liar.call();
    asker.add(again);
    await until("it is refused", () => again.port.ended);
    const { totals } = readList(asker.pay().list);
    assert.ok(totals.every(({ device }) => !sameBytes(device, liar.member.key)));

    // It lied in every slice that it had, and there may be a matter for each.
    for (const matter of seen.unsolved) {
      const { liars } = await judgeOf(matter);
      assert.deepEqual(liars.map(({ id, position }) => [id, position]), [[liar.member.id, matter.position]]);
    }
    const [matter] = seen.unsolved;
    const judge = await judgeOf(matter);
    assert.ok(devices.every(({ member }) => member === liar.member || !asker.forgive(member.id)), "nobody else was sent away");

    // Once the contract has made it show its work, that gives it away.
    const { position, lo } = matter;
    const lists = work(lo).opening(position);
    const { layer, place } = judge.missing(liar.member.id, lists);
    const { verdict, evidence } = judge.prove(liar.member.id, lists, work(lo).shown(position, layer, place));
    assert.ok(verdict.guilty && sameBytes(verdict.device, liar.member.key));
    const { network, contract } = matter.suspects[0].statement.session;
    assert.deepEqual(engine.look(network, contract, evidence), verdict);
  });
}

test("a liar that signed what nobody can open is accused of the first position at which it did", async () => {
  const { asker, seen } = await open([small]);
  // Its sums are right, so nobody can tell that its signatures are worth nothing.
  const liar = await meetForger((work) => work.fill(9, 64, 96));
  const devices = [await meet(), liar, await meet()];
  devices.forEach(({ member }) => asker.add(member));
  const onchange = at(5, () => liar.device.lie("number"));
  assert.deepEqual((await asker.answer(() => ({ ...question, onchange }))).words, story);
  await until("a matter", () => seen.unsolved.length > 0);
  assert.ok(seen.out.every(({ member }) => member === liar.member));
  for (const matter of seen.unsolved) {
    assert.ok(matter.position >= prompt + 3);
    const { liars } = await judgeOf(matter);
    assert.deepEqual(liars.map(({ id, position }) => [id, position]), [[liar.member.id, 0]]);
  }
});

test("a device that was sent away although it was right gets its money and comes back", async () => {
  const { asker, seen } = await open([small]);
  const [a, b, c] = await Promise.all([meet(), meet(), meet()]);
  [a, b, c].forEach(({ member }) => asker.add(member));
  // Everybody shows its work, but nobody wants to build the case against the liar. So nobody can be trusted.
  const mute = ({ port }) => {
    const send = port.send.bind(port);
    port.send = (bytes) => {
      const { type, id } = decode(bytes);
      send(type === "evidence" ? encode("refused", { id, why: "No." }) : bytes);
    };
  };
  const onchange = (words) => {
    if (words.length !== 5) return;
    b.device.lie("number");
    [a, b, c].forEach(mute);
  };
  const work = asker.answer(() => ({ ...question, onchange }));
  await until("an honest one is out", () => seen.out.some(({ member }) => member !== b.member));
  const [d, e] = [await meet(), await meet()];
  [d, e].forEach(({ member }) => asker.add(member));
  assert.deepEqual((await work).words, story);
  for (const matter of seen.unsolved) assert.deepEqual((await judgeOf(matter)).liars.map(({ id }) => id), [b.member.id]);
  const honest = seen.out.map(({ member }) => member).find((member) => member !== b.member);
  const { earned, owed } = asker.tally(honest);
  assert.ok(earned < owed);
  assert.equal(asker.forgive(honest.id), true);
  assert.equal(asker.tally(honest).earned, owed);
  const { totals } = readList(asker.pay().list);
  assert.ok(totals.some(({ device }) => sameBytes(device, honest.key)));
});

test("everybody leaves in the middle of an answer, and it goes on when new devices come", async () => {
  const { asker, seen } = await open([small]);
  const devices = await Promise.all([meet(), meet()]);
  devices.forEach(({ member }) => asker.add(member));
  const lengths = [];
  const onchange = async (words, same) => {
    lengths.push([words.length, same]);
    if (words.length !== 8) return;
    devices.forEach(({ port }) => port.close());
    setTimeout(async () => asker.add((await meet()).member), 50);
  };
  const { words } = await asker.answer(() => ({ ...question, onchange }));
  assert.deepEqual(words, story);
  assert.equal(seen.out.length, 2);
  // Nothing that was written had to be written again.
  assert.ok(lengths.every(([length, same]) => same === length - 1), JSON.stringify(lengths));
});

test("a device that cannot load its slice is passed over", async () => {
  const { asker } = await open([small]);
  const broken = await meet({ load: async () => { throw new Error("No connection."); } });
  const good = await meet();
  asker.add(broken.member);
  asker.add(good.member);
  const { words, shares } = await asker.answer(() => question);
  assert.deepEqual(words, story);
  assert.ok(shares.every(({ seat }) => seat.member === good.member));
});

test("a device that could not load its slice gets another chance a while later", async (t) => {
  // Half a minute passes in a moment.
  const [later, clock] = [globalThis.setTimeout, performance.now.bind(performance)];
  let skipped = 0;
  t.mock.method(performance, "now", () => clock() + skipped);
  t.mock.method(globalThis, "setTimeout", (work, ms, ...rest) => {
    if (!(ms >= 30_000)) return later(work, ms, ...rest);
    return later(() => ((skipped += ms), work()), 50);
  });
  const { asker } = await open([small]);
  const home = await place();
  let isOnline = false;
  const load = async (...given) => {
    if (!isOnline) throw new Error("No connection.");
    return home.load(...given);
  };
  asker.add((await meet({ ...home, load })).member);
  await until("it has failed", () => asker.members.length === 1 && asker.next?.line.stages[0].coming.length === 0);
  assert.ok(!asker.isSettled);
  isOnline = true;
  assert.deepEqual((await asker.answer(() => question)).words, story);
});

test("a device works no longer than its patience without being paid", async () => {
  const { asker } = await open([small]);
  const { member } = await meet();
  asker.add(member);
  // Payments get lost.
  const send = member.port.send.bind(member.port);
  let lost = 0;
  member.port.send = (bytes) => (Buffer.from(bytes).includes('"paid"') ? lost++ : send(bytes));
  const costly = { prompt: Array.from({ length: 300 }, (_, i) => 3 + i), stops: new Set(), most: 20 };
  let answers = 0;
  const work = (async () => {
    for (;;) {
      await asker.answer(() => costly);
      answers++;
      asker.learn({ name: `copy ${answers}`, model: tiny.model });
      await until("the next copy", () => asker.team.brain.name === `copy ${answers}`);
    }
  })();
  work.catch(() => undefined);
  await until("the device leaves", () => asker.members.length === 0);
  assert.ok(answers > 1);
  assert.ok(lost > 0);
});

test("a device that comes into a long talk is paid while it catches up", async () => {
  const { asker, seen } = await open([small]);
  asker.add((await meet({ isOwn: true })).member, true);
  await asker.ready();
  const long = Array.from({ length: 400 }, (_, i) => 3 + ((i * i) % 500));
  let [paid, most] = [0, 0];
  const late = await meet({
    onpaid: (_, list) => (paid = Number(readList(list).totals.find(({ device }) => sameBytes(device, late.member.key)).total)),
    onchange: () => (most = Math.max(most, late.device.earned / 1000 - paid)),
  });
  let isIn = false;
  const onchange = () => void (isIn ||= (asker.add(late.member), true));
  await asker.answer(() => ({ prompt: long, stops: new Set(), most: 60, onchange }));
  // Then each device gets a slice of its own and checks the other one, so both read everything again.
  const isSplit = ({ stages }) => stages.length === 2 && stages.every(({ seats }) => seats.length === 2);
  await until("two slices with both devices", () => isSplit(asker.team.line));
  await asker.answer(() => ({ prompt: [...long, ...story], stops: new Set(), most: 8 }));
  assert.ok(asker.tally(late.member).positions >= 2 * (400 + story.length));
  assert.ok(most < 512, `${most} units not paid`);
  assert.deepEqual(seen.out, []);
});

test("before there is money only the own devices work, and strangers join once there is", async () => {
  const { asker, session, seen } = await open([small], { id: 0n, deposit: 0 });
  const isFunded = async ({ id }) => id === 77n;
  const own = await meet({ isFunded, isOwn: true });
  const stranger = await meet({ isFunded });
  asker.add(own.member, true);
  asker.add(stranger.member);
  const first = await asker.answer(() => question);
  assert.deepEqual(first.words, story);
  assert.equal(first.payment, null);
  assert.ok(first.shares.every(({ seat }) => seat.member === own.member));

  const funded = { ...session, id: 77n };
  asker.fund({ session: funded, deposit: 1e7, time });
  assert.equal(asker.tally(own.member).owed, 0);
  assert.equal(asker.spent, 0);
  await until("both devices", () => asker.team.line.stages.length === 2);
  const { words, shares } = await asker.answer(() => question);
  assert.deepEqual(words, story);
  assert.ok(shares.every(({ seat }) => seat.statement.session === funded));
  assert.equal(new Set(shares.map(({ seat }) => seat.member)).size, 2);
  assert.ok(asker.members.every((member) => asker.tally(member).owed > 0));
  assert.deepEqual(seen.out, []);
});

test("whoever comes back after the page was closed goes on from its last list, also from an older one", async () => {
  const { asker, engine, session, seen } = await open([small], { id: 0n, deposit: 0 });
  const [one, two] = await Promise.all([meet(), meet()]);
  const funded = { ...session, id: 6n };
  const list = (number, ...totals) => engine.payment(funded, number, totals);
  const older = list(3n, { device: one.member.key, total: 500n }, { device: two.member.key, total: 40n });
  const newest = list(4n, { device: two.member.key, total: 70n });
  asker.fund({ session: funded, deposit: 1e7, time }, [older, newest]);
  for (const { member } of [one, two]) asker.add(member);
  await until("two slices", () => asker.team?.line.stages.length === 2);
  await asker.answer(() => question);
  const { number, totals } = readList(seen.paid.at(-1).list);
  assert.ok(number > 4n);
  const got = ({ member }) => Number(totals.find(({ device }) => sameBytes(device, member.key)).total);
  const positions = 2 * (tokens.length - 1);
  assert.deepEqual([got(one), got(two)], [500 + positions, 70 + positions]);
});

test("nobody gets more signatures than the deposit covers", async () => {
  const { asker, seen } = await open([small], { deposit: 1 });
  asker.add((await meet()).member);
  for (let n = 1; asker.left > 0; n++) {
    assert.ok(seen.paid.every(({ total }) => total <= 1n));
    await asker.answer(() => question);
    asker.learn({ name: `copy ${n}`, model: tiny.model });
    await until("the next copy", () => asker.team.brain.name === `copy ${n}`);
  }
  assert.equal(asker.pay(), null);
});

test("a device that calls again keeps what it earned, and one that lied stays out", async () => {
  const { asker, seen } = await open([small]);
  const [one, two] = await Promise.all([meet(), meet()]);
  asker.add(one.member);
  asker.add(two.member);
  await until("two slices", () => asker.team?.line.stages.length === 2);
  await asker.answer(() => question);
  const { owed } = asker.tally(one.member);
  const again = await one.call();
  asker.add(again);
  assert.equal(asker.tally(again).owed, owed);
  assert.deepEqual(seen.out.map(({ member, why }) => [member, why]), [[one.member, "gone"]]);
  await until("two slices again", () => asker.team.line.stages.every(({ seats }) => seats.length === 2));
  // The slices are new, so it forgot to lie. It lies again as soon as it works.
  const onchange = at(5, () => two.device.lie("layer"));
  assert.deepEqual((await asker.answer(() => ({ ...question, onchange }))).words, story);
  assert.deepEqual(seen.out.at(-1).member, two.member);
  const back = await two.call();
  asker.add(back);
  assert.ok(back.port.ended);
  assert.ok(!asker.members.includes(back));
});

test("an answer can be stopped, even when nobody is there to go on", async () => {
  const { asker } = await open([small]);
  const over = new AbortController();
  setTimeout(() => over.abort(), 20);
  await assert.rejects(asker.answer(() => question, over.signal), { name: "AbortError" });

  const { member } = await meet();
  asker.add(member);
  const stop = new AbortController();
  const onchange = at(6, () => stop.abort());
  const { words, shares } = await asker.answer(() => ({ ...question, onchange }), stop.signal);
  assert.deepEqual(words, story.slice(0, words.length));
  assert.ok(words.length >= 6 && words.length < story.length);
  assert.equal(shares.length, 1);
});

test("a model that turns out to be much too slow is left alone until somebody new comes", async () => {
  const { asker } = await open([small, big]);
  const home = await place();
  const make = home.engine.open.bind(home.engine);
  let nap = 0;
  home.engine.open = (...given) => {
    const slice = make(...given);
    const run = slice.run.bind(slice);
    slice.run = (...work) => {
      if (nap > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, nap);
      return run(...work);
    };
    return slice;
  };
  const { member } = await meet(home);
  asker.add(member, true);
  await until("the big model", () => asker.team?.brain === big);
  assert.equal((await asker.answer(() => ({ ...question, most: 10 }))).words.length, 10);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(asker.team.brain, big);

  nap = 700;
  // Another question, because nobody does the same work twice.
  const other = { ...question, prompt: tokens.slice(0, 6), most: 10 };
  assert.equal((await asker.answer(() => other)).words.length, 10);
  nap = 0;
  await until("the small model", () => asker.team.brain === small);
  assert.deepEqual((await asker.answer(() => question)).words, story);
  await new Promise((resolve) => setTimeout(resolve, 600));
  assert.equal(asker.team.brain, small);

  asker.add((await meet()).member);
  await until("the big model again", () => asker.team.brain === big);
});

test("own devices answer a contract, and nobody vouches for it who was wrong or has gone", async () => {
  let act = null;
  const once = (then) => (act = () => ((act = null), then()));
  const { asker, seen } = await open([small], { light: (from) => from > prompt + 20 && act?.() });
  const crew = await Promise.all([0, 1, 2, 3].map(() => meet({ isOwn: true })));
  const { member: stranger } = await meet();
  crew.forEach(({ member }) => asker.add(member, true));
  asker.add(stranger);
  await until("everybody has a place", () => asker.team?.line.stages.length > 2);
  // No token has this number, so the answer has its full length.
  const solve = (id) => asker.solve(small, { id, prompt: question.prompt, words: story.length, stop: 2 ** 32 - 1 });
  const vouches = ({ signers }, { key }) => signers.some((one) => sameBytes(one, key));

  const first = await solve(77n);
  assert.deepEqual(first.words, story);
  assert.ok(!vouches(first, stranger), "a stranger could bring it down");
  assert.equal(first.signers.length, asker.signers(small).length);
  assert.equal(asker.spent, 0, "the contract pays, and not the session");

  const [{ member: liar }, { member: leaver }] = crew;
  once(() => liar.port.send(encode("lie", { how: "number" })));
  const second = await solve(78n);
  assert.deepEqual(second.words, story);
  assert.deepEqual(seen.out.map(({ member }) => member), [liar]);
  assert.ok(!vouches(second, liar) && !vouches(second, stranger));

  once(() => leaver.port.close());
  const third = await solve(79n);
  assert.deepEqual(third.words, story);
  assert.ok(!vouches(third, leaver) && !vouches(third, liar));

  for (const { member } of crew.slice(2)) member.port.close();
  await assert.rejects(solve(80n), /cannot run this AI by themselves/);
});
