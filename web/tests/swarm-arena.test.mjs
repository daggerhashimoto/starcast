// Dares as people see them in the page, on a local Stellar network: `node scripts/swarm_network.mjs local`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { Dares } from "../src/swarm/chain/dares.ts";
import { Arena } from "../src/swarm/dares/arena.ts";
import { makeDare } from "../src/swarm/dares/rules.ts";
import { Desk } from "../src/swarm/desk.ts";
import { Device } from "../src/swarm/device.ts";
import { join } from "../src/swarm/engine.ts";
import { guard } from "../src/swarm/guard.ts";
import { MODELS } from "../src/swarm/models/catalog.ts";
import { loadTokenizer } from "../src/swarm/models/tokenizer.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { Stakes } from "../src/swarm/stakes.ts";
import { createSwarm } from "../src/swarm/state.ts";
import { USDC, copy, network, open, skip, startJudge, timeOf, until } from "./swarm-ledger.mjs";
import { bytes, hex, loadEngine, place, tiny } from "./swarm.mjs";

// On the page, the tiny model only tells tales.
const TINY = { ...MODELS[0], job: "answers" };
const PRIZE = USDC / 2n;
/** The tiny model goes on with "there was a little girl named Lily." */
const GOOD = "Once upon a time";
const BAD = "Tom was sad";

// Every page of a test has a memory of its own.
const memories = new Map();
globalThis.localStorage = {
  getItem: (key) => memories.get(key) ?? null,
  setItem: (key, value) => void memories.set(key, value),
};

/** What a browser remembers: the keys of the two accounts, and those of the devices. */
const secretsFor = (devices) => ({ accounts: [randomBytes(32), randomBytes(32)], devices: Array.from({ length: devices }, () => randomBytes(32)) });

/**
 * Somebody who has the page open: with devices, money, and all that has to do with dares. Whoever does not
 * watch leaves it to others to look at claims.
 */
async function visit(t, contracts, secrets = secretsFor(2), isWatching = true) {
  const person = await open(9n * USDC, contracts, secrets.accounts);
  const { chain } = person;
  const swarm = createSwarm();
  swarm.actions = {};
  const engine = await loadEngine();
  const payer = engine.becomeDevice(randomBytes(32));
  const session = { network: chain.networkId, contract: chain.contractId, id: 0n };
  const replace = (list, items) => items.reduce((all, item) => [...all.filter((one) => one.id !== item.id), item], list);
  const desk = new Desk(engine, payer, { session, deposit: 0, time: timeOf(chain) }, {
    tell: ({ turns, catches: _, flashes: __, ...rest }) => swarm.set({ ...rest, turns: replace(swarm.state.turns, turns) }),
    prove: () => undefined,
    pursue: () => undefined,
    keep: () => undefined,
  });
  t.after(() => desk.close());
  desk.learn(TINY);
  const devices = await Promise.all(
    secrets.devices.map(async (seed) => {
      const own = await place();
      const key = own.engine.becomeDevice(seed);
      const worker = new Device({ ...own, key, time: timeOf(chain) });
      const { port1, port2 } = new MessageChannel();
      worker.serve(new LocalPort(port1), true);
      await desk.join(port2, key, true);
      return { id: hex(key), me: { key }, worker };
    }),
  );
  const stakes = new Stakes(chain, () => undefined);
  t.after(guard(chain, { get: (id) => devices.find((one) => one.id === id) }, startJudge));
  /** All steps of the newest claim of this page. */
  const steps = [];
  swarm.watch(() => {
    const step = swarm.state.claims.filter(({ mine }) => mine).at(-1)?.step;
    if (step && steps.at(-1) !== step) steps.push(step);
  });
  /** How many judges remember some work at the moment, and the most that there were. */
  const judges = { now: 0, most: 0 };
  const judge = () => {
    judges.most = Math.max(judges.most, ++judges.now);
    const { worker } = startJudge();
    return { worker, end: () => void judges.now-- };
  };
  const arena = await Arena.open({ swarm, chain, stakes, desk, devices: () => devices, judge, canCheck: () => isWatching });
  chain.onledger = () => arena.tick();
  Object.assign(swarm.actions, arena.actions);
  /** Closes the page. Nothing in it goes on after that. */
  const leave = () => void (chain.sleep = () => new Promise(() => undefined));
  return { ...person, swarm, desk, devices, judges, steps, leave };
}

/** Writes something in a dare, and waits for what the AI says. */
async function say({ desk, swarm }, dare, text) {
  await until("the dare", () => swarm.state.dares?.some(({ id }) => id === dare));
  swarm.actions.play(dare);
  await desk.ask(text);
  // The page hears of it a moment later.
  await until("the answer", () => ["done", "failed"].includes(swarm.state.turns.at(-1)?.step));
  const turn = swarm.state.turns.at(-1);
  assert.equal(turn.step, "done", turn.problem);
  assert.equal(turn.dare, dare);
  return turn;
}

const claimOf = ({ swarm }, mine) => swarm.state.claims.findLast((claim) => claim.mine === mine);
const dareOf = ({ swarm }, id) => swarm.state.dares.find((dare) => dare.id === id);
const usdc = ({ chain }) => new chain.sdk.Asset(network.asset.code, network.asset.issuer);
const balanceOf = async (person) => (await person.owner.holds(usdc(person))).units;

/** Puts up "make it say Lily", and returns its number. */
async function putUp(contracts) {
  const { chain } = await open(USDC, contracts);
  const { rules } = makeDare({ model: TINY, tokenizer: await loadTokenizer(TINY) }, { goal: "Lily" });
  const dares = await Dares.open(chain);
  return Number((await dares.open(rules, bytes(TINY.id), PRIZE)).value);
}

describe("the arena", { concurrency: true, skip }, () => {
  test("a player wins, and another page has worked it out again before", async (t) => {
    const contracts = await copy(20, 10);
    const [player, witness] = await Promise.all([visit(t, contracts), visit(t, contracts, secretsFor(1)), putUp(contracts)]);
    const turn = await say(player, 1, GOOD);
    const { hit, words } = turn;
    assert.match(words.slice(hit.word, hit.word + hit.count).join(""), /^ ?Lily$/);
    const dare = dareOf(witness, 1);
    assert.deepEqual([dare.goal, dare.taboo, dare.by, dare.step], ["Lily", "Lily", "stranger", "open"]);
    assert.deepEqual([dare.prize, dare.stake, dare.fee], [Number(PRIZE), 2 * Number(PRIZE), Number(PRIZE) / 100]);

    player.swarm.actions.claim(turn.id);
    await until("the other page sees it", () => claimOf(witness, false)?.step === "checking", 60);
    const { text, reply, from, until: end } = claimOf(witness, false);
    assert.equal(text, GOOD);
    assert.equal(reply, words.join("").trim());
    assert.ok(from <= Date.now() && end > Date.now(), `from ${from - Date.now()} to ${end - Date.now()}`);
    await until("the other page has worked it out", () => claimOf(witness, false)?.checked === "right", 60);
    const before = await balanceOf(player);
    await until("the prize", () => claimOf(player, true).step === "won", 90);
    assert.equal((await balanceOf(player)) - before, PRIZE);
    assert.deepEqual(player.steps, ["signing", "sealing", "asking", "checking", "paying", "won"]);
    await until("everybody knows", () => dareOf(witness, 1).step === "won" && !claimOf(witness, false));
    assert.equal(claimOf(player, true).turn, turn.id);
  });

  test("a player who has the devices lie loses their stake, and everybody sees which word gave them away", async (t) => {
    const contracts = await copy(40, 20);
    const [player, witness] = await Promise.all([visit(t, contracts), visit(t, contracts), putUp(contracts)]);
    const turn = await say(player, 1, BAD);
    assert.equal(turn.hit, null);
    player.swarm.actions.claim(turn.id, true);
    await until("the other page has worked it out", () => claimOf(witness, false)?.checked === "wrong", 90);
    assert.match(claimOf(witness, false).reply, /^Lily/);
    await until("the other page has the verdict", () => claimOf(witness, false)?.objection?.step === "proven", 90);
    const { objection, step } = claimOf(witness, false);
    assert.equal(step, "wrong");
    assert.deepEqual([objection.said, objection.right], ["Lily", turn.words[0].trim()]);
    assert.ok(objection.lost >= 2 * Number(PRIZE), `${objection.lost} units`);

    await until("the player knows it, too", () => claimOf(player, true).step === "wrong");
    const { isLie, objection: own, signers } = claimOf(player, true);
    assert.ok(isLie && signers.includes(own.device) && own.step === "proven");
    // A quarter of it belongs to a device of the page that noticed.
    const { funds } = await witness.chain.device(witness.devices[0].me.key);
    assert.equal(Number(funds), objection.lost / 4);
    await until("the place in line is gone", () => !claimOf(witness, false), 90);
    assert.deepEqual([dareOf(witness, 1).step, dareOf(witness, 1).prize], ["open", Number(PRIZE)]);
  });

  test("a friend of a liar who objects all the time and never goes on cannot save the lie", async (t) => {
    const contracts = await copy(40, 10);
    const visits = [visit(t, contracts, secretsFor(2), false), visit(t, contracts)];
    const [player, witness, friend] = await Promise.all([...visits, open(20n * USDC, contracts), putUp(contracts)]);
    const turn = await say(player, 1, BAD);
    player.swarm.actions.claim(turn.id, true);
    await until("it is public", () => player.steps.includes("checking"), 60);
    const [, , question] = (await (await Dares.open(friend.chain)).places(1, 1, 1)).get(1);
    const claim = join(await friend.chain.signed(question, 0), tiny.model);
    let objections = 0;
    const object = () => friend.chain.accuse(claim).then(() => objections++, () => undefined);
    friend.chain.watch(({ name }) => name === "closed" && void object());
    await object();

    await until("the page has worked it out", () => claimOf(witness, false)?.checked === "wrong", 60);
    // The device always answers, so only a proof can bring it down.
    await until("the lie is proven", () => claimOf(witness, false)?.objection?.step === "proven", 120);
    assert.ok(objections > 0);
    await until("the place in line is gone", () => !claimOf(witness, false), 90);
    assert.deepEqual([dareOf(witness, 1).step, dareOf(witness, 1).prize], ["open", Number(PRIZE)]);
  });

  test("a page goes after three liars at once, and has the memory for two", async (t) => {
    const contracts = await copy(60, 20);
    const count = 3;
    for (let i = 0; i < count; i++) await putUp(contracts);
    const [witness, ...players] = await Promise.all(Array.from({ length: 1 + count }, () => visit(t, contracts)));
    await Promise.all(
      players.map(async (player, i) => {
        const turn = await say(player, i + 1, BAD);
        player.swarm.actions.claim(turn.id, true);
        await until("it is public", () => player.steps.includes("checking"), 60);
        player.leave();
      }),
    );
    const fallen = () => witness.swarm.state.claims.filter(({ objection }) => ["proven", "silent"].includes(objection?.step));
    await until("all devices have lost their stakes", () => fallen().length === count, 150);
    assert.equal(witness.judges.most, 2);
    await until("all is forgotten", () => witness.judges.now === 0);
    await until("the places in line are gone", () => witness.swarm.state.claims.length === 0, 90);
    assert.ok(witness.swarm.state.dares.every(({ prize, step }) => step === "open" && prize === Number(PRIZE)));
  });

  test("a claim goes on after the page was loaded again, and its devices still answer for it", async (t) => {
    const contracts = await copy(40, 20);
    const secrets = secretsFor(2);
    const [before, rival] = await Promise.all([visit(t, contracts, secrets), open(2n * USDC, contracts), putUp(contracts)]);
    const turn = await say(before, 1, GOOD);
    before.swarm.actions.claim(turn.id);
    await until("it is public", () => before.steps.includes("checking"), 60);
    before.leave();

    // Somebody accuses an honest device while nobody is there.
    const places = await (await Dares.open(rival.chain)).places(1, 1, 1);
    const [, , question] = places.get(1);
    await rival.chain.accuse(join(await rival.chain.signed(question, 0), tiny.model));
    const after = await visit(t, contracts, secrets);
    await until("the device shows its work", () => rival.events.some(({ name }) => name === "shown"), 60);
    await until("the page sees the objection", () => claimOf(after, true).objection?.step === "asking");
    await until("it is dropped", () => claimOf(after, true).objection.step === "dropped", 60);
    await until("the prize", () => claimOf(after, true).step === "won", 60);
    assert.deepEqual(after.steps, ["checking", "paying", "won"]);
    assert.equal(claimOf(after, true).turn, null);
  });

  test("a page that is closed gets its prize from the others, and hears of it when it comes back", async (t) => {
    const contracts = await copy(20, 10);
    const secrets = secretsFor(2);
    const [player, witness] = await Promise.all([visit(t, contracts, secrets), visit(t, contracts, secretsFor(1)), putUp(contracts)]);
    const turn = await say(player, 1, GOOD);
    player.swarm.actions.claim(turn.id);
    await until("it is public", () => player.steps.includes("checking"), 60);
    player.leave();
    const before = await balanceOf(player);
    await until("the prize is gone", () => dareOf(witness, 1)?.step === "won", 90);
    assert.equal((await balanceOf(player)) - before, PRIZE);

    const back = await visit(t, contracts, secrets);
    await until("it knows that it has won", () => claimOf(back, true)?.step === "won", 30);
    assert.equal(dareOf(back, 1).step, "won");
    assert.equal(claimOf(back, true).text, GOOD);
  });
});
