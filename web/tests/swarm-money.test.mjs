// What a page remembers about money, and when it goes to the contract. The contract is a small copy here.
import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { Refusal } from "../src/swarm/chain/sender.ts";
import { Cashier } from "../src/swarm/cashier.ts";
import { hex, readList } from "../src/swarm/protocol.ts";
import { readRecords } from "../src/swarm/records.ts";
import { Wages } from "../src/swarm/wages.ts";
import { loadEngine } from "./swarm.mjs";

const stored = new Map();
globalThis.localStorage = {
  getItem: (key) => stored.get(key) ?? null,
  setItem: (key, value) => void stored.set(key, value),
};

// Time only passes when a test says so.
mock.timers.enable({ apis: ["setTimeout"] });

const networkId = new Uint8Array(32).fill(1);
const contractId = new Uint8Array(32).fill(2);
const nameOf = (i) => new Uint8Array(32).fill(i);
const engine = await loadEngine();
const payer = engine.becomeDevice(new Uint8Array(32).fill(200));

/** A list that the payer signs. `totals` are pairs of a device and what it gets. */
function signed(id, number, totals) {
  const session = { network: networkId, contract: contractId, id };
  const list = engine.payment(session, number, totals.map(([device, total]) => ({ device: nameOf(device), total })));
  return { list, signature: engine.sign(list) };
}

/** The contract's money, as far as these tests need it. `sent` are the lists that somebody posted. */
function contract(sessions) {
  const listeners = [];
  const sent = [];
  const paidOf = new Map();
  const place = (id, device) => `${id} ${hex(device)}`;
  const chain = {
    networkId,
    contractId,
    ledger: 100,
    setup: { window: 60, turn: 12 },
    problem: null,
    watch: (listener) => void listeners.push(listener),
    tell: (event) => listeners.forEach((listener) => listener(event)),
    stock: async () => undefined,
    session: async (id) => sessions.get(id) ?? null,
    start: async (key, left) => {
      const id = BigInt(sessions.size + 1);
      sessions.set(id, { key, left, refund_from: null });
      return id;
    },
    paid: async (id, device) => paidOf.get(place(id, device)) ?? 0n,
    pay: async (id, number, totals, signature) => {
      if (chain.problem) throw chain.problem;
      const session = sessions.get(id);
      if (!session) throw new Refusal("Error(Contract, #109)");
      const list = engine.payment({ network: networkId, contract: contractId, id }, number, totals);
      assert.ok(engine.isSigned(session.key, list, signature));
      sent.push([id, number]);
      for (const { device, total } of totals) {
        const before = paidOf.get(place(id, device)) ?? 0n;
        const amount = total > before ? (total - before < session.left ? total - before : session.left) : 0n;
        paidOf.set(place(id, device), before + amount);
        session.left -= amount;
      }
      return { hash: `payment ${sent.length}` };
    },
  };
  return { chain, sent, paid: (id, device) => paidOf.get(place(id, nameOf(device))) ?? 0n };
}
const open = (left = 1000n) => ({ key: payer, left, refund_from: null });

/** The wages of a new device, and which sessions it was told to leave. */
function earner(chain, device) {
  const left = [];
  const worker = { quit: async (id) => void left.push(id) };
  return { wages: new Wages(chain, { me: { key: nameOf(device) }, worker }), left };
}

test("a device that works for several people collects from all of them, but only once", async () => {
  const { chain, sent, paid } = contract(new Map([[1n, open()], [2n, open()]]));
  const { wages } = earner(chain, 11);
  wages.keep(signed(1n, 1n, [[11, 5n], [12, 9n]]));
  wages.keep(signed(2n, 1n, [[11, 7n]]));
  wages.keep(signed(1n, 2n, [[11, 6n], [12, 9n]]));
  assert.deepEqual(sent, [], "nothing goes to the contract while lists come in");
  await Promise.all([wages.collect(), wages.collect()]);
  assert.deepEqual(sent, [[1n, 2n], [2n, 1n]]);
  assert.deepEqual([paid(1n, 11), paid(1n, 12), paid(2n, 11)], [6n, 9n, 7n]);
  assert.deepEqual(readRecords(contractId, nameOf(11)), []);

  // Whoever asked has paid this one already.
  const list = signed(1n, 3n, [[11, 8n]]);
  wages.keep(list);
  await chain.pay(1n, 3n, readList(list.list).totals, list.signature);
  await wages.collect();
  assert.equal(sent.length, 3);
});

test("a page that was closed still knows who owes its device something", async () => {
  const { chain, sent } = contract(new Map([[1n, open()], [2n, open()]]));
  const { wages } = earner(chain, 21);
  wages.keep(signed(1n, 1n, [[21, 5n]]));
  wages.keep(signed(2n, 4n, [[21, 5n]]));
  chain.problem = new Error("There is no connection.");
  await assert.rejects(wages.collect(), /no connection/);
  chain.problem = null;
  await earner(chain, 21).wages.collect();
  assert.deepEqual(sent, [[1n, 1n], [2n, 4n]]);
  assert.deepEqual(readRecords(contractId, nameOf(21)), []);
});

test("a list goes to the contract by itself after some minutes, and at once when the session is stopped", async () => {
  const settle = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  const { chain, sent } = contract(new Map([[1n, open()], [2n, open()]]));
  const { wages } = earner(chain, 31);
  wages.keep(signed(1n, 1n, [[31, 5n]]));
  mock.timers.tick(4 * 60_000);
  wages.keep(signed(1n, 2n, [[31, 6n]]));
  await settle();
  assert.deepEqual(sent, []);
  mock.timers.tick(60_000);
  await settle();
  assert.deepEqual(sent, [[1n, 2n]]);

  wages.keep(signed(2n, 1n, [[31, 5n]]));
  chain.tell({ name: "stopped", session: 1n });
  await settle();
  assert.equal(sent.length, 1, "that is another session");
  chain.problem = new Error("There is no connection.");
  chain.tell({ name: "stopped", session: 2n });
  await settle();
  chain.problem = null;
  mock.timers.tick(5 * 60_000);
  await settle();
  assert.deepEqual(sent, [[1n, 2n], [2n, 1n]], "it tries again");
});

test("a device leaves a session that cannot pay what it promised", async () => {
  const { chain, paid } = contract(new Map([[1n, open(10n)]]));
  const { wages, left } = earner(chain, 41);
  wages.keep(signed(1n, 1n, [[41, 8n]]));
  await wages.collect();
  assert.deepEqual(left, []);
  wages.keep(signed(1n, 2n, [[41, 20n]]));
  await wages.collect();
  assert.equal(paid(1n, 41), 10n);
  assert.deepEqual(left, [1n]);
  // A contract that does not know the session will never pay, so nobody asks it again and again.
  wages.keep(signed(7n, 1n, [[41, 8n]]));
  await wages.collect();
  assert.deepEqual(readRecords(contractId, nameOf(41)), []);
});

/** The desk of somebody who asks, as far as the cashier needs it. */
function desk() {
  const funded = [];
  const worker = { tick: async () => undefined, fund: async (...given) => void funded.push(given) };
  return { desk: { me: { key: payer }, worker }, funded };
}

test("whoever is in no later list is paid by an older one", async () => {
  stored.clear();
  const { chain, sent, paid } = contract(new Map());
  const { desk: own, funded } = desk();
  const cashier = await Cashier.open(chain, own);
  const lists = [
    signed(1n, 1n, [[1, 5n], [2, 5n]]),
    signed(1n, 2n, [[2, 6n], [3, 5n]]),
    signed(1n, 3n, [[3, 6n], [4, 5n]]),
    signed(1n, 4n, [[1, 7n], [4, 9n]]),
  ];
  lists.forEach((list) => cashier.keep(list));
  // The first one only names devices that later ones name too.
  assert.deepEqual(readRecords(contractId, payer)[0].lists.map(({ list }) => list), [1, 2, 3].map((i) => lists[i].list));
  assert.equal(await cashier.pay(), "payment 3");
  assert.deepEqual([1, 2, 3, 4].map((device) => paid(1n, device)), [7n, 6n, 6n, 9n]);
  assert.equal(await cashier.pay(), "payment 3");
  assert.equal(sent.length, 3);

  const again = await Cashier.open(chain, own);
  await again.fund();
  assert.deepEqual(funded[0][4], [1, 2, 3].map((i) => lists[i].list), "after a reload the desk goes on from all of them");
  cashier.keep(signed(1n, 5n, [[1, 8n], [2, 8n], [3, 8n], [4, 9n]]));
  assert.equal(readRecords(contractId, payer)[0].lists.length, 1);
});

test("an old session pays what it promised before a new one opens", async () => {
  stored.clear();
  const { chain, sent, paid } = contract(new Map());
  const { desk: own } = desk();
  (await Cashier.open(chain, own)).keep(signed(1n, 1n, [[1, 9_000_000n]]));
  const session = await chain.session(1n);
  session.left = 1_000_000n;
  const cashier = await Cashier.open(chain, own);
  assert.deepEqual(sent, [[1n, 1n]]);
  assert.equal(paid(1n, 1), 1_000_000n, "all that was left");
  cashier.keep(signed(2n, 1n, [[1, 3n]]));
  await cashier.pay();
  assert.equal(paid(2n, 1), 3n);
});
