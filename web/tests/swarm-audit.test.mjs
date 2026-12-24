// Whoever looks at an answer to a contract finds out who was wrong, and can prove it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Witness, audit } from "../src/swarm/audit.ts";
import { WORK, sameBytes } from "../src/swarm/engine.ts";
import { hex } from "../src/swarm/protocol.ts";
import { loadEngine, openSlice, tiny } from "./swarm.mjs";

const session = { network: new Uint8Array(32).fill(7), contract: new Uint8Array(32).fill(8), id: 9n };
const prompt = [1, 403, 407, 261, 378];
const COUNT = 20;
const LAST = prompt.length + COUNT - 2;

const load = async (slice, _model, _options) => {
  for (const section of slice.missing()) await slice.add(section, tiny.pieces(engine, section));
};
const engine = await loadEngine();

/**
 * An answer by devices that share the layers at these `cuts`. `lie` can change a slice before it starts to
 * work, or what its device signs for a position.
 */
async function answer(cuts, { part: liar = -1, cheat, forge } = {}) {
  const parts = [];
  for (const [i, hi] of cuts.slice(1).entries()) {
    const own = await loadEngine();
    const device = own.becomeDevice(new Uint8Array(32).fill(100 + (i % 2)));
    const slice = await openSlice(own, cuts[i], hi);
    if (i === liar && cheat) slice.cheat(cheat);
    parts.push({ lo: cuts[i], hi, own, device, slice });
  }
  let input = Uint32Array.from(prompt);
  const words = [];
  for (let from = 0; words.length < COUNT; ) {
    const next = input.length;
    let rows = input;
    for (const { slice } of parts) rows = slice.run(from, rows, prompt.length - 1);
    words.push(rows.at(-1));
    from += next;
    input = Uint32Array.of(rows.at(-1));
  }
  const signed = parts.map(({ lo, hi, own, device, slice }, i) => {
    const works = slice.works(0, device);
    if (i === liar) forge?.(works);
    const until = 5000;
    const { signature } = own.signWork(session, own.fingerprint(tiny.model), lo, hi, new Uint8Array(32), works, LAST, until);
    const hashes = Array.from({ length: LAST + 1 }, (_, t) => own.digest(works.slice(WORK * t, WORK * t + 96)));
    return { lo, hi, until, device, signature, works: hashes };
  });
  const honest = parts.map(({ slice }) => slice);
  return { posted: { model: tiny.model, session, prompt, words, parts: signed }, honest };
}

/** The contract's own rules, on what a device shows when it is asked. */
function convict(judge, slice) {
  const [{ id, position, claim }] = judge.liars;
  assert.ok(claim.length > 0);
  const lists = slice.opening(position);
  const entry = judge.missing(id, lists);
  const { evidence } = judge.prove(id, lists, entry ? slice.shown(position, entry.layer, entry.place) : undefined);
  return engine.look(session.network, session.contract, evidence);
}

test("a right answer stands, however it is cut", async () => {
  for (const cuts of [[0, 5], [0, 2, 5], [0, 1, 3, 4, 5]]) {
    const { posted } = await answer(cuts);
    assert.equal(await audit(engine, posted, load), null);
  }
});

test("the first device that was wrong is found and can be proven wrong", async () => {
  const cheat = { kind: "nudge", from: 9, layer: 1, place: 6, index: 3 };
  for (const [cuts, part] of [[[0, 5], 0], [[0, 1, 3, 5], 1]]) {
    const { posted, honest } = await answer(cuts, { part, cheat: { ...cheat, layer: cuts[part] + 1 } });
    const judge = await audit(engine, posted, load);
    const [liar, ...others] = judge.liars;
    assert.equal(others.length, 0);
    assert.deepEqual([liar.id, liar.position], [hex(posted.parts[part].device), 9]);
    const verdict = convict(judge, honest[part]);
    assert.equal(verdict.guilty, true);
    assert.equal(verdict.position, 9);
  }
});

test("a word that the model did not say is found, wherever it stands", async () => {
  // This is the lie that wins a dare. All the numbers are right, only one word is another one.
  for (const from of [prompt.length - 1, 12, LAST]) {
    const { posted, honest } = await answer([0, 3, 5], { part: 1, cheat: { kind: "say", from, index: 99 } });
    assert.equal(posted.words[from - prompt.length + 1], 99);
    const judge = await audit(engine, posted, load);
    assert.deepEqual(judge.liars.map(({ position }) => position), [from]);
    const verdict = convict(judge, honest[1]);
    assert.deepEqual([verdict.kind, verdict.guilty], ["next", true]);
  }
});

test("whoever signs work that it cannot show has to explain itself", async () => {
  const garble = (works) => works.fill(1, WORK * 3 + 64, WORK * 3 + 96);
  const { posted } = await answer([0, 2, 5], { part: 1, forge: garble });
  const judge = await audit(engine, posted, load);
  assert.deepEqual(judge.liars.map(({ id, position }) => [id, position]), [[hex(posted.parts[1].device), 3]]);
});

test("anybody can answer for a device that was right, and for nobody else", async () => {
  const cheat = { kind: "nudge", from: 9, layer: 3, place: 6, index: 3 };
  const { posted, honest } = await answer([0, 1, 3, 5], { part: 2, cheat });
  for (const [i, { lo, device, works }] of posted.parts.entries()) {
    const witness = await Witness.open(engine, posted, lo, load);
    for (const position of [0, 8, 9, LAST]) {
      const asked = { device, position, work: works[position] };
      const isRight = i < 2 || position < 9;
      const lists = witness.show(asked);
      const row = witness.show(asked, { layer: lo, place: 5 });
      if (!isRight) assert.deepEqual([lists, row], [null, null]);
      else {
        assert.ok(sameBytes(lists, honest[i].opening(position)));
        assert.ok(sameBytes(row, honest[i].shown(position, lo, 5)));
      }
    }
  }
  await assert.rejects(Witness.open(engine, posted, 2, load), /no such part/);
});
