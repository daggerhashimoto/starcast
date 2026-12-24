// Strangers send a device whatever they like. It must go on with its work, and still explain what it signed.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WORK, accusation, bytesOf, claimBytes, join, sameBytes, sessionBytes, u32 } from "../src/swarm/engine.ts";
import { Seat } from "../src/swarm/member.ts";
import { encode, hiring } from "../src/swarm/protocol.ts";
import { graphicsFor, loadEngine, meet, openSlice, place, time, tiny } from "./swarm.mjs";
import { Dice } from "./swarm-wild.mjs";

const [, layers, , , , , vocab] = new Uint32Array(tiny.model.slice(0, 36).buffer);
const tokens = Uint32Array.from({ length: 200 }, (_, i) => (i * i + 7) % vocab);
const session = { network: new Uint8Array(32).fill(1), contract: new Uint8Array(32).fill(2), id: 3n };
/** The largest shape that the rules allow. */
const LARGEST = join(u32(16384, 128, 32, 32, 512, 24575, 2 ** 20, 4096, 2 ** 18), new Uint8Array(32 * 132));

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Somebody who pays for a session, or says so. */
async function payerOf(seed, id) {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(new Uint8Array(32).fill(seed));
  const model = { model: tiny.model, modelId: engine.fingerprint(tiny.model) };
  return { engine, payer, session: { ...session, id }, price: () => 1000, time, ...model };
}

/** Somebody who knows how the messages look, and writes them almost right. */
class Stranger {
  #terms;
  #dice;
  #call;
  #member = null;
  #job = 0;
  /** What the device signed for this stranger. */
  #seat = null;

  constructor(terms, dice, call) {
    this.#terms = terms;
    this.#dice = dice;
    this.#call = call;
  }

  /** Behaves for a moment, so that the device has something that others can ask about. */
  async begin() {
    this.#member = await this.#call();
    this.#seat = new Seat(this.#terms, this.#member, 0, this.#dice.one([2, layers]), () => undefined);
    this.#job = this.#seat.job;
    const some = tokens.slice(0, 8);
    await this.#seat.ready;
    await this.#seat.run(0, some, [...some].map((token) => this.#terms.engine.digest(u32(token))), 4).signed;
  }

  send() {
    const dice = this.#dice;
    const asks = ["run", "open", "show", "accuse", "confirm"];
    // These may end the connection at once.
    const kind = dice.roll(8) ? dice.one(asks) : dice.one(["job", "job", "job", "drop", "paid", "lie", "say", "hello"]);
    const bytes = this.#write(kind);
    this.#member.port.send(dice.roll(50) ? bytes : dice.bend(bytes));
    return this.#member.port.ended;
  }

  #write(kind) {
    const [dice, { engine, session, payer }, seat] = [this.#dice, this.#terms, this.#seat];
    const number = (right) => (dice.roll(4) ? right : dice.number(right));
    const bent = (body) => (dice.roll(3) ? body : dice.bend(body, engine.digest(body)));
    const [id, job, position] = [dice.roll(1e6), number(this.#job), number(dice.roll(8))];
    const [layer, place] = [number(dice.roll(layers)), number(dice.roll(24))];
    const claim = claimBytes(seat.statement, seat.hashes.slice(position));
    switch (kind) {
      case "job": {
        const about = sessionBytes(session);
        const model = dice.one([tiny.model, tiny.model, LARGEST, dice.bend(tiny.model)]);
        const signature = engine.sign(hiring(about, this.#member.key));
        const fields = { job: number(++this.#job), lo: number(0), hi: number(2), price: number(1000), isAnswer: !dice.roll(5) };
        return encode("job", fields, bent(join(about, payer, signature, model)));
      }
      case "drop":
        return encode("drop", { job });
      case "run": {
        const from = number(dice.roll(9));
        return encode("run", { id, job, from, asked: number(4) }, bent(u32(...tokens.slice(from, from + 1 + dice.roll(8)))));
      }
      case "open":
        return encode("open", { id, job, position });
      case "show":
        return encode("show", { id, job, position, layer, place });
      case "confirm":
        return encode("confirm", { id, job, position, layer, place, index: number(1) }, bent(claim));
      case "accuse": {
        const body = accusation(seat.statement, seat.hashes.slice(position), dice.bytes(32 * dice.roll(60)));
        return encode("accuse", { id, job, position }, bent(body));
      }
      case "paid": {
        const totals = [{ device: this.#member.key, total: BigInt(number(5)) }];
        const list = engine.payment(session, BigInt(number(id)), totals);
        return encode("paid", { number: number(id) }, bent(join(engine.sign(list), list)));
      }
      case "lie":
        return encode("lie", { how: "number" });
      case "say":
        return encode("say", { job, from: position }, bent(u32(5, 6)));
      default:
        return encode("hello", { version: 2, kind: "phone", memory: 1, speed: 1, canLie: true }, this.#member.key);
    }
  }
}

test("strangers cannot keep a device from its work, or make it forget what it signed", async (t) => {
  t.mock.method(console, "warn", () => undefined);
  const dice = new Dice();
  t.diagnostic(`${dice}`);
  const [owner, ...others] = await Promise.all([payerOf(251, 3n), payerOf(252, 4n), payerOf(253, 5n), payerOf(254, 6n)]);
  const { engine } = owner;
  const isFunded = async (_, payer) => (await pause(dice.roll(3)), !sameBytes(payer, others[2].payer) || dice.roll(2) === 0);
  const home = { ...(await place()), isFunded };
  // It may have a graphics card, and lose it after a while.
  if (dice.roll(3)) home.graphics = await graphicsFor(home.key);
  if (dice.roll(2) && home.graphics) home.graphics.steps = dice.roll(500);
  const { device, call } = await meet(home);
  t.after(() => device.stop());
  const own = await call();

  // What an honest device with this key has to sign.
  const judge = await openSlice(engine, 0, layers);
  judge.run(0, tokens);
  const works = judge.works(0, own.key);
  const right = (position) => engine.digest(works.slice(WORK * position, WORK * position + 96));

  const seat = new Seat(owner, own, 0, layers, () => undefined);
  await seat.ready;
  const strangers = others.map((terms) => new Stranger(terms, dice, call));
  await Promise.all(strangers.map((one) => one.begin().catch(() => undefined)));
  let [sent, calls] = [0, 0];
  const end = performance.now() + dice.time;
  for (let round = 0; performance.now() < end; round++) {
    for (const one of strangers) {
      // Now and then somebody sends more than anybody could answer.
      const count = dice.roll(50) ? 12 : 400;
      for (let i = 0; i < count; i++) {
        let hasEnded = true;
        try {
          hasEnded = one.send();
          sent++;
        } catch {
          // It has never got as far as a job.
        }
        if (!hasEnded && dice.roll(4)) continue;
        await pause(0);
        if (!hasEnded) continue;
        calls++;
        await one.begin().catch(() => undefined);
      }
    }
    // Nobody knows how to do this. If somebody finds out, it must not cost more than a moment.
    if (dice.roll(30) === 0) assert.throws(() => device.place.engine.call((e) => e.input(2 ** 32 - 1)), /broke/);
    // The owner reads on, and now and then goes back.
    const count = seat.works.length;
    const from = count === tokens.length || dice.roll(9) === 0 ? dice.roll(Math.max(count, 1)) : count;
    const some = tokens.slice(from, from + 1 + dice.roll(6));
    const { signed } = seat.run(from, some, [...some].map((token) => engine.digest(u32(token))), 0);
    await signed;
    for (let i = from; i < seat.works.length; i++) assert.deepEqual(seat.hashes[i], right(i), `${dice}: position ${i}`);
    const position = dice.roll(seat.works.length);
    const accused = { session: sessionBytes(session), lo: 0, hi: layers, position, work: seat.hashes[position] };
    const opening = await device.explain(accused);
    assert.ok(opening && judge.difference(position, opening).kind !== "input", `${dice}: explain ${position}`);
    assert.ok(engine.isOpening(tiny.model, 0, layers, own.key, accused.work, opening), `${dice}: explain ${position}`);
    const [layer, entry] = [dice.roll(layers), dice.roll(22)];
    const shown = await device.explain(accused, { layer, place: entry });
    assert.deepEqual(shown, judge.shown(position, layer, entry), `${dice}: show ${position}, ${layer}, ${entry}`);
    if (round % 20 === 0) await device.rest();
    device.look();
  }
  assert.ok(!own.port.ended);
  const memory = device.place.engine.memory;
  assert.ok(memory < 300e6, `${dice}: ${memory} bytes`);
  t.diagnostic(`${sent} messages, ${calls} new calls, ${memory / 1e6} MB`);
});
