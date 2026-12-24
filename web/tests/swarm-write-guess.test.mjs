// Guesses that save trips to the devices.   node --test tests/swarm-write-guess.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { Guesser } from "../src/swarm/guess.ts";
import { Line } from "../src/swarm/line.ts";
import { write } from "../src/swarm/write.ts";
import { loadEngine, meet, reference, time, tiny } from "./swarm.mjs";

/** A text that does not repeat itself, after a question of ten words. */
const TEXT = Array.from({ length: 300 }, (_, i) => 1000 + i);
const QUESTION = 10;

/** A small model that says the right thing `hits` times out of ten. */
function smallModel(hits = 10) {
  const small = {
    reads: 0,
    async read(tokens, asked) {
      small.reads++;
      return tokens.slice(asked).map((_, i) => ((asked + i) % 10 < hits ? TEXT[asked + i + 1] : 7));
    },
  };
  return small;
}

/** Writes the text with devices that need `way` ms and `work` ms for a position. Nobody really waits. */
async function run(guesser, { way, work, words = 200 }) {
  const seen = { trips: 0, positions: 0, ms: 0 };
  let done = QUESTION + 1;
  guesser.follow(TEXT.slice(0, QUESTION));
  while (done < QUESTION + words) {
    const tokens = TEXT.slice(0, done);
    const guesses = await guesser.guess(tokens);
    let right = 0;
    while (guesses[right] === TEXT[done + right] && right < guesses.length) right++;
    const ms = way + work * (1 + guesses.length);
    guesser.learn({ guesses: guesses.length, right, ms, work: ms - way });
    seen.trips++;
    seen.positions += 1 + guesses.length;
    seen.ms += ms;
    done += right + 1;
  }
  return seen;
}

test("the farther the devices, the more words share a trip", async () => {
  const [near, far, farther] = await Promise.all(
    [0, 80, 400].map((way) => run(new Guesser(smallModel(8)), { way, work: 20 })),
  );
  assert.equal(near.positions, near.trips, "there are no guesses if that saves nothing");
  assert.ok(far.trips < 110, `${far.trips} trips`);
  assert.ok(farther.trips < 75, `${farther.trips} trips`);
  assert.ok(farther.ms < (200 * 420) / 2, `${farther.ms} ms`);
});

test("guesses never cost more time than they save", async () => {
  // Only a small model that is hardly ever right costs a little, until that is known.
  for (const [hits, most] of [[0, 1.07], [2, 1.07], [5, 1.03], [8, 1], [10, 1]]) {
    for (const way of [0, 5, 20, 100, 400]) {
      for (const work of [3, 20, 90]) {
        const { ms } = await run(new Guesser(smallModel(hits)), { way, work });
        const without = 200 * (way + work);
        assert.ok(ms <= most * without, `${hits} of 10 right, ${way} ms away, ${work} ms of work: ${ms} ms, not ${without}`);
      }
    }
  }
});

test("a small model that is never right soon has nothing to do", async () => {
  const small = smallModel(0);
  const { positions } = await run(new Guesser(small), { way: 100, work: 30 });
  assert.ok(positions < 280, `${positions} positions for 200 words`);
});

test("without a small model, words that came before are copied", async () => {
  const guesser = new Guesser();
  for (let i = 0; i < 3; i++) guesser.learn({ guesses: 0, right: 0, ms: 200, work: 20 });
  const verse = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  assert.deepEqual(await guesser.guess([...verse, 90, 91, 92]), []);
  const refrain = [...verse, 90];
  const guesses = await guesser.guess([...refrain, ...verse.slice(0, 5)]);
  assert.ok(guesses.length >= 2);
  assert.deepEqual(guesses, [...refrain, ...refrain].slice(5, 5 + guesses.length));
});

test("nobody waits for a small model that has got stuck, or has gone", async () => {
  const stuck = new Guesser({ read: () => new Promise(() => undefined) });
  const gone = new Guesser({ read: () => Promise.reject(new Error("This line has been closed.")) });
  for (const guesser of [stuck, gone]) {
    const start = performance.now();
    const { trips } = await run(guesser, { way: 200, work: 20, words: 100 });
    assert.equal(trips, 99);
    assert.ok(performance.now() - start < 1000);
  }
});

test("a line writes the same story in fewer trips", async () => {
  const { tokens, prompt } = reference;
  const story = tokens.slice(prompt);
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
  const session = { network: new Uint8Array(32).fill(1), contract: new Uint8Array(32).fill(2), id: 7n };
  const terms = { engine, session, payer, model: tiny.model, modelId: engine.fingerprint(tiny.model), price: () => 1000, time };
  const line = new Line(terms, [0, 2, 5]);
  const small = new Line(terms, [0, 5]);
  const members = await Promise.all([meet(), meet(), meet()]);
  await Promise.all([...line.stages, ...small.stages].map((stage, i) => line.add.call(i < 2 ? line : small, stage, members[i].member)));
  // Two of them are far away. The third one runs the small model.
  for (const port of members.slice(0, 2).flatMap(({ member, port }) => [member.port, port])) {
    const send = port.send.bind(port);
    port.send = (bytes) => void setTimeout(send, 10, bytes);
  }
  const own = { prompt: tokens.slice(0, prompt), stops: new Set(), most: story.length };
  const trips = [];
  try {
    const wrong = [...Array(512).keys()].find((token) => !tokens.includes(token));
    for (const one of [small, { read: async () => [wrong] }]) {
      let count = 0;
      const onchange = () => void count++;
      assert.deepEqual(await write({ ...own, line, onchange, guesser: new Guesser(one) }), story);
      trips.push(count);
    }
  } finally {
    for (const one of [line, small]) one.close();
    for (const { member } of members) member.port.close();
  }
  assert.ok(trips[0] < story.length / 3, `${trips[0]} trips for ${story.length} words`);
  assert.ok(trips[1] > story.length - 5, "only a few words are copied");
});
