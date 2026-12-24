// The swarm and its contract together, on a local Stellar network: `node scripts/swarm_network.mjs local`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import * as sdk from "@stellar/stellar-sdk";
import { Asker } from "../src/swarm/asker.ts";
import { Cashier } from "../src/swarm/cashier.ts";
import { claimBytes, join, sameBytes, u32 } from "../src/swarm/engine.ts";
import { guard } from "../src/swarm/guard.ts";
import { Judge } from "../src/swarm/judge.ts";
import { Seat } from "../src/swarm/member.ts";
import { LedgerBoard } from "../src/swarm/chain/board.ts";
import { Pursuit } from "../src/swarm/pursue.ts";
import { readList } from "../src/swarm/protocol.ts";
import { Stakes } from "../src/swarm/stakes.ts";
import { Wages } from "../src/swarm/wages.ts";
import { USDC, alone, copy, gather, network, open, skip, startJudge, timeOf, until } from "./swarm-ledger.mjs";
import { keepWork, loadEngine, meet, meetForger, openSlice, place, reference, tiny } from "./swarm.mjs";

const { tokens, prompt } = reference;
const story = tokens.slice(prompt);
const question = { prompt: tokens.slice(0, prompt), stops: new Set(), most: story.length };

/** Somebody who asks these devices. */
function ask(t, chain, { engine, payer, session, devices }) {
  const seen = { caught: [], unsolved: [] };
  const purse = { engine, payer, session, deposit: Number(USDC), time: timeOf(chain) };
  const asker = new Asker(purse, [{ name: "tiny", model: tiny.model }], {
    out: (_member, _why, found) => found && seen.caught.push(found),
    unsolved: (matter) => seen.unsolved.push(matter),
  });
  t.after(() => asker.close());
  devices.forEach(({ member }) => asker.add(member));
  return { asker, seen };
}

// Each of these mostly waits for the ledger, so they wait together.
describe("the swarm and its contract", { concurrency: true, skip }, () => {
  test("a swarm is paid by the contract, and whoever lies loses its stake", async (t) => {
    const { chain, events } = await open(9n * USDC);
    const all = await gather(t, chain, 3);
    const { engine, devices, session: { id } } = all;
    const keys = devices.map(({ member }) => member.key);
    assert.equal((await chain.device(keys[0])).funds, USDC);
    const { asker, seen } = ask(t, chain, all);

    // An honest answer: one signature pays everybody.
    const { words, payment } = await asker.answer(() => question);
    assert.deepEqual(words, story);
    const { number, totals } = readList(payment.list);
    const paid = await chain.pay(id, number, totals, payment.signature);
    assert.equal(paid.value, payment.total);
    const funds = await Promise.all(keys.map(async (key) => (await chain.device(key)).funds));
    assert.equal(funds.reduce((sum, one) => sum + one, 0n), 3n * USDC + payment.total);
    assert.equal((await chain.session(id)).left, USDC - payment.total);

    // A lie: the contract works the number out itself, and takes everything the liar has.
    const liar = devices[1];
    const before = (await chain.device(liar.member.key)).funds;
    // Nobody does the same work twice, so this has to be another question.
    const other = { prompt: [1, 300, 20, 77], stops: new Set(), most: 30 };
    const onchange = (words) => {
      if (words.length === 10) liar.device.lie("number");
    };
    const answer = await asker.answer(() => ({ ...other, onchange }));
    assert.deepEqual(answer.words, await alone(engine, other));
    assert.equal(seen.caught.length, 1);
    const [{ finder, verdict, evidence }] = seen.caught;
    const { loss } = await chain.prove(finder.key, evidence);
    assert.deepEqual(loss, { burned: before - 2n * (before / 4n), finder: before / 4n, buyer: before / 4n });
    const record = await chain.device(liar.member.key);
    assert.deepEqual([record.caught, record.funds], [true, 0n]);

    // Everybody hears about it, and the numbers are the ones that the devices found.
    const news = (name) => events.filter((event) => event.name === name && event.session === id);
    await until("the news", () => news("caught").length > 0);
    const [{ finding, device, by }] = news("caught");
    assert.ok(sameBytes(device, liar.member.key) && sameBytes(by, finder.key));
    assert.deepEqual([finding.said, finding.right, finding.position], [verdict.said, verdict.right, verdict.position]);
    assert.equal(news("paid").length, 3);
  });

  for (const how of ["stays silent", "shows its work after all", "signed what nobody can open"]) {
    test(`a liar that shows nothing to the others is called by the contract, and ${how}`, async (t) => {
      const { chain, events } = await open(9n * USDC);
      const isForger = how === "signed what nobody can open";
      // It hopes that nobody can use a signature against it if there is nothing behind it.
      const forge = (own) => meetForger((work) => work.fill(9, 64, 96), own);
      const all = await gather(t, chain, 3, (own, i) => (isForger && i === 1 ? forge(own) : meet(own)));
      const { devices } = all;
      const { asker, seen } = ask(t, chain, all);
      const liar = devices[1];
      let work;
      const onchange = (words) => {
        if (words.length !== 5) return;
        liar.device.lie("silent");
        work = keepWork(liar.device);
      };
      const { words } = await asker.answer(() => ({ ...question, onchange }));
      assert.deepEqual(words, story);
      await until("a matter", () => seen.unsolved.length > 0);
      assert.equal(seen.caught.length, 0);

      // Doing the work again shows who was wrong.
      const { engine, load } = await place();
      const [matter] = seen.unsolved;
      const judge = await Judge.open(engine, matter, load);
      const { id, key } = liar.member;
      const [{ claim, position }] = judge.liars;
      assert.deepEqual(judge.liars.map((one) => one.id), [id]);
      if (isForger) assert.equal(position, 0);
      if (how !== "stays silent") {
        const slice = work(matter.lo);
        const explain = async ({ position }, entry) =>
          entry ? slice.shown(position, entry.layer, entry.place) : slice.opening(position);
        const worker = { explain, rest: async () => undefined };
        t.after(guard(chain, { get: (one) => (one === id ? { worker } : undefined) }, startJudge));
      }

      const [finder] = devices;
      const [before, wage] = await Promise.all([key, finder.member.key].map(async (one) => (await chain.device(one)).funds));
      const pursuit = await Pursuit.start(chain, judge, claim);
      const waits = [];
      const { loss, proof } = await pursuit.finish(id, finder.member.key, (at) => waits.push(at - Date.now()));
      const record = await chain.device(key);
      assert.deepEqual([record.caught, record.funds, record.disputes], [true, 0n, 0]);
      const reward = (await chain.device(finder.member.key)).funds - wage;
      if (how !== "shows its work after all") {
        // Otherwise it would pay to accuse a device that has just gone home.
        assert.deepEqual(loss, { burned: before, finder: 0n, buyer: 0n });
        assert.deepEqual([proof, reward, waits.length], [null, 0n, 1]);
        assert.ok(waits[0] > 1000 * (chain.setup.turn - 5) && waits[0] < 3000 * chain.setup.turn);
      } else {
        assert.deepEqual(loss, { burned: before - 2n * (before / 4n), finder: before / 4n, buyer: before / 4n });
        assert.ok(proof.verdict.guilty && proof.row.length > 0);
        assert.equal(reward, before / 4n);
      }
      // Whoever was right gets the bond back.
      const closed = () => events.find((event) => event.name === "closed" && sameBytes(event.device, key));
      await until("the end of the dispute", closed);
      assert.equal(closed().gave_up, false);
    });
  }

  test("an honest device answers every accusation, and gets the bonds of whoever does not go on", async (t) => {
    const { chain, events } = await open(9n * USDC);
    const { engine, payer, session, devices: [{ member, device }] } = await gather(t, chain, 1);
    const { model } = tiny;
    const terms = { engine, session, payer, model, modelId: engine.fingerprint(model), price: () => 1000, time: timeOf(chain) };
    const seat = new Seat(terms, member, 0, 2, () => undefined);
    await seat.ready;
    const into = tokens.map((token) => engine.digest(u32(token)));
    await seat.run(0, Uint32Array.from(tokens), into, 1e6).signed;
    // The page is on its own from here on.
    seat.leave();
    t.after(guard(chain, { get: (one) => (one === member.id ? { worker: device } : undefined) }, startJudge));

    // Somebody accuses it of two positions at once, and asks for two rows: that of a word, and one of a layer.
    const judge = await openSlice(engine, 0, 2);
    judge.run(0, Uint32Array.from(tokens), 1e6);
    const entries = judge.opening(0).length / 32 / 2 - 1.5;
    const claim = (position) => judge.claim(position, claimBytes(seat.statement, seat.hashes.slice(position)));
    const { chain: rival } = await open(2n * USDC);
    const disputes = [];
    for (const [position, layer, entry] of [[40, 0, entries], [7, 1, 3]]) {
      const dispute = await rival.accuse(join(claim(position), model));
      disputes.push({ dispute, position, layer, entry });
    }
    const of = (name, dispute) => events.filter((event) => event.name === name && event.dispute === dispute);
    await Promise.all(
      disputes.map(async ({ dispute, position, layer, entry }) => {
        await until("the lists", () => of("shown", dispute).length === 1);
        await rival.point(dispute, layer, entry);
        await until("the row", () => of("shown", dispute).length === 2);
        const [opening, row] = await chain.shown(dispute);
        assert.deepEqual(new Uint8Array(opening), judge.opening(position));
        assert.deepEqual(new Uint8Array(row), judge.shown(position, layer, entry));
      }),
    );
    judge.close();

    // There is nothing to prove, so the accuser runs out of time. The device's page takes care of the rest.
    await until("the end of the disputes", () => disputes.every(({ dispute }) => of("closed", dispute).length === 1), 90);
    assert.ok(disputes.every(({ dispute }) => of("closed", dispute)[0].gave_up));
    const record = await chain.device(member.key);
    // It gets half of each bond. The other half is destroyed.
    assert.deepEqual([record.caught, record.disputes, record.funds], [false, 0, USDC + chain.setup.bond]);
  });

  test("a device goes home with its stake and all that it earned, also if the person asking stops early", async () => {
    const kept = new Map();
    globalThis.localStorage = { getItem: (key) => kept.get(key) ?? null, setItem: (key, value) => kept.set(key, value) };
    const contracts = await copy(10, 3);
    const [buyer, helper] = await Promise.all([open(2n * USDC, contracts), open(USDC, contracts)]);
    const [payer, one] = await Promise.all([loadEngine(), loadEngine()]);
    const [payerKey, key] = [payer, one].map((engine) => engine.becomeDevice(randomBytes(32)));
    await helper.chain.stake([{ device: key, amount: USDC }]);
    const left = [];
    const sign = async (message) => one.sign(message);
    const wages = new Wages(helper.chain, { me: { key, sign }, worker: { quit: async (id) => left.push(id) } });

    let fund;
    const worker = { tick: async () => undefined, fund: async (...given) => void (fund = given) };
    const cashier = await Cashier.open(buyer.chain, { me: { key: payerKey }, worker });
    await cashier.fund();
    const [session] = fund;
    assert.ok(await wages.isFunded(session, payerKey));
    assert.ok(!(await wages.isFunded(session, key)));
    const pay = (number, total) => {
      const list = payer.payment(session, number, [{ device: key, total }]);
      return { list, signature: payer.sign(list) };
    };
    cashier.keep(pay(1n, 300n));
    assert.ok(await cashier.pay());
    assert.equal(await helper.chain.paid(session.id, key), 300n);

    // The device has a newer list, and the person asking takes the rest of the money back.
    wages.keep(pay(2n, 500n));
    const id = sdk.nativeToScVal(session.id, { type: "u64" });
    await buyer.owner.send(new sdk.Contract(contracts.contract).call("stop", id));
    await until("the device has collected", async () => (await helper.chain.paid(session.id, key)) === 500n);
    assert.ok(!(await wages.isFunded(session, payerKey)));
    assert.deepEqual(left, []);

    const usdc = new sdk.Asset(network.asset.code, network.asset.issuer);
    const { units: before } = await helper.owner.holds(usdc);
    await wages.leave(helper.chain.address);
    await wages.take();
    assert.equal((await helper.chain.device(key)).funds, USDC + 500n, "too early");
    const { leaving_from } = await helper.chain.device(key);
    await until("it is time", () => helper.chain.ledger >= leaving_from);
    await wages.take();
    assert.equal((await helper.owner.holds(usdc)).units, before + USDC + 500n);
    assert.equal((await helper.chain.device(key)).funds, 0n);
  });

  test("the devices of a page answer a contract's question, and share its reward", async (t) => {
    const contracts = await copy(10, 4);
    const { chain, owner, events } = await open(9n * USDC, contracts);
    const all = await gather(t, chain, 3, (own) => meet({ ...own, isOwn: true }));
    const { engine, devices } = all;
    const brain = { name: "tiny", model: tiny.model };
    const purse = { engine, payer: all.payer, session: all.session, deposit: Number(USDC), time: timeOf(chain) };
    const asker = new Asker(purse, [brain]);
    t.after(() => asker.close());
    devices.forEach(({ member }) => asker.add(member, true));
    await asker.ready();

    // A token that does not exist never ends the answer early.
    const task = { prompt: question.prompt, words: story.length, stop: 2 ** 32 - 1 };
    const [reward, stake] = [3_000n, USDC];
    const number = (value, type) => sdk.nativeToScVal(value, { type });
    const asked = await owner.send(
      new sdk.Contract(contracts.contract).call(
        "ask",
        new sdk.Address(owner.address).toScVal(),
        number(engine.fingerprint(tiny.model), "bytes"),
        sdk.xdr.ScVal.scvVec(task.prompt.map((token) => number(token, "u32"))),
        ...[task.words, task.stop].map((count) => number(count, "u32")),
        ...[stake, reward].map((amount) => number(amount, "i128")),
        sdk.xdr.ScVal.scvVoid(),
      ),
    );
    const id = asked.value;
    assert.deepEqual(await chain.question(id), { ...task, reward, stake, reply_to: null });
    assert.equal(await chain.answerTo(id), null);

    const { words, bytes, signers } = await asker.solve(brain, { id, ...task });
    assert.deepEqual(words, story);
    assert.deepEqual(asker.signers(brain).map(String).sort(), signers.map(String).sort());
    // Every slice needs a stake of its own, and a device that did two of them has only one so far.
    await new Stakes(chain, () => undefined).putDown(signers, stake);
    await chain.answer(id, bytes);
    const answer = await chain.answerTo(id);
    assert.deepEqual([answer.tokens, answer.paid, answer.told], [story, false, false]);
    assert.deepEqual(answer.shares.map(({ device }) => String(new Uint8Array(device))), signers.map(String));

    const funds = () => Promise.all(devices.map(async ({ member }) => (await chain.device(member.key)).funds));
    const before = await funds();
    const last = Math.max(...answer.shares.map(({ final_from }) => final_from));
    await assert.rejects(chain.settle(id), { code: 112 }, "others still have time to look at it");
    await until("the answer is final", () => chain.ledger >= last);
    await chain.settle(id);
    assert.equal((await funds()).reduce((sum, one, i) => sum + one - before[i], 0n), reward);
    await until("everybody hears of it", () => events.some(({ name }) => name === "settled"));
    const heard = events.filter((event) => event.question === id).map(({ name }) => name);
    assert.deepEqual(heard, ["asked", "answered", "settled"]);
  });

  test("notes reach others through the ledger", async () => {
    const addresses = [1, 2, 3].map(() => randomBytes(32));
    const listen = (board) => {
      const got = [];
      board.listen(({ to, data }) => {
        const n = addresses.findIndex((address) => sameBytes(address, to));
        if (n >= 0) got.push([n, data[0], data.length]);
      });
      return got;
    };
    const { chain, events } = await open();
    await chain.openCourier();
    const [mine, theirs] = [new LedgerBoard(chain), listen(new LedgerBoard((await open()).chain))];
    await Promise.all(addresses.map((to, n) => mine.say(to, new Uint8Array(1500).fill(n))));
    const all = [0, 1, 2].map((n) => [n, n, 1500]);
    await until("three notes", () => theirs.length === 3);
    assert.deepEqual(theirs, all);
    // They took one transaction, and whoever comes a little later finds them too.
    const heard = () => events.filter(({ name, to }) => name === "said" && addresses.some((one) => sameBytes(one, to)));
    await until("three notes here too", () => heard().length === 3);
    assert.equal(new Set(heard().map(({ hash }) => hash)).size, 1);
    const late = listen(new LedgerBoard((await open()).chain));
    await until("the same notes again", () => late.length === 3);
    assert.deepEqual(late, all);
  });
});
