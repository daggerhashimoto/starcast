// Several devices run the tiny model together, in one process: honest ones, a liar, a silent one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { sameBytes } from "../src/swarm/engine.ts";
import { later } from "../src/swarm/later.ts";
import { Line } from "../src/swarm/line.ts";
import { decode, encode } from "../src/swarm/protocol.ts";
import { write } from "../src/swarm/write.ts";
import { loadEngine, meet, meetForger, reference, time, tiny } from "./swarm.mjs";

const { tokens, prompt } = reference;
const story = tokens.slice(prompt);

async function terms() {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
  const session = { network: new Uint8Array(32).fill(7), contract: new Uint8Array(32).fill(8), id: 5n };
  const price = (lo, hi) => 1000 * (hi - lo);
  const [model, modelId] = [tiny.model, engine.fingerprint(tiny.model)];
  return { engine, session, payer, model, modelId, price, time };
}

/** What `write` takes, if this makes the guesses. */
const guesserOf = (guess) => ({ follow: () => undefined, guess: async (all) => guess(all), learn: () => undefined });

/** Writes a story as long as the reference. `onchange` may interfere after each word. */
async function tell(line, onchange, guess) {
  const [stops, most] = [new Set(), story.length];
  let written = 0;
  const count = (words) => {
    written = words.length;
    return onchange?.(words);
  };
  let timer;
  const stuck = new Promise((_, fail) => {
    timer = setTimeout(() => {
      const seats = line.stages.map(({ seats, coming }) => `${seats.length} at work, ${coming.length} coming`);
      fail(new Error(`Stuck after ${written} words: ${seats.join("; ")}`));
    }, 30_000);
  });
  const guesser = guess && guesserOf(guess);
  const own = { prompt: tokens.slice(0, prompt), stops, most, line, onchange: count, guesser };
  return Promise.race([write(own), stuck]).finally(() => clearTimeout(timer));
}

function watch() {
  const seen = { checked: 0, out: [], light: 0, unsolved: [] };
  const events = {
    checked: () => seen.checked++,
    out: (member, why, caught) => seen.out.push({ member, why, caught }),
    light: () => seen.light++,
    unsolved: (matter) => seen.unsolved.push(matter),
  };
  return { seen, events };
}

test("three devices tell the story together, and each checks its neighbour", async () => {
  const { seen, events } = watch();
  const line = new Line(await terms(), [0, 2, 3, 5], events);
  const members = [];
  for (let i = 0; i < 3; i++) members.push((await meet()).member);
  await Promise.all(line.stages.flatMap((stage, i) => [line.add(stage, members[i]), line.add(stage, members[(i + 1) % 3])]));
  assert.deepEqual(await tell(line), story);
  assert.deepEqual(seen.out, []);
  assert.equal(seen.checked, 3 * (tokens.length - 1));
  assert.ok(line.seats.every(({ positions }) => positions === tokens.length - 1));
  line.close();
  members.forEach(({ port }) => port.close());
});

test("a quick device that comes while a slow one reads does not overtake it", async () => {
  const line = new Line(await terms(), [0, 2, 5]);
  const [slow, quick, last] = [await meet(), await meet(), await meet()];
  const [first, second] = line.stages;
  await Promise.all([line.add(first, slow.member), line.add(second, last.member)]);
  /** Results of a device for the tokens after `from` only arrive after this. */
  const hold = (seat, until) => {
    const run = seat.run.bind(seat);
    seat.run = (from, ...given) => {
      const { passed, signed } = run(from, ...given);
      return { passed: passed.then(async (rows) => (await until(from), rows)), signed };
    };
  };
  const [isHere, isAhead] = [later(), later()];
  hold(first.seats[0], (from) => (from === 0 ? isHere.promise : isAhead.promise));
  const reading = line.read(tokens.slice(0, -1), prompt - 1);
  await line.add(first, quick.member);
  // From now on, the quick one gets its results through before the slow one has those for earlier tokens.
  hold(first.seats.find(({ member }) => member === quick.member), async () => void setTimeout(isAhead.resolve, 50));
  isHere.resolve();
  assert.deepEqual(await reading, story);
  line.close();
  for (const { port } of [slow, quick, last]) port.close();
});

for (const how of ["number", "layer", "copy"]) {
  test(`a device that starts to lie (${how}) is caught, and the story stays right`, async () => {
    const { seen, events } = watch();
    const line = new Line(await terms(), [0, 2, 5], events);
    const [a, liar, c] = [await meet(), await meet(), await meet()];
    const [first, second] = line.stages;
    await Promise.all([line.add(first, a.member), line.add(second, liar.member), line.add(second, c.member)]);
    assert.deepEqual(
      await tell(line, async (words) => {
        if (words.length === 5) liar.device.lie(how);
      }),
      story,
    );
    const [{ member, why, caught }, ...more] = seen.out;
    assert.deepEqual(more, []);
    assert.equal(why, "wrong");
    assert.equal(member, liar.member);
    assert.ok(sameBytes(caught.verdict.device, liar.member.key));
    assert.equal(caught.finder, c.member);
    assert.ok(caught.verdict.guilty);
    assert.notEqual(caught.verdict.said, caught.verdict.right);
    assert.ok(caught.verdict.position >= prompt + 3);
    line.close();
    [a, liar, c].forEach(({ member }) => member.port.close());
  });
}

test("a device vanishes in the middle of the story, and a new one takes over", async () => {
  const { seen, events } = watch();
  const line = new Line(await terms(), [0, 2, 5], events);
  const [a, b] = [await meet(), await meet()];
  await Promise.all([line.add(line.stages[0], a.member), line.add(line.stages[1], b.member)]);
  const late = [];
  const told = tell(line, async (words) => {
    if (words.length !== 6) return;
    b.port.close();
    const { member } = await meet();
    late.push(member);
    void line.add(line.stages[1], member);
  });
  assert.deepEqual(await told, story);
  assert.deepEqual(seen.out.map(({ member, why }) => [member, why]), [[b.member, "gone"]]);
  assert.equal(line.seats.at(-1).member, late[0]);
  assert.equal(line.seats.at(-1).positions, tokens.length - 1);
  line.close();
  [a.member, ...late].forEach(({ port }) => port.close());
});

test("a device that comes late catches up a little at a time, also when the talk takes another turn", async () => {
  const { seen, events } = watch();
  const line = new Line(await terms(), [0, 5], events);
  const { member: first } = await meet();
  await line.add(line.stages[0], first);
  const long = Array.from({ length: 500 }, (_, i) => 3 + ((i * i) % 500));
  await line.read(long, 499);

  const { member } = await meet();
  let [sent, most, turn] = [0, 0, null];
  const send = member.port.send.bind(member.port);
  member.port.send = (bytes) => {
    const { type, body } = decode(bytes);
    const seat = line.seats.find((seat) => seat.member === member);
    if (type === "run") sent += body.length / 4;
    // Once it has caught up, it gets new work like everybody else.
    if (type === "run" && line.stages[0].coming.includes(seat)) most = Math.max(most, sent - seat.positions);
    // Everything from position 100 on is dropped while the new device is somewhere behind that.
    if (sent > 300) turn ??= line.read([...long.slice(0, 100), ...story], 100);
    send(bytes);
  };
  await line.add(line.stages[0], member);
  assert.ok(turn, "the talk went on in the meantime");
  await turn;
  await line.confirm([...long.slice(0, 100), ...story], 100);
  assert.ok(most <= 8 * 16, `${most} positions at once`);
  assert.equal(line.stages[0].seats.length, 2);
  assert.ok(seen.checked >= 100 + story.length, `${seen.checked} checked`);
  assert.deepEqual(seen.out, []);
  line.close();
  for (const { port } of [first, member]) port.close();
});

test("a silent device costs nothing while another one runs the same slice", async () => {
  const { seen, events } = watch();
  const line = new Line(await terms(), [0, 5], events);
  const [a, b] = [await meet(), await meet({ patience: 300 })];
  await Promise.all([line.add(line.stages[0], a.member), line.add(line.stages[0], b.member)]);
  assert.deepEqual(
    await tell(line, async (words) => {
      // From now on nothing this device says gets through.
      if (words.length === 4) b.port.send = () => {};
    }),
    story,
  );
  assert.deepEqual(seen.out.map(({ member, why }) => [member, why]), [[b.member, "gone"]]);
  line.close();
  a.member.port.close();
});

test("a device may be far behind with its work, but it has to answer for it", async () => {
  const { seen, events } = watch();
  let [now, known] = [1000, 1000];
  const line = new Line({ ...(await terms()), time: { ...time, ledger: () => now } }, [0, 5], events);
  const { member, port } = await meet({ time: { ...time, ledger: () => known } });
  await line.add(line.stages[0], member);
  // Many ledgers go by before it has done what somebody asked for.
  const send = member.port.send.bind(member.port);
  member.port.send = (message) => {
    known = now;
    send(message);
    now += 100;
  };
  assert.deepEqual(await tell(line), story);
  assert.deepEqual(seen.out, []);
  // A device that still signs for an old ledger could not be made to show its work.
  member.port.send = send;
  await line.read(tokens, tokens.length - 1);
  while (seen.out.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(seen.out[0].why, "wrong");
  line.close();
  port.close();
});

test("wrong guesses are taken back, right ones save time", async () => {
  const line = new Line(await terms(), [0, 1, 5]);
  const [a, b] = [await meet(), await meet()];
  await Promise.all(line.stages.flatMap((stage) => [line.add(stage, a.member), line.add(stage, b.member)]));
  let rounds = 0;
  // Two right guesses, then a wrong one.
  const guess = (all) => {
    rounds++;
    const next = all.length - prompt;
    return [...story.slice(next, next + 2), (story[next + 2] ?? 0) ^ 1];
  };
  assert.deepEqual(await tell(line, undefined, guess), story);
  // The first word comes without a guess.
  assert.equal(rounds, Math.ceil((story.length - 1) / 3));
  line.close();
  [a, b].forEach(({ member }) => member.port.close());
});

/** Changes what a device sends. `change` gets every message and returns bytes, or `null` for nothing. */
function tamper(port, change) {
  const send = port.send.bind(port);
  port.send = (bytes) => {
    let message;
    try {
      message = decode(bytes);
    } catch {
      return send(bytes); // Garbage already.
    }
    const changed = change(message, bytes);
    if (changed) send(changed);
  };
}

const again = ({ type, body, ...fields }, change) => {
  const own = body.slice();
  change(own);
  return encode(type, fields, own);
};
const flip = (at) => (body) => (body[at < 0 ? body.length + at : at] ^= 1);

/** Ways to misbehave from some word on. `asked` counts the questions a device got about its work. */
const TRICKS = {
  "passes on other rows than it signed": (m, bytes) => (m.type === "rows" ? again(m, flip(0)) : bytes),
  "signs nothing": (m, bytes) => (m.type === "work" ? null : bytes),
  "signs with a broken signature": (m, bytes) => (m.type === "work" ? again(m, flip(3)) : bytes),
  "signs for another input": (m, bytes) => (m.type === "work" ? again(m, flip(64)) : bytes),
  "passes on too few rows": (m, bytes) => (m.type === "rows" ? encode("rows", { id: m.id, spent: 1 }, m.body.slice(4)) : bytes),
  "passes on rows that are no numbers": (m, bytes) => (m.type === "rows" ? encode("rows", { id: m.id, spent: 1 }, m.body.slice(1)) : bytes),
  "sends garbage": (_, bytes) => bytes.map((b) => b ^ 0x55),
  "answers with something else": (m) => encode("shown", { id: m.id ?? 1 }, new Uint8Array(9)),
};

for (const [trick, change] of Object.entries(TRICKS)) {
  for (const isFirst of [true, false]) {
    test(`a device that ${trick} is out (${isFirst ? "its" : "the other's"} results come first)`, async () => {
      const { seen, events } = watch();
      const line = new Line(await terms(), [0, 2, 5], events);
      const [a, bad, c] = [await meet(), await meet({ patience: 400 }), await meet()];
      const [first, second] = line.stages;
      await line.add(first, a.member);
      for (const one of isFirst ? [bad, c] : [c, bad]) await line.add(second, one.member);
      const all = await tell(line, async (words) => {
        if (words.length === 5) tamper(bad.port, change);
      });
      assert.deepEqual(all, story);
      assert.deepEqual(seen.out.map(({ member }) => member), [bad.member]);
      line.close();
      [a, c].forEach(({ member }) => member.port.close());
      bad.member.port.close();
    });
  }
}

/** Tricks of a liar that does not want to be caught, or of an accuser that makes things up. */
const EXCUSES = {
  "refuses to show its lists": (m, bytes, n) => (m.type === "shown" && n === 1 ? encode("refused", { id: m.id, why: "No." }) : bytes),
  "shows wrong lists": (m, bytes, n) => (m.type === "shown" && n === 1 ? again(m, flip(200)) : bytes),
  "shows wrong lists at the end": (m, bytes, n) => (m.type === "shown" && n === 1 ? again(m, flip(-1)) : bytes),
  "shows too few lists": (m, bytes, n) => (m.type === "shown" && n === 1 ? encode("shown", { id: m.id }, m.body.slice(32)) : bytes),
  "refuses to show the row": (m, bytes, n) => (m.type === "shown" && n === 2 ? encode("refused", { id: m.id, why: "No." }) : bytes),
  "shows a wrong row": (m, bytes, n) => (m.type === "shown" && n === 2 ? again(m, flip(40)) : bytes),
  "shows nothing for the row": (m, bytes, n) => (m.type === "shown" && n === 2 ? encode("shown", { id: m.id }) : bytes),
};

for (const [excuse, change] of Object.entries(EXCUSES)) {
  test(`a liar that ${excuse} is out all the same, and nobody else`, async () => {
    const { seen, events } = watch();
    const line = new Line(await terms(), [0, 5], events);
    const [liar, honest] = [await meet(), await meet()];
    for (const { member } of [liar, honest]) await line.add(line.stages[0], member);
    let asked = 0;
    const all = await tell(line, async (words) => {
      if (words.length !== 5) return;
      liar.device.lie("number");
      tamper(liar.port, (m, bytes) => change(m, bytes, m.type === "shown" ? ++asked : asked));
    });
    assert.deepEqual(all, story);
    assert.deepEqual(seen.out.map(({ member, why, caught }) => [member, why, caught]), [[liar.member, "wrong", null]]);
    line.close();
    [liar, honest].forEach(({ member }) => member.port.close());
  });
}

for (const isFirst of [true, false]) {
  test(`a device that copies the results of others is out (it comes ${isFirst ? "first" : "second"})`, async () => {
    const { seen, events } = watch();
    const line = new Line(await terms(), [0, 5], events);
    // Everything that others can see is right. But it does not know the sum, because it did not do the work.
    const [copier, honest] = [await meetForger((work) => work.fill(9, 64)), await meet()];
    for (const { member } of isFirst ? [copier, honest] : [honest, copier]) await line.add(line.stages[0], member);
    assert.deepEqual(await tell(line), story);
    assert.deepEqual(seen.out.map(({ member, why }) => [member, why]), [[copier.member, "wrong"]]);
    // It has signed for work that it cannot show, so it can lose its stake.
    assert.equal(seen.unsolved.length, 1);
    line.close();
    [copier, honest].forEach(({ member }) => member.port.close());
  });
}

test("a device that sends a wrong sum is out, and there is nothing to prove", async () => {
  const { seen, events } = watch();
  const line = new Line(await terms(), [0, 5], events);
  const [odd, honest] = [await meetForger((work) => (work[100] ^= 1)), await meet()];
  for (const { member } of [odd, honest]) await line.add(line.stages[0], member);
  assert.deepEqual(await tell(line), story);
  assert.deepEqual(seen.out.map(({ member, why, caught }) => [member, why, caught]), [[odd.member, "wrong", null]]);
  assert.deepEqual(seen.unsolved, []);
  line.close();
  [odd, honest].forEach(({ member }) => member.port.close());
});

test("two liars and one honest device: only the honest one stays", async () => {
  const { seen, events } = watch();
  const line = new Line(await terms(), [0, 5], events);
  const [one, two, honest] = [await meet(), await meet(), await meet()];
  for (const { member } of [one, two, honest]) await line.add(line.stages[0], member);
  const all = await tell(line, async (words) => {
    if (words.length === 3) one.device.lie("number");
    if (words.length === 4) two.device.lie("copy");
  });
  assert.deepEqual(all, story);
  const out = seen.out.map(({ member, caught }) => [member, caught?.finder]);
  assert.deepEqual(out.map(([member]) => member).sort(), [one.member, two.member].sort());
  assert.ok(seen.out.every(({ caught }) => caught.verdict.guilty));
  line.close();
  [one, two, honest].forEach(({ member }) => member.port.close());
});

/** The same random numbers every time. */
function dice(seed) {
  let state = seed;
  return (sides) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 8) % sides;
  };
}

const RUNS = Number(process.env.SWARM_CHAOS ?? 25);
const first = Number(process.env.SWARM_CHAOS_FROM ?? 1);
test(`${RUNS} random runs: devices lie, vanish, fall silent and join, and the story is always right`, async () => {
  for (let run = first; run < first + RUNS; run++) {
    const roll = dice(run);
    const { seen, events } = watch();
    const cuts = [[0, 5], [0, 2, 5], [0, 1, 3, 5]][roll(3)];
    const line = new Line(await terms(), cuts, events);
    // One device in every stage stays honest and reachable.
    const good = await Promise.all(line.stages.map(() => meet()));
    const bad = await Promise.all(Array.from({ length: 2 + roll(3) }, () => meet({ patience: 120 })));
    const orders = line.stages.map((stage, i) => {
      const seats = [good[i], ...bad.filter(() => roll(2) === 0)];
      return seats.sort(() => roll(3) - 1).map(({ member }) => line.add(stage, member).catch(() => {}));
    });
    await Promise.all(orders.flat());
    const tricks = [...Object.values(TRICKS), null, null, null];
    const late = [];
    const all = await tell(line, async () => {
      if (roll(6) > 0) return;
      const { device, port, member } = bad[roll(bad.length)];
      const trick = tricks[roll(tricks.length)];
      if (trick) tamper(port, trick);
      else if (roll(3) > 0) device.lie(["number", "layer", "copy"][roll(3)]);
      else if (roll(2) > 0) port.close();
      else {
        const one = await meet();
        late.push(one);
        void line.add(line.stages[roll(line.stages.length)], one.member).catch(() => {});
      }
    });
    if (process.env.SWARM_CHAOS_LOUD) console.error(run, Math.round(performance.now()), seen.out.length);
    assert.deepEqual(all, story, `run ${run}`);
    const blamed = seen.out.filter(({ member }) => good.some((one) => one.member === member));
    assert.deepEqual(blamed, [], `run ${run}: an honest device is out`);
    line.close();
    [...good, ...bad, ...late].forEach(({ member }) => member.port.close());
  }
});

test("an answer ends at a stop token, also in the middle of guesses, or when somebody stops it", async () => {
  const line = new Line(await terms(), [0, 5]);
  const { member } = await meet();
  await line.add(line.stages[0], member);
  const own = { prompt: tokens.slice(0, prompt), most: story.length, line };
  // The first token after the sixth that the story has not used before.
  const end = story.findIndex((token, i) => i > 5 && story.indexOf(token) === i) + 1;
  const stops = new Set([story[end - 1]]);
  const guess = (all) => story.slice(all.length - prompt, all.length - prompt + 5);
  assert.deepEqual(await write({ ...own, stops }), story.slice(0, end));
  assert.deepEqual(await write({ ...own, stops, guesser: guesserOf(guess) }), story.slice(0, end));
  const stop = new AbortController();
  const onchange = (words) => {
    if (words.length === 4) stop.abort();
  };
  assert.deepEqual(await write({ ...own, stops, onchange, signal: stop.signal }), story.slice(0, 4));
  assert.deepEqual(await write({ ...own, stops: new Set(), most: 1 }), story.slice(0, 1));
  line.close();
  member.port.close();
});
