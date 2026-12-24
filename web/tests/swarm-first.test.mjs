// The first minute: what happens until there is a model that can answer.   node --test tests/swarm-first.test.mjs
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { Desk } from "../src/swarm/desk.ts";
import { Device } from "../src/swarm/device.ts";
import { later } from "../src/swarm/later.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { createSwarm, newest } from "../src/swarm/state.ts";
import { loadEngine, place, time } from "./swarm.mjs";

const TELLER = MODELS[0];
/** Stands for a big model: it answers, and takes until the test lets it in. */
const BIG = { ...TELLER, name: "Big", job: "answers" };
const QUESTION = "Lily went to the park";

const until = async (what, isTrue) => {
  for (let i = 0; !isTrue(); i++) {
    if (i > 1000) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

let ends = [];
afterEach(() => {
  for (const end of ends) end();
  ends = [];
});

/** A page with two devices of its own. If the first model only tells tales, the next one waits for `open`. */
async function visit(...models) {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
  const session = { network: new Uint8Array(32), contract: new Uint8Array(32), id: 0n };
  const page = createSwarm();
  const seen = [];
  const tell = ({ turns, catches, flashes, ...rest }) => {
    const all = new Map([...page.state.turns, ...turns].map((turn) => [turn.id, turn]));
    page.set({ ...rest, turns: [...all.values()] });
    seen.push(page.state);
  };
  const desk = new Desk(engine, payer, { session, deposit: 0, time }, { tell, prove() {}, pursue() {}, keep() {} });
  ends.push(() => desk.close());
  for (const model of models) desk.learn(model);
  const isOpen = later();
  const coming = [];
  for (let i = 0; i < 2; i++) {
    const own = await place();
    // Each device has two slices of the first model. It runs one and checks the other.
    let count = 0;
    const load = async (slice, model, options) => {
      if (models[0] === TELLER && count++ >= 2) {
        coming.push(options.signal);
        // The first device is ahead of the other one. Then the model is there as soon as that one is done.
        options.onprogress(1, i === 0 ? 2 : 8);
        await isOpen.promise;
      }
      return own.load(slice, model, options);
    };
    const device = new Device({ ...own, load });
    const { port1, port2 } = new MessageChannel();
    device.serve(new LocalPort(port1), true);
    await desk.join(port2, own.key, true);
  }
  const fund = () => desk.fund({ session: { ...session, id: 5n }, deposit: 1e7, time }, []);
  return { desk, page, seen, coming, fund, open: isOpen.resolve };
}

test("a tiny model tells a tale until another one can answer", async () => {
  const { desk, page, seen, open } = await visit(TELLER, BIG);
  void desk.tell();
  await until("a tale", () => page.state.tale?.words.length > 3);
  assert.match(page.state.tale.words.join(""), /^Once upon a time, there was a little star named Max\./);
  assert.equal(page.state.tale.question, "");
  assert.deepEqual(page.state.turns, []);
  assert.equal(page.state.next.name, "Big", "the page says what everybody waits for");

  const answer = desk.ask(QUESTION);
  await until("the question", () => page.state.turns.length === 1);
  const { length } = page.state.tale.words;
  await until("more of the tale", () => page.state.tale.words.length > length + 2);
  assert.equal(page.state.turns[0].step, "waiting");
  assert.equal(newest(page.state), page.state.tale);

  open();
  await answer;
  await until("the answer", () => page.state.turns[0].step === "done");
  const { tale, turns: [turn], next } = page.state;
  assert.equal(tale.step, "done");
  assert.match(tale.words.join("").trim(), /[.!?"]$/, "it ends with a whole sentence");
  assert.equal(turn.proof.model, "Big");
  assert.ok(turn.words.length > 10);
  assert.equal(next, null);
  const isEarly = ({ turns, model }) => turns[0]?.step === "writing" && model.name !== "Big";
  assert.ok(!seen.some(isEarly), "the tiny one never answers");
  // Nothing of the tale is part of the conversation.
  const alone = await visit(BIG);
  await alone.desk.ask(QUESTION);
  await until("the same answer", () => alone.page.state.turns[0].step === "done");
  assert.deepEqual(turn.words, alone.page.state.turns[0].words);
});

test("nothing is loaded twice because there is money in the meantime", async () => {
  const { desk, page, seen, coming, fund, open } = await visit(TELLER, BIG);
  const answer = desk.ask(QUESTION);
  await until("half of it", () => page.state.next?.loaded === 0.5);
  const { length } = coming;
  fund();
  await until("a tale", () => page.state.tale?.words.length > 3);
  assert.equal(coming.length, length);
  assert.ok(coming.every(({ aborted }) => !aborted));
  open();
  await answer;
  await until("the answer", () => page.state.turns[0].step === "done");
  assert.ok(page.state.turns[0].cost > 0, "the first answer is paid already");
  const loaded = seen.flatMap(({ next }) => (next?.name === "Big" ? [next.loaded] : []));
  assert.deepEqual(loaded, loaded.toSorted((a, b) => a - b), "it never goes back");
});

test("a question that comes before everything else also waits, and a tale begins", async () => {
  const { desk, page, open } = await visit(TELLER, BIG);
  const answer = desk.ask(QUESTION);
  await until("a tale", () => page.state.tale?.words.length > 3);
  assert.equal(page.state.turns[0].step, "waiting");
  open();
  await answer;
  await until("the answer", () => page.state.turns[0].step === "done");
});

test("nobody has to wait any longer than they want", async () => {
  const { desk, page, open } = await visit(TELLER, BIG);
  const answer = desk.ask(QUESTION);
  await until("a tale", () => page.state.tale?.words.length > 3);
  desk.stop();
  await answer;
  await until("the end", () => page.state.turns[0].step === "stopped");
  const { length } = page.state.tale.words;
  await until("more of the tale", () => page.state.tale.words.length > length + 2);
  assert.equal(page.state.tale.step, "writing");
  // The next question is as good as the first one.
  const next = desk.ask(QUESTION);
  open();
  await next;
  await until("the answer", () => page.state.turns[1]?.step === "done");
});
