// The compiled engine gives the same results as the reference, and catches a device that does not.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Refused, WORK, accusation, claimBytes, join, judged, sameBytes, u32 } from "../src/swarm/engine.ts";
import { bytes, compare, hex, loadEngine, openSlice, reference, tiny } from "./swarm.mjs";

const session = { network: new Uint8Array(32).fill(1), contract: new Uint8Array(32).fill(2), id: 7n };
const tokens = Uint32Array.from(reference.tokens);

test("the compiled engine matches the reference bit for bit", async () => {
  const engine = await loadEngine();
  assert.equal(hex(engine.fingerprint(tiny.model)), reference.model);
  for (const batch of [1, 7, tokens.length]) await compare(engine, tiny, reference, batch);
});

test("a liar is found, and the evidence stands on its own", async () => {
  const [liar, checker, asker] = await Promise.all([loadEngine(), loadEngine(), loadEngine()]);
  const device = liar.becomeDevice(new Uint8Array(32).fill(5));
  const model = asker.fingerprint(tiny.model);
  const [bad, good] = [await openSlice(liar, 0, 5), await openSlice(checker, 0, 5)];
  bad.cheat({ kind: "nudge", from: 9, layer: 3, place: 20, index: 4 });
  bad.run(0, tokens.slice(0, 12));
  good.run(0, tokens.slice(0, 12));

  // The asker follows the signatures in two steps and keeps the work hashes.
  const works = bad.works(0, device);
  const parts = [works.slice(0, 5 * WORK), works.slice(5 * WORK)];
  const signed = [liar.signWork(session, model, 0, 5, new Uint8Array(32), parts[0], 4, 900)];
  signed.push(liar.signWork(session, model, 0, 5, signed[0].chains.at(-1), parts[1], 11, 900));
  const [early, late] = [4, 11].map((t, i) => ({ session, t, until: 900, device, signature: signed[i].signature }));
  const first = asker.follow(early, model, 0, 5, new Uint8Array(32), parts[0]);
  const last = asker.follow(late, model, 0, 5, first.chains.at(-1), parts[1]);
  assert.deepEqual(last.chains, signed[1].chains);
  const hashes = [...first.hashes, ...last.hashes];
  assert.throws(() => asker.follow(late, model, 0, 5, first.chains.at(-1), parts[1].slice(WORK)), Refused);

  // Whoever did the same work knows what this device should have signed.
  const right = good.works(0, device);
  const wrong = hashes.findIndex((hash, t) => !sameBytes(hash, asker.digest(right.slice(WORK * t, WORK * t + 96))));
  assert.equal(wrong, 9);
  const opening = bad.opening(wrong);
  const difference = good.difference(wrong, opening);
  assert.deepEqual(difference, { kind: "entry", layer: 3, place: 20 });
  const from = hashes.slice(wrong);
  assert.throws(() => good.accuse(wrong, accusation(late, from, opening)), Refused, "the row has to be shown first");

  const shown = bad.shown(wrong, difference.layer, difference.place);
  const { verdict, evidence } = judged(good.accuse(wrong, accusation(late, from, opening, shown)));
  assert.deepEqual([verdict.guilty, verdict.kind, verdict.position, verdict.layer, verdict.place, verdict.index], [true, "number", 9, 3, 20, 4]);
  assert.notEqual(verdict.said, verdict.right);
  assert.deepEqual(verdict.device, device);
  assert.deepEqual(asker.look(session.network, session.contract, evidence), verdict);
  assert.throws(() => asker.look(session.contract, session.network, evidence), Refused, "signed for another contract");
  const blameless = accusation(late, hashes.slice(4), bad.opening(4));
  assert.throws(() => good.accuse(4, blameless), Refused, "position 4 was right");
});

test("any number of an honest device can be confirmed", async () => {
  const engine = await loadEngine();
  const device = engine.becomeDevice(new Uint8Array(32).fill(6));
  const slice = await openSlice(engine, 0, 5);
  slice.run(0, tokens.slice(0, 6));
  const [works, model, before] = [slice.works(0, device), engine.fingerprint(tiny.model), new Uint8Array(32)];
  const { signature } = engine.signWork(session, model, 0, 5, before, works, 5, 900);
  const statement = { session, t: 5, until: 900, device, signature };
  const { hashes } = engine.follow(statement, model, 0, 5, before, works);
  const { verdict, evidence } = judged(slice.askAbout(2, 1, 4, 3, claimBytes(statement, hashes.slice(2))));
  assert.equal(verdict.guilty, false);
  assert.equal(verdict.said, verdict.right);
  assert.deepEqual(engine.look(session.network, session.contract, evidence), verdict);
});

test("broken parts of a model are refused", async () => {
  const engine = await loadEngine();
  const slice = engine.open(tiny.model, 0, 5);
  const [piece] = tiny.pieces(engine, 4);
  const bent = Uint8Array.from(piece);
  bent[1000] ^= 1;
  await assert.rejects(slice.add(4, [bent]), /fingerprint/);
  await assert.rejects(slice.add(4, [piece.subarray(1)]), /wrong length/);
  await assert.rejects(slice.add(4, [piece, piece]), /wrong length/);
  assert.throws(() => slice.run(0, tokens.slice(0, 1)), Refused, "nothing runs before every part is there");
  await slice.add(4, [piece.subarray(0, 100), piece.subarray(100)]);
  assert.ok(!slice.missing().includes(4));
  assert.throws(() => engine.open(tiny.model, 3, 3), Refused);
  assert.throws(() => engine.open(tiny.model.subarray(1), 0, 5), Refused);
});

test("a section that is kept outside of the engine is checked as well", async () => {
  const engine = await loadEngine();
  const count = (tiny.model.length - 36) / 32;
  const check = (section, ...pieces) => {
    const checker = engine.checker(tiny.model, section);
    for (const piece of pieces) checker.take(piece);
    checker.end();
  };
  for (let section = 0; section < count; section++) {
    const whole = join(...tiny.pieces(engine, section));
    check(section, whole);
    check(section, whole.subarray(0, 1), whole.subarray(1, 1000), whole.subarray(1000));
    const bent = Uint8Array.from(whole);
    bent[whole.length >> 1] ^= 1;
    const wrong = [bent, whole.subarray(1), whole.subarray(0, -1), join(whole, whole.subarray(0, 1)), new Uint8Array()];
    for (const [i, bytes] of wrong.entries()) assert.throws(() => check(section, bytes), Refused, `${section}, ${i}`);
  }
  assert.throws(() => check(count, new Uint8Array()), Refused);
});

test("what a stranger asks for takes no memory before it makes sense", async () => {
  const engine = await loadEngine();
  // The largest shape that the rules allow. Its conversation would take 32 GB.
  const largest = join(u32(16384, 128, 32, 32, 512, 24575, 2 ** 20, 4096, 2 ** 18), new Uint8Array(32 * 132));
  for (let i = 0; i < 500; i++) {
    engine.open(largest, 0, 128);
    engine.open(tiny.model, 0, 5);
  }
  const slice = await openSlice(engine, 0, 2);
  assert.throws(() => slice.run(0, new Uint32Array(5e6)), Refused);
  assert.throws(() => slice.run(1, tokens.slice(0, 1)), Refused, "a gap");
  assert.ok(engine.memory < 100e6, `${engine.memory} bytes`);
  assert.equal(slice.run(0, tokens.slice(0, 1024)).length, 64 * Math.min(tokens.length, 1024));
});

test("a device looks as fast as it is, however busy the computer is", async (t) => {
  const engine = await loadEngine();
  // One browser tells tenths of a ms, another one only whole ones. Every third run is held up by something else.
  for (const grain of [0.1, 1]) {
    let [clock, runs] = [0, 0];
    t.mock.method(performance, "now", () => grain * Math.floor((clock += 0.001) / grain));
    engine.call = () => (clock += runs++ % 3 === 0 ? 12.4 : 2.7);
    const right = 2 ** 24 / 1000 / 2.7 / 2;
    const speed = engine.speed();
    assert.ok(speed > 0.8 * right && speed < 1.2 * right, `${speed} instead of ${right} if the clock tells ${grain} ms`);
    assert.ok(runs >= 2 && clock < 60, `${runs} runs in ${clock} ms`);
  }
});

test("one signature pays every device", async () => {
  const engine = await loadEngine();
  const key = engine.becomeDevice(new Uint8Array(32).fill(8));
  const totals = [{ device: bytes("11".repeat(32)), total: 5n }, { device: bytes("22".repeat(32)), total: 2n ** 70n }];
  const message = engine.payment(session, 3n, totals);
  const signature = engine.sign(message);
  assert.ok(engine.isSigned(key, message, signature));
  assert.ok(!engine.isSigned(key, engine.payment(session, 4n, totals), signature));
  assert.equal(hex(message.slice(-16)), "00000000000000004000000000000000");
  assert.equal(hex(engine.digest(join(u32(1), u32(2)))), hex(engine.digest(bytes("0100000002000000"))));
});

test("slices in one engine share the weights they both need", async () => {
  const engine = await loadEngine();
  await openSlice(engine, 0, 3);
  assert.deepEqual(engine.open(tiny.model, 1, 3).missing(), []);
  assert.deepEqual(engine.open(tiny.model, 2, 4).missing(), [7]);
});
