import assert from "node:assert/strict";
import { test } from "node:test";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { mend, missing, plan, slice } from "../src/swarm/plan.ts";

const MB = 1e6;
// About the sizes of SmolLM2-135M, SmolLM2-360M and MiniCPM5-1B.
const small = { layers: Array(30).fill(3.55 * MB), first: 28 * MB, last: 28 * MB };
const middle = { layers: Array(32).fill(9.9 * MB), first: 47 * MB, last: 47 * MB };
const large = { layers: Array(24).fill(28.3 * MB), first: 200 * MB, last: 200 * MB };
const hand = (id, room, speed, more = {}) => ({ id, room: room * MB, speed: speed * MB, ...more });
const laptops = (count) => Array.from({ length: count }, (_, i) => hand(`laptop ${i}`, 640, 10_000));
/** What the page of a laptop runs by itself, with little memory, with more, and with a graphics card. */
const few = [0, 1, 2].map((i) => hand(`own ${i}`, 150, 10_000, { isOwn: true }));
const own = few.map((one) => ({ ...one, room: 300 * MB }));
const card = hand("card", 700, 20_000, { isOwn: true });
const ownPhone = [hand("own", 300, 3_000, { isOwn: true })];
/** What a phone can do for others. */
const phone = { room: 350 * MB, speed: 4_000 * MB, way: 0.015 };

/** Checks what every plan must keep to. */
function check(parts, hands, { cuts, seats }) {
  assert.equal(cuts[0], 0);
  assert.equal(cuts.at(-1), parts.layers.length);
  assert.ok(cuts.slice(1).every((hi, i) => hi > cuts[i]));
  assert.equal(seats.length, cuts.length - 1);
  for (const { id, room } of hands) {
    const own = seats.flatMap((ids, i) => (ids.includes(id) ? slice(parts, cuts[i], cuts[i + 1]).bytes : []));
    assert.ok(own.reduce((a, b) => a + b, 0) <= room, `${id} holds too much`);
  }
  const isOwn = (id) => hands.find((hand) => hand.id === id).isOwn === true;
  const helps = seats.some(([lead]) => !isOwn(lead));
  // A stranger may do everything without a check if nobody else can, and the person asking has no device.
  const isLast = seats.length === 1 && !hands.some(({ id }) => isOwn(id));
  for (const ids of seats) {
    assert.equal(new Set(ids).size, ids.length);
    const isTrusted = isOwn(ids[0]) && (helps || seats.length === 1);
    assert.ok(ids.length > 1 || isTrusted || isLast, "nobody checks a slice");
  }
}

/** Bytes that a device works through for every word. */
function work(parts, { cuts, seats }, id) {
  const works = seats.map((ids, i) => (ids.includes(id) ? slice(parts, cuts[i], cuts[i + 1]).work : 0));
  return works.reduce((a, b) => a + b, 0);
}

/** Always the same numbers, so that a test that fails can be run again. */
function dice() {
  let state = 1;
  return (n) => (state = (Math.imul(state, 1103515245) + 12345) >>> 0) % n;
}

test("equal devices get about the same work, and each checks another one", () => {
  for (const parts of [small, middle]) {
    const hands = laptops(5);
    const found = plan(parts, hands);
    check(parts, hands, found);
    assert.equal(found.seats.length, 5);
    const works = hands.map(({ id }) => work(parts, found, id));
    assert.ok(Math.max(...works) < 1.35 * Math.min(...works), String(works));
    assert.ok(found.seats.every((ids) => ids.length === 2));
  }
});

test("a slow phone gets less to do than a laptop", () => {
  const hands = [hand("phone", 400, 1_500), ...laptops(2)];
  const found = plan(small, hands);
  check(small, hands, found);
  assert.ok(work(small, found, "phone") < work(small, found, "laptop 0") / 3);
});

test("one device alone runs everything", () => {
  const found = plan(small, laptops(1));
  assert.deepEqual([found.cuts, found.seats], [[0, 30], [["laptop 0"]]]);
});

test("a big model needs more devices", () => {
  const phones = Array.from({ length: 12 }, (_, i) => hand(`phone ${i}`, 330, 2_000));
  assert.equal(plan(large, phones.slice(0, 3)), null);
  const more = missing(large, phones.slice(0, 3), phones[0]);
  assert.ok(more > 2 && more < 10, String(more));
  const enough = phones.slice(0, 3 + more);
  check(large, enough, plan(large, enough));
  assert.equal(missing(large, [], hand("watch", 10, 1)), null);
});

test("a graphics card checks the others instead of doing everything alone", () => {
  for (const speed of [2_000, 5_000, 10_000]) {
    const crew = own.map((one) => ({ ...one, speed: speed * MB }));
    const hands = [...crew, card];
    const found = plan(middle, hands);
    check(middle, hands, found);
    assert.deepEqual(found.seats.map(([lead]) => lead).sort(), hands.map(({ id }) => id).sort());
    assert.ok(found.seconds < 0.7 * plan(middle, crew).seconds);
    const works = crew.map(({ id }) => work(middle, found, id));
    assert.ok(work(middle, found, "card") > Math.max(...works));
    assert.ok(Math.max(...works) < 1.35 * Math.min(...works), String(works));
  }
});

test("nobody does everything alone as long as the others can check it fast enough", () => {
  const strong = { ...card, room: 1_300 * MB };
  const crew = (speed) => own.map((one) => ({ ...one, room: 400 * MB, speed: speed * MB }));
  for (const speed of [1_500, 3_000, 10_000]) {
    const hands = [...crew(speed), strong];
    const found = plan(large, hands);
    check(large, hands, found);
    assert.ok(found.seats.every((ids) => ids.length > 1), JSON.stringify(found));
    assert.ok(found.seconds <= 0.4);
  }
  // Then every word would take a second.
  assert.deepEqual(plan(large, [...crew(400), strong]).seats, [["card"]]);
});

test("a laptop runs a good model alone, and a phone brings a much better one", () => {
  for (const crew of [own, [...own, card]]) {
    check(middle, crew, plan(middle, crew));
    assert.equal(plan(large, crew), null);
  }
  const hands = [...own, card, { ...phone, id: "phone" }];
  assert.equal(missing(large, [...own, card], phone), 1);
  const found = plan(large, hands);
  check(large, hands, found);
  assert.ok(found.seconds < 0.15, String(found.seconds));
});

test("somebody's own devices share a model that hardly fits, although one of them is slower", () => {
  // Some of them run on the slow cores of a processor. That is no reason to go without the better model.
  const roll = dice();
  for (let i = 0; i < 500; i++) {
    const hands = own.map((one) => ({ ...one, speed: (4_500 + roll(6_500)) * MB }));
    const found = plan(middle, hands);
    assert.ok(found, String(hands.map(({ speed }) => speed / MB)));
    check(middle, hands, found);
  }
});

test("somebody's own device checks a stranger if it has room, and not another stranger", () => {
  const strangers = [0, 1, 2, 3].map((i) => ({ ...phone, id: `stranger ${i}` }));
  const hands = [...own, card, ...strangers];
  for (const parts of [small, middle]) {
    const found = plan(parts, hands);
    check(parts, hands, found);
    const isOwn = (id) => !id.startsWith("stranger");
    assert.ok(found.seats.some(([lead]) => !isOwn(lead)));
    assert.ok(found.seats.every((ids) => ids.some(isOwn)), JSON.stringify(found.seats));
  }
});

test("when somebody leaves, the others take its places", () => {
  const roll = dice();
  let lost = 0;
  for (let i = 0; i < 500; i++) {
    const others = Array.from({ length: roll(5) }, (_, n) => hand(String(n), 100 + roll(700), 1_000 + roll(12_000)));
    const hands = [...own, card, ...others];
    const parts = [small, middle][roll(2)];
    const { cuts, seats } = plan(parts, hands);
    assert.deepEqual(mend(parts, cuts, seats, hands), seats.map(() => []), "nothing is missing yet");
    const gone = hands[roll(hands.length)];
    const left = hands.filter((hand) => hand !== gone);
    const before = seats.map((ids) => ids.filter((id) => id !== gone.id));
    const after = mend(parts, cuts, before, left).map((ids, n) => [...before[n], ...ids]);
    // If a slice still needs somebody, a new plan has to be made.
    if (after.some((ids) => ids.length < 2)) lost++;
    else check(parts, left, { cuts, seats: after });
  }
  assert.ok(lost < 250, String(lost));
});

test("whoever has no slice of its own checks somebody", () => {
  const hands = laptops(13);
  const found = plan(small, hands);
  check(small, hands, found);
  assert.deepEqual([...new Set(found.seats.flat())].sort(), hands.map(({ id }) => id).sort());
});

test("a phone that joins an old laptop makes a bigger model possible, and the laptop checks it", () => {
  assert.equal(plan(middle, few), null);
  assert.equal(missing(middle, few, phone), 1);
  const hands = [...few, hand("phone", 150, 3_000)];
  const found = plan(middle, hands);
  check(middle, hands, found);
  assert.equal(found.seats.length, 4);
  assert.ok(found.seats.some(([lead, ...others]) => lead === "phone" && others.length > 0));
});

test("two phones share a model that either could hardly hold", () => {
  for (const room of [60, 150, 300]) {
    const hands = [...ownPhone, hand("other", room, 3_000)];
    const found = plan(small, hands);
    check(small, hands, found);
    assert.deepEqual(found.seats.map(([lead]) => lead).sort(), ["other", "own"]);
  }
});

test("devices far away get few slices, because every word has to go there and back", () => {
  const far = (way) => laptops(6).map((one) => ({ ...one, way }));
  const [near, away] = [far(0.005), far(0.07)].map((hands) => plan(small, hands));
  assert.deepEqual([near.seats.length, away.seats.length], [6, 1]);
  // Everybody else checks.
  assert.equal(away.seats[0].length, 6);
  assert.ok(Math.abs(away.seconds - 0.07 - slice(small, 0, 30).work / 1e10) < 1e-9);
});

test("whatever strangers say about themselves, no model is lost because they came", () => {
  const roll = dice();
  const claims = [[1, 1e6], [1e6, 1], [60, 1e6], [1e6, 100], [1e6, 1e6]];
  let found = 0;
  for (let i = 0; i < 1_000; i++) {
    const others = Array.from({ length: roll(8) }, (_, n) => hand(String(n), 40 + roll(700), 500 + roll(12_000)));
    const hands = [...[few, [...own, card], ownPhone, []][roll(4)], ...others];
    const claim = claims[roll(claims.length + 1)] ?? [30 + roll(900), 100 + roll(12_000)];
    const parts = [small, middle, large][roll(3)];
    const more = [...hands, hand("newcomer", ...claim)];
    const [before, after] = [plan(parts, hands), plan(parts, more)];
    if (after) check(parts, more, after);
    if (!before) continue;
    found++;
    assert.ok(after, JSON.stringify([hands, claim]));
    assert.ok(after.seconds <= Math.max(0.15, 1.5 * before.seconds), JSON.stringify([hands, claim]));
  }
  assert.ok(found > 400, String(found));
});

test("a stranger alone may not run a model unchecked if somebody's own devices are here", () => {
  const strong = hand("stranger", 2_000, 10_000);
  assert.equal(plan(large, [strong]).seats.length, 1);
  assert.equal(plan(large, [strong, hand("own", 100, 10_000, { isOwn: true })]), null);
});

test("any mix of devices gets a plan that keeps to the rules, or none", () => {
  const roll = dice();
  let found = 0;
  for (let i = 0; i < 2_000; i++) {
    const hands = Array.from({ length: 1 + roll(12) }, (_, n) => hand(String(n), 20 + roll(900), 100 + roll(12_000)));
    const parts = [small, large][roll(2)];
    const answer = plan(parts, hands);
    if (answer) check(parts, hands, answer);
    found += answer ? 1 : 0;
  }
  assert.ok(found > 800, String(found));
});

test("the contract can judge any number of any model, however long the slice", () => {
  // The planner does not look at this, so a new model has to pass here. See `can_prove` in the contract.
  for (const { name, config } of MODELS) {
    const { d, layers, heads, groups, head, ff, vocab, positions } = config;
    const parts = Math.ceil(head / 32);
    const entries = groups * (1 + parts) + heads + 6;
    const [inner, state, wide, part] = [2 * heads * head, 4 * d, 2 * ff, 2 * Math.min(32, head)];
    const path = (leaves) => 32 * Math.ceil(Math.log2(leaves));
    const layer = path(2 + inner / 2 + 2 * groups * head + d + wide + d);
    const weights = (columns) => 8 + columns + layer;
    const norm = 4 + 4 * d;
    const lists = 96 + 32 * layers * entries;
    const longest = (p) =>
      Math.max(
        4 + Math.max(inner, 32 + 2 * head) + state + norm + layer + 2 * weights(d) + 2 * head + path(positions),
        4 + 4 * (p + 1) + inner + 32 + 2 * head + 32 * p,
        4 + inner + (4 + part) * (p + 1),
        4 + 2 * state + inner + weights(inner / 2),
        4 + wide + state + norm + layer + weights(d),
        4 + 2 * state + 2 * wide + weights(ff),
        36 + Math.max(part, 32) + 32 + lists,
        state + norm + 2 * (8 + d + path(vocab)),
      );
    const last = positions - 1;
    const size = (p) => 160 + 36 + 32 * (4 + layers) + lists + 16 + 32 * (last - p) + longest(p);
    assert.ok(Math.max(size(0), size(last)) <= 130_000, `${name}: ${size(0)} and ${size(last)} bytes`);
  }
});
