// A device sends nonsense to the person who asks. The answer has to go on without it, and stay right.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Asker } from "../src/swarm/asker.ts";
import { Member } from "../src/swarm/member.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { decode, encode } from "../src/swarm/protocol.ts";
import { loadEngine, meet, reference, time, tiny } from "./swarm.mjs";
import { Dice } from "./swarm-wild.mjs";

const { tokens, prompt } = reference;
const story = tokens.slice(prompt);
const question = { prompt: tokens.slice(0, prompt), stops: new Set(), most: story.length };

/** Changes what a device says. `old` is everything that it said before. */
function garble(dice, bytes, old) {
  const { type, body, ...fields } = decode(bytes);
  const names = Object.keys(fields).filter((name) => typeof fields[name] === "number");
  const name = dice.one(names);
  const another = decode(dice.one(old));
  const same = decode(dice.one(old.filter((one) => decode(one).type === type)));
  const ways = [
    () => [],
    () => [bytes, bytes],
    () => [dice.one(old), bytes],
    () => [dice.bend(bytes)],
    () => [encode(type, fields, dice.bend(body, another.body))],
    // What was right for something else.
    () => [encode(type, fields, same.body)],
    () => [encode(type, { ...fields, [name]: dice.number(fields[name]) }, body)],
    () => [encode(type, { ...fields, id: fields.id + 1 }, body), bytes],
    () => ["shown", "evidence", "rows", "work"].map((type) => {
      return encode(type, { spent: 1, until: 2000, id: fields.id ?? 1 }, dice.bend(body));
    }),
    () => ["ready", "failed", "loading"].map((type) => {
      return encode(type, { why: "", loaded: 1, bytes: 1, stalled: false, job: dice.roll(200) });
    }),
    () => [encode("refused", { id: fields.id ?? 1, why: "No." }), bytes],
    () => [bytes, encode("hello", { version: 2, kind: "phone", memory: 1, speed: 1, canLie: true }, body)],
  ];
  return dice.one(ways)();
}

/** A device that makes sense for a while. */
async function meetFool(dice) {
  const fool = await meet({ patience: 700 });
  const send = fool.port.send.bind(fool.port);
  const old = [];
  let calm = dice.roll(80);
  fool.port.send = (bytes) => {
    old.push(bytes.slice());
    const isCalm = calm-- > 0 || dice.roll(3) === 0;
    for (const one of isCalm ? [bytes] : garble(dice, bytes, old)) send(one);
  };
  return fool;
}

test("a device that sends nonsense cannot spoil an answer", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const dice = new Dice();
  t.diagnostic(`${dice}`);
  const end = performance.now() + dice.time;
  let [rounds, gone] = [0, 0];
  do {
    const engine = await loadEngine();
    const payer = engine.becomeDevice(new Uint8Array(32).fill(255));
    const session = { network: new Uint8Array(32).fill(7), contract: new Uint8Array(32).fill(8), id: 5n };
    const purse = { engine, payer, session, deposit: 1e7, time };
    const asker = new Asker(purse, [{ name: "small", model: tiny.model }], {});
    const crew = await Promise.all([meet(), meetFool(dice), meet(), meet()]);
    crew.forEach(({ member }) => asker.add(member));
    try {
      const { words } = await asker.answer(() => question);
      assert.deepEqual(words, story, `${dice}, round ${rounds}`);
    } finally {
      asker.close();
      crew.forEach(({ device }) => device.stop());
    }
    if (!asker.members.includes(crew[1].member)) gone++;
    rounds++;
  } while (performance.now() < end);
  t.diagnostic(`${rounds} answers, ${gone} times it had to go`);
});

test("whoever does not say hello like a device is none", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const dice = new Dice();
  t.diagnostic(`${dice}`);
  const about = { version: 2, kind: "phone", memory: 1, speed: 1, canLie: true };
  const right = encode("hello", about, new Uint8Array(32));
  for (let i = 0; i < 300; i++) {
    const { port1, port2 } = new MessageChannel();
    const port = new LocalPort(port1);
    port.listen({ message: () => undefined, closed: () => undefined });
    const met = Member.meet(new LocalPort(port2));
    port.send(i === 0 ? right.slice() : dice.bend(right));
    // An empty message means goodbye.
    port.close();
    const member = await met.catch((error) => error);
    if (i === 0) assert.ok(member instanceof Member);
    else assert.ok(member instanceof Member || member.name === "Lost", `${dice}: ${member}`);
  }
});
