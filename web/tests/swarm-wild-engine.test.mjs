// Whatever strangers send, the engine must not break: one that does is dead for good, and its device with it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { WORK, accusation, bytesOf, claimBytes, join, judged, sessionBytes, u32, u64 } from "../src/swarm/engine.ts";
import { LAYERS, TURNS } from "../src/swarm/parts.ts";
import { hex, loadEngine, openSlice, reference, tiny } from "./swarm.mjs";
import { Dice } from "./swarm-wild.mjs";

const session = { network: new Uint8Array(32).fill(1), contract: new Uint8Array(32).fill(2), id: 7n };
const tokens = Uint32Array.from(reference.tokens).slice(0, 24);
const config = tiny.model.slice(0, 36);
const [d, layers, heads, groups, head] = new Uint32Array(config.buffer);
const ENTRIES = groups * (1 + Math.ceil(head / 32)) + 1 + heads + 4 + 1;

const sized = (bytes) => join(u32(bytes.length), bytes);

/** An engine with work of its own, one that lied about the same work, and slices that only took over what was left of it. */
async function prepare() {
  const [engine, liar] = await Promise.all([loadEngine(), loadEngine()]);
  const [own, device] = [1, 2].map((seed, i) => [engine, liar][i].becomeDevice(new Uint8Array(32).fill(seed)));
  const model = engine.fingerprint(tiny.model);
  const parts = [[0, 2], [2, 5], [0, 5]];
  const cheats = [
    { kind: "nudge", from: 9, layer: 1, place: 0, index: 4 },
    { kind: "skip", from: 9, layer: 3 },
    { kind: "say", from: 9, index: 3 },
  ];
  const slices = [];
  let rows = tokens;
  for (const [i, [lo, hi]] of parts.entries()) {
    const input = lo === 0 ? tokens : rows;
    const [good, bad] = [await openSlice(engine, lo, hi), await openSlice(liar, lo, hi)];
    rows = good.run(0, input);
    bad.cheat(cheats[i]);
    bad.run(0, input);
    const works = bad.works(0, device);
    const { signature } = liar.signWork(session, model, lo, hi, new Uint8Array(32), works, tokens.length - 1, 900);
    const statement = { session, t: tokens.length - 1, until: 900, device, signature };
    const { hashes } = engine.follow(statement, model, lo, hi, new Uint8Array(32), works);
    const kept = Array.from(tokens, (_, position) => good.kept(position));
    slices.push({ number: i, lo, hi, input, good, bad, works, statement, hashes, kept });
  }
  for (const one of slices) {
    const { lo, hi, input, kept } = one;
    one.late = engine.open(tiny.model, lo, hi);
    one.late.recall(0, input, kept);
    for (const section of [TURNS, LAYERS + hi - 1]) one.late.add(section, tiny.pieces(engine, section));
  }
  return { engine, own, device, model, slices };
}

/** Questions that make sense, with every kind of answer: the function, its numbers, and its bytes. */
function questions({ engine, device, model, slices }) {
  const all = [];
  const add = (name, numbers, ...input) => all.push({ name, numbers, input: join(...input) });
  /** A question to a slice that did the work, and to the one that took it over. */
  const both = (name, [number, ...numbers], ...input) => {
    for (const one of [number, slices.length + number]) add(name, [one, ...numbers], ...input);
  };
  for (const { number, lo, hi, input, good, bad, works, statement, hashes, kept } of slices) {
    const width = lo === 0 ? 1 : d;
    const signed = join(sessionBytes(session), u32(statement.t, 900), device, statement.signature);
    for (const position of [0, 3, 9, 23]) {
      const some = [position * width, (position + 8) * width];
      add("run", [number, position, 9], bytesOf(input.slice(...some)));
      const left = kept.slice(position, position + 8);
      const [openings, memory] = ["opening", "memory"].map((part) => join(...left.map((one) => one[part])));
      add("recall", [slices.length + number, position], sized(bytesOf(input.slice(...some))), sized(openings), memory);
      for (const layer of [lo, hi - 1]) {
        const into = layer === lo && lo > 0 ? bytesOf(input.slice(position * width, (position + 1) * width)) : null;
        const row = into ?? good.shown(position, Math.max(layer - 1, 0), layer === 0 ? ENTRIES : ENTRIES - 1);
        both("start_at", [number, position, layer], row);
      }
      both("memory_of", [number, position]);
      both("opening", [number, position]);
      both("difference", [number, position], bad.opening(position));
      both("claim", [number, position], claimBytes(statement, hashes.slice(position)));
      add("is_opening", [lo, hi], config, device, hashes[position], bad.opening(position));
      for (let place = 0; place <= ENTRIES; place++) {
        const layer = place === ENTRIES ? 0 : hi - 1;
        const isThere = place < ENTRIES || lo === 0;
        both("shown", [number, position, layer, place]);
        if (!isThere) continue;
        const shown = good.shown(position, layer, place);
        if (place < ENTRIES) add("entry", [place], config, shown);
        if (place === ENTRIES) continue;
        const claim = claimBytes(statement, hashes.slice(position));
        both("ask_about", [number, position, layer, place, 0], claim);
        // The signature of a liar does not fit anything after its lie.
        if (position >= 9) continue;
        const { evidence } = judged(good.askAbout(position, layer, place, 0, claim));
        add("look", [], session.network, session.contract, evidence);
      }
    }
    const { layer, place } = good.difference(9, bad.opening(9));
    const shown = layer === undefined ? new Uint8Array() : bad.shown(9, layer, place);
    const body = accusation(statement, hashes.slice(9), bad.opening(9), shown);
    both("accuse", [number, 9], body);
    const { verdict, evidence } = judged(good.accuse(9, body));
    assert.ok(verdict.guilty);
    add("look", [], session.network, session.contract, evidence);
    add("follow", [lo, hi], signed, model, new Uint8Array(32), works);
    both("works", [number, 0], device);
    add("sign_work", [lo, hi, 23, 900], sessionBytes(session), model, new Uint8Array(32), works);
  }
  const list = engine.payment(session, 3n, [{ device, total: 5n }]);
  add("payment", [], sessionBytes(session), u64(3n), device, new Uint8Array(16).fill(1));
  add("verify", [], engine.becomeDevice(new Uint8Array(32).fill(1)), engine.sign(list), list);
  add("fingerprint", [], tiny.model);
  for (const section of [0, 1, 2, 3, 4, 8]) {
    add("size", [section], tiny.model);
    add("check", [section], tiny.model);
    add("check_piece", [], ...tiny.pieces(engine, section));
    add("check_end", []);
  }
  add("open", [1, 4], tiny.model);
  return all;
}

/** Whether the engine still does right work. Broken questions may have changed its slices, so it does all of it again. */
function works({ own, slices }) {
  return slices.flatMap(({ good, late, input, kept }) => {
    good.run(0, input);
    late.recall(0, input, kept);
    return [good, late].map((slice) => hex(slice.works(0, own)));
  });
}

test("no question of a stranger breaks the engine", async (t) => {
  const dice = new Dice();
  t.diagnostic(`${dice}`);
  const all = await prepare();
  const { engine } = all;
  const right = works(all);
  const asked = questions(all);
  const names = [...new Set(asked.map(({ name }) => name))];
  const done = Object.fromEntries(names.map((name) => [name, [0, 0]]));
  const [before, end] = [engine.memory, performance.now() + dice.time];
  for (let round = 0; performance.now() < end; round++) {
    // Rare functions are asked as often as the others.
    const name = dice.one(names);
    const question = dice.one(asked.filter((one) => one.name === name));
    const other = dice.one(asked).input;
    const numbers = question.numbers.map((number) => (dice.roll(3) ? number : dice.number(number)));
    const input = dice.roll(4) ? dice.bend(question.input, other) : question.input;
    // This device opens slices itself, and only for models that it knows.
    if (name === "open" && round % 50) continue;
    let answered = 1;
    try {
      const out = engine.call((e) => e[name](...numbers), input);
      if (name === "open") engine.call((e) => (e.close(new Uint32Array(out.buffer)[0]), 0));
    } catch (error) {
      answered = 0;
      assert.equal(error.name, "Refused", `${dice}: ${name}(${numbers}) with ${input.length} bytes: ${error}`);
    }
    done[name][answered]++;
    if (round % 500 === 0) assert.deepEqual(works(all), right, `${dice}: after ${round} questions`);
  }
  assert.deepEqual(works(all), right);
  assert.ok(engine.memory < before + 50e6, `${dice}: ${engine.memory} bytes`);
  for (const [name, counts] of Object.entries(done)) {
    assert.ok(Math.min(...counts) > 0 || ["check_piece", "opening"].includes(name), `${name}: ${counts}`);
  }
  t.diagnostic(JSON.stringify(done));
});
