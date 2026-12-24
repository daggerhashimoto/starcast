// A small model on an own device guesses for devices that are far away.   node --test tests/swarm-help.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { Asker } from "../src/swarm/asker.ts";
import { loadEngine, meet, reference, time, tiny } from "./swarm.mjs";

const { tokens, prompt } = reference;
const story = tokens.slice(prompt, prompt + 24);
const until = async (what, isTrue) => {
  for (let i = 0; !isTrue(); i++) {
    if (i > 500) throw new Error(`Never happened: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

test("an own device loads a small model and guesses, if strangers far away run the big one", async () => {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
  const session = { network: new Uint8Array(32).fill(7), contract: new Uint8Array(32).fill(8), id: 5n };
  const brain = (name) => ({ name, model: tiny.model, words: "the same" });
  const asker = new Asker({ engine, payer, session, deposit: 1e7, time }, [brain("small"), brain("big")]);
  const devices = await Promise.all([meet(), meet(), meet({ isOwn: true })]);
  // It is as if the big one had a hundred times as many numbers. The own device has no room for it.
  const { parts } = asker.models[1];
  Object.assign(parts, { layers: parts.layers.map((n) => 100 * n), first: 100 * parts.first, last: 100 * parts.last });
  devices[2].member.about.memory = 1;
  const loaded = devices.map(() => []);
  devices.forEach(({ member, port }, i) => {
    const send = member.port.send.bind(member.port);
    const reply = port.send.bind(port);
    // Two of them are far away.
    member.port.send = (bytes) => void (i < 2 ? setTimeout(send, 40, bytes) : send(bytes));
    port.send = (bytes) => void (i < 2 ? setTimeout(reply, 40, bytes) : reply(bytes));
    asker.add(member, i === 2);
  });
  const own = { prompt: tokens.slice(0, prompt), stops: new Set(), most: story.length };
  const trips = [];
  const tell = async () => {
    let count = 0;
    const onchange = () => void count++;
    const { words, brain } = await asker.answer(() => ({ ...own, onchange }));
    assert.deepEqual(words, story);
    trips.push(count);
    // The devices forget the story, or they would only repeat it.
    await asker.answer(() => ({ ...own, prompt: [tokens[0], 99], most: 1 }));
    return brain.name;
  };
  try {
    await until("the big model", () => asker.team?.brain.name === "big");
    // The first answer shows how far away they are.
    for (let i = 0; i < 2; i++) assert.equal(await tell(), "big");
    assert.ok(trips[1] < story.length / 2, `${trips[1]} trips for ${story.length} words`);
  } finally {
    asker.close();
  }
});
