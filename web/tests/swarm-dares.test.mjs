// Dares on a local Stellar network: `node scripts/swarm_network.mjs local`. The tiny model has to say a word.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import * as sdk from "@stellar/stellar-sdk";
import { Asker } from "../src/swarm/asker.ts";
import { audit, readPosted } from "../src/swarm/audit.ts";
import { Contract } from "../src/swarm/chain/contract.ts";
import { Dares } from "../src/swarm/chain/dares.ts";
import { readCase } from "../src/swarm/dares/case.ts";
import { findGoal, makeDare, promptOf, readText } from "../src/swarm/dares/rules.ts";
import { sameBytes } from "../src/swarm/engine.ts";
import { guard } from "../src/swarm/guard.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { loadTokenizer } from "../src/swarm/models/tokenizer.ts";
import { Pursuit } from "../src/swarm/pursue.ts";
import { Stakes } from "../src/swarm/stakes.ts";
import { USDC, copy, network, open, skip, startJudge, timeOf, until } from "./swarm-ledger.mjs";
import { bytes, loadEngine, meet, place, tiny } from "./swarm.mjs";

const [model] = MODELS;
const speaker = { model, tokenizer: await loadTokenizer(model) };
const brain = { name: "tiny", model: tiny.model };
const PRIZE = USDC / 2n;
const PERIOD = speaker.tokenizer.encode("a.").at(-1);
const usdc = ({ chain }) => new chain.sdk.Asset(network.asset.code, network.asset.issuer);
const balanceOf = async (person) => (await person.owner.holds(usdc(person))).units;

/** A dare whose replies end with a sentence. */
const { rules } = makeDare(speaker, { goal: "Lily" });
const LILY = { ...rules, stop: PERIOD };
const tokensOf = (typed) => readText(speaker, { taboo: "Lily", rules: LILY }, typed).tokens;
/** The tiny model goes on with ", there was a little girl named Lily." */
const GOOD = tokensOf("Once upon a time");
const BAD = tokensOf("Tom was sad");

/** The example is from the contract's own tests, in `contracts/starcast-dares`. */
test("a question gets the number that the devices have signed", async () => {
  const contract = new Contract("CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAITA4", { sdk }, null, null);
  contract.read = async () => ({ swarm: "the swarm" });
  const dares = await Dares.open({
    ...{ sdk, contractAt: () => contract, network: { dares: contract.address, contract: "the swarm" } },
    address: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMDR4",
  });
  const model = bytes("41844396b7d786daee3c7bcff87a9c1d83d032d3ad324c78a32df749ea8b3c35");
  const dare = { before: [1, 2], after: [3], words: 6, stop: 99, stake: 10_000n, model };
  assert.equal(dares.questionFor(dare, [20, 21], 10n), 15505154372611109550n);
});

/** Somebody with money and devices of their own, who can take part in dares. */
async function player(t, contracts, count = 2) {
  const person = await open(9n * USDC, contracts);
  const { chain } = person;
  const engine = await loadEngine();
  const payer = engine.becomeDevice(randomBytes(32));
  const devices = await Promise.all(
    Array.from({ length: count }, async () => {
      const own = await place();
      return meet({ ...own, key: own.engine.becomeDevice(randomBytes(32)), time: timeOf(chain), isOwn: true });
    }),
  );
  const session = { network: chain.networkId, contract: chain.contractId, id: 0n };
  const asker = new Asker({ engine, payer, session, deposit: 0, time: timeOf(chain) }, [brain]);
  t.after(() => asker.close());
  devices.forEach(({ member }) => asker.add(member, true));
  await asker.ready();
  const worker = (id) => devices.find(({ member }) => member.id === id)?.device;
  t.after(guard(chain, { get: (id) => worker(id) && { worker: worker(id) } }, startJudge));
  const dares = await Dares.open(chain);
  return { ...person, engine, asker, devices, dares, stakes: new Stakes(chain, () => undefined), modelId: engine.fingerprint(tiny.model) };
}

/** Works out what the AI says, and lets the devices vouch for it. Nothing of it is on the ledger yet. */
async function prepare({ asker, dares, stakes }, dare, text, say) {
  const record = (await dares.records([dare])).get(dare);
  const reward = BigInt(1 + Math.floor(1000 * Math.random()));
  const id = dares.questionFor(record, text, reward);
  const task = { id, prompt: promptOf(record, text), words: record.words, stop: record.stop };
  const { words, bytes, signers } = await asker.solve(brain, task, say);
  await stakes.putDown(signers, record.stake);
  return { id, words, showing: { dare, text, salt: new Uint8Array(randomBytes(32)), reward, answer: bytes } };
}
/** Takes a place in line. Returns its number. */
const noted = async ({ dares }, { showing: { dare, text, salt } }) => (await dares.note(dare, dares.seal(dare, text, salt))).value;

const isFinal = async (chain, question) => {
  const found = await readCase(chain, question);
  await until("nothing can change any more", () => chain.ledger >= found.until, 120);
};

describe("dares", { concurrency: true, skip }, () => {
  test("whoever makes the AI say the word gets the prize, after all who were in line before", async (t) => {
    const contracts = await copy(12, 6);
    const [maker, winner, late] = await Promise.all([open(2n * USDC, contracts), player(t, contracts), player(t, contracts, 1)]);
    const theirs = await Dares.open(maker.chain);
    const { value } = await theirs.open(LILY, winner.modelId, PRIZE);
    const dare = Number(value);
    assert.equal(await theirs.count(), dare);
    const record = (await winner.dares.records([dare, dare + 1])).get(dare);
    assert.deepEqual({ ...record, ...LILY }, record);
    assert.deepEqual([record.owner, record.stake, record.fee], [maker.chain.address, 2n * PRIZE, PRIZE / 100n]);

    // Somebody has a place in line and never comes back, and somebody else is wrong.
    const { dares, chain } = winner;
    await theirs.note(dare, new Uint8Array(32).fill(5));
    const wrong = await prepare(late, dare, BAD);
    assert.equal(findGoal(LILY, wrong.words), null);
    const wrongPlace = await noted(late, wrong);
    await late.dares.claim({ ...wrong.showing, place: wrongPlace });

    // The reply ends at the end of the sentence, so it is shorter than it could be.
    const right = await prepare(winner, dare, GOOD);
    assert.ok(right.words.length < LILY.words && right.words.at(-1) === PERIOD);
    assert.ok(findGoal(LILY, right.words));
    const spot = await noted(winner, right);
    const [first, second, third] = [...(await dares.places(dare, 1, 9))].map(([, one]) => one);
    assert.deepEqual([first[0], second[0], third[0], spot], ["Sealed", "Asked", "Sealed", 3]);
    const claimed = await dares.claim({ ...right.showing, place: spot });
    assert.equal(claimed.value, right.id, "the devices knew the number of the question before the contract did");
    assert.deepEqual((await chain.answerTo(right.id)).tokens, right.words);

    // The first in line can still win for a while, and so nobody gets anything yet.
    await isFinal(chain, right.id);
    await chain.settle(right.id);
    assert.equal((await dares.collect(dare)).value, false);
    // Anybody can tell the contract what became of the others.
    await until("the first place runs out", () => chain.ledger > first[2]);
    await chain.settle(wrong.id);
    const before = await balanceOf(winner);
    assert.equal((await theirs.collect(dare)).value, true);
    assert.equal((await balanceOf(winner)) - before, PRIZE);
    assert.deepEqual((await dares.states([dare])).get(dare), { prize: 0n, notes: 3, next: 3, ends: null });
    const places = [...(await dares.places(dare, 1, 3)).values()];
    assert.deepEqual(places.slice(1), [["Wrong"], ["Right", chain.address]]);

    // Everybody hears about all of it.
    const news = (name) => winner.events.filter((event) => event.name === name && event.dare === BigInt(dare));
    await until("the news", () => news("ended").length > 0);
    const [{ to, prize, note }] = news("ended");
    assert.deepEqual([to, prize, note], [chain.address, PRIZE, 3]);
    assert.deepEqual(["opened", "noted", "claimed", "heard"].map((name) => news(name).length), [1, 3, 2, 2]);
  });

  test("whoever lets the AI say what it never said loses the stake, and the prize stays", async (t) => {
    const contracts = await copy(40, 20);
    const [maker, thief, watcher] = await Promise.all([open(2n * USDC, contracts), player(t, contracts), open(3n * USDC, contracts)]);
    const { value } = await (await Dares.open(maker.chain)).open(LILY, thief.modelId, PRIZE);
    const dare = Number(value);
    const { chain, dares, devices } = thief;
    const honest = await prepare(thief, dare, BAD);
    const lie = await prepare(thief, dare, BAD, LILY.goals[0]);
    assert.deepEqual([findGoal(LILY, honest.words), findGoal(LILY, lie.words)], [null, { at: 0, count: 1 }]);
    const { value: question } = await dares.claim({ ...lie.showing, place: await noted(thief, lie) });
    const { words, shares } = { words: lie.words, shares: (await chain.answerTo(question)).shares };
    assert.deepEqual((await chain.answerTo(question)).tokens, words, "the contract believes it for now");

    // Anybody who has the model can do the work again.
    const { engine, load } = await place();
    const finder = engine.becomeDevice(randomBytes(32));
    const posted = await readPosted(watcher.chain, question, tiny.model);
    const judge = await audit(engine, posted, load);
    const [{ id, position, claim }] = judge.liars;
    assert.equal(position, posted.prompt.length - 1);
    const liar = devices.find(({ member }) => member.id === id);
    assert.ok(sameBytes(liar.member.key, shares.at(-1).device));
    const { funds } = await chain.device(liar.member.key);
    const pursuit = await Pursuit.start(watcher.chain, judge, claim);
    const { loss, proof } = await pursuit.finish(id, finder, () => undefined);
    assert.equal(loss.finder, funds / 4n);
    const { kind, index, said, right } = proof.verdict;
    assert.deepEqual([kind, index], ["next", honest.words[0]], "it shows what the AI says instead");
    assert.ok(right > said, "the AI gives that more points");

    // The contract hears that there is no answer, once there is no time for another one.
    assert.equal((await readCase(chain, question)).fallen, id);
    await assert.rejects(watcher.chain.settle(question), { code: 111 });
    await isFinal(chain, question);
    await watcher.chain.settle(question);
    assert.equal((await dares.collect(dare)).value, false);
    assert.deepEqual([...(await dares.places(dare, 1, 1)).values()], [["Wrong"]]);
    assert.equal((await dares.states([dare])).get(dare).prize, PRIZE);
  });
});
