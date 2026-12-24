// People with accounts of their own on a local Stellar network: `node scripts/swarm_network.mjs local`.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after } from "node:test";
import * as sdk from "@stellar/stellar-sdk";
import { Witness, audit } from "../src/swarm/audit.ts";
import { Chain } from "../src/swarm/chain/chain.ts";
import { Sender } from "../src/swarm/chain/sender.ts";
import { sameBytes } from "../src/swarm/engine.ts";
import { loadEngine, meet, openSlice, place, tiny } from "./swarm.mjs";

export const USDC = 10_000_000n;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settings() {
  const network = JSON.parse(readFileSync(new URL("../../target/swarm-local.json", import.meta.url), "utf8"));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" });
  await fetch(network.rpc, { method: "POST", body, headers: { "content-type": "application/json" } });
  return network;
}
export const network = await settings().catch(() => null);
/** Why tests that need the network do not run. */
export const skip = network === null && "there is no local network";

const chains = [];
after(() => chains.forEach((chain) => chain.close()));
/**
 * Somebody with accounts of their own, and all that they hear. `copy` has the contracts, if not the usual ones.
 * With the same `seeds`, it is the same person again.
 */
export async function open(money = 0n, contracts = {}, seeds = [randomBytes(32), randomBytes(32)]) {
  const [seed, courier] = seeds;
  const chain = await Chain.open({ ...network, ...contracts }, { owner: seed, courier, sleep });
  chains.push(chain);
  const events = [];
  chain.watch((event) => events.push(event));
  if (money > 0n) await Promise.all([chain.stock(money), chain.openCourier()]);
  const server = new sdk.rpc.Server(network.rpc, { allowHttp: true });
  const owner = new Sender({ sdk, server, passphrase: network.passphrase, now: () => chain.now(), sleep }, seed);
  return { chain, events, owner, server };
}

/** Another copy of both contracts, in which everything goes quickly. */
export async function copy(window, turn) {
  const { chain, owner, server } = await open(USDC);
  const { Address, Operation, hash, nativeToScVal } = sdk;
  const address = (one) => new Address(one).toScVal();
  const create = async (original, ...constructorArgs) => {
    const wasmHash = hash(await server.getContractWasmByContractId(original));
    const terms = { address: new Address(owner.address), wasmHash, salt: randomBytes(32), constructorArgs };
    return (await owner.send(Operation.createCustomContract(terms))).value;
  };
  const times = [window, turn].map((ledgers) => nativeToScVal(ledgers, { type: "u32" }));
  const bond = nativeToScVal(chain.setup.bond, { type: "i128" });
  const contract = await create(network.contract, address(chain.setup.token), ...times, bond);
  return { contract, dares: await create(network.dares, address(contract)) };
}
export const until = async (what, isTrue, seconds = 30) => {
  for (let i = 0; !(await isTrue()); i++) {
    if (i > 10 * seconds) throw new Error(`Never happened: ${what}`);
    await sleep(100);
  }
};

/** Somebody who does work again that is behind an answer to a contract, like `startJudge` of a page. */
export function startJudge() {
  const bench = place();
  let judge = null;
  let witness = null;
  const worker = {
    async audit(posted) {
      const { engine, load } = await bench;
      judge = await audit(engine, posted, load);
      return judge?.liars[0] ?? null;
    },
    missing: async (...given) => judge.missing(...given),
    prove: async (...given) => judge.prove(...given),
    async defend(posted, lo) {
      const { engine, load } = await bench;
      witness = await Witness.open(engine, posted, lo, load);
    },
    show: async (...asked) => witness.show(...asked),
  };
  return { worker, end: () => undefined };
}

export const timeOf = (chain) => ({ ledger: () => chain.ledger, window: chain.setup.window, turn: chain.setup.turn });
/**
 * Devices with a stake of 1 USDC each, and a session with as much for somebody who asks. `bring` starts a
 * device from what it needs and its number.
 */
export async function gather(t, chain, count, bring = (own) => meet(own)) {
  const engine = await loadEngine();
  const payer = engine.becomeDevice(randomBytes(32));
  const isFunded = async (session, key) => {
    const found = await chain.session(session.id);
    return found !== null && sameBytes(found.key, key) && found.refund_from === null;
  };
  const start = async (_, i) => {
    const own = await place();
    const key = own.engine.becomeDevice(randomBytes(32));
    return bring({ ...own, key, time: timeOf(chain), isFunded }, i);
  };
  const devices = await Promise.all(Array.from({ length: count }, start));
  t.after(() => devices.forEach(({ member }) => member.port.close()));
  const id = await chain.start(payer, USDC);
  await chain.stake(devices.map(({ member }) => ({ device: member.key, amount: USDC })));
  const session = { network: chain.networkId, contract: chain.contractId, id };
  return { engine, payer, session, devices };
}

/** The right answer, worked out by one engine that has the whole model. */
export async function alone(engine, { prompt, most }) {
  const slice = await openSlice(engine, 0, tiny.layers);
  const words = [...slice.run(0, Uint32Array.from(prompt), prompt.length - 1)];
  while (words.length < most) words.push(...slice.run(prompt.length + words.length - 1, Uint32Array.of(words.at(-1))));
  slice.close();
  return words;
}
