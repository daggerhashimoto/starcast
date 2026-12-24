// What a device has goes to an address of its owner, on a local Stellar network: `node scripts/swarm_network.mjs local`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";
import * as sdk from "@stellar/stellar-sdk";
import { Chain } from "../src/swarm/chain/chain.ts";
import { Sender, holdings } from "../src/swarm/chain/sender.ts";
import { STAKE } from "../src/swarm/stakes.ts";
import { Wages } from "../src/swarm/wages.ts";
import { loadEngine } from "./swarm.mjs";

const { Asset, Keypair, Operation, StrKey } = sdk;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settings() {
  const network = JSON.parse(readFileSync(new URL("../../target/swarm-local.json", import.meta.url), "utf8"));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" });
  await fetch(network.rpc, { method: "POST", body, headers: { "content-type": "application/json" } });
  return network;
}
const network = await settings().catch(() => null);
const skip = network === null && "there is no local network";

globalThis.localStorage = { getItem: () => null, setItem: () => undefined };
const chains = [];
after(() => chains.forEach((chain) => chain.close()));

/** Somebody with a page, and the account that holds its money. */
async function open(money, contract = network.contract) {
  const seed = randomBytes(32);
  const chain = await Chain.open({ ...network, contract }, { owner: seed, courier: randomBytes(32), sleep });
  chains.push(chain);
  await Promise.all([chain.stock(money), chain.openCourier()]);
  const server = new sdk.rpc.Server(network.rpc, { allowHttp: true });
  const desk = { sdk, server, passphrase: network.passphrase, now: () => chain.now(), sleep };
  return { chain, desk, owner: new Sender(desk, seed) };
}

/** An account that somebody else made in a wallet. Without a limit it cannot hold USDC. */
async function wallet(desk, limit) {
  const seed = randomBytes(32);
  const account = new Sender(desk, seed);
  const { address } = account;
  const asset = new Asset(network.asset.code, network.asset.issuer);
  assert.ok((await fetch(`${network.friendbot}?addr=${address}`)).ok);
  while (!(await account.holds(asset)).exists) await sleep(100);
  if (limit) await account.send(Operation.changeTrust({ asset, limit }));
  return { address, holds: async () => (await holdings(desk, address, asset)).units };
}

describe("on the ledger", { skip, concurrency: true }, () => {
  test("a person hears what is wrong with an address before anything is signed", async () => {
    const { chain, desk } = await open(STAKE);
    const [good, small, bare] = await Promise.all([wallet(desk, "1000"), wallet(desk, "0.9"), wallet(desk)]);
    const stranger = Keypair.random();
    const known = stranger.publicKey();
    const reasons = [
      [stranger.secret(), /secret key/],
      ["", /not a Stellar address/],
      ["hello", /not a Stellar address/],
      [known.slice(0, -1) + (known.endsWith("A") ? "B" : "A"), /not a Stellar address/],
      [network.contract, /would be lost/],
      [chain.setup.token, /would be lost/],
      [StrKey.encodeContract(randomBytes(32)), /nothing at this address/],
      [known, /not on Stellar’s test network yet/],
      [bare.address, /cannot hold this USDC yet/],
      [small.address, /cannot take in that much/],
    ];
    for (const [address, reason] of reasons) assert.match((await chain.whyNotTo(address, STAKE)) ?? "nothing", reason);
    assert.equal(await chain.whyNotTo(good.address, STAKE), null);
    assert.equal(await chain.whyNotTo(chain.address, STAKE), null);
  });

  test("a wallet gets the stake and all that was earned, and only once it is time for that", async () => {
    // In this copy of the contract, money is ten ledgers on its way.
    const first = await open(STAKE);
    const { value: contract } = await first.owner.send(
      Operation.createCustomContract({
        address: new sdk.Address(first.owner.address),
        wasmHash: sdk.hash(await first.desk.server.getContractWasmByContractId(network.contract)),
        salt: randomBytes(32),
        constructorArgs: [
          new sdk.Address(first.chain.setup.token).toScVal(),
          ...[10, 3].map((ledgers) => sdk.nativeToScVal(ledgers, { type: "u32" })),
          sdk.nativeToScVal(first.chain.setup.bond, { type: "i128" }),
        ],
      }),
    );
    const { chain, desk } = await open(2n * STAKE, contract);
    const engine = await loadEngine();
    const key = engine.becomeDevice(randomBytes(32));
    const me = { key, sign: async (message) => engine.sign(message) };
    const wages = new Wages(chain, { me, worker: { quit: async () => undefined } });
    const { address, holds } = await wallet(desk, "1000");
    await chain.stake([{ device: key, amount: STAKE }]);
    assert.equal(await wages.leaving(), null);

    await wages.leave(address);
    const { to, amount, from } = await wages.leaving();
    assert.deepEqual([to, amount], [address, STAKE]);
    assert.ok(from > chain.ledger && from <= chain.ledger + 11, `${from - chain.ledger} ledgers`);
    assert.equal(await wages.take(), false);
    // The device can put down something new in the meantime. That stays.
    await chain.stake([{ device: key, amount: STAKE }]);
    while (chain.ledger < from) await sleep(100);
    assert.equal(await holds(), 0n);
    assert.equal(await wages.take(), true);
    assert.equal(await holds(), STAKE);
    assert.equal(await wages.leaving(), null);
    assert.equal((await chain.device(key)).funds, STAKE);
  });
});
