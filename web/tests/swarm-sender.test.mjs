// An account that sends transactions, and a server that does not always answer.
import assert from "node:assert/strict";
import { test } from "node:test";
import * as sdk from "@stellar/stellar-sdk";
import { Refusal, Sender, Unsure } from "../src/swarm/chain/sender.ts";

const START = 1_000_000;
const VALID = 30;

/**
 * A server whose ledger closes whenever somebody waits. `lookups` are the answers to the first looks for a
 * transaction, the last one for all that follow: a status, or null if the server cannot be reached.
 */
function desk(lookups, { sent = "PENDING", oldest = START - 1000 } = {}) {
  let now = START;
  const log = { sends: 0, looks: 0, slept: 0, fees: [] };
  const server = {
    getAccount: async (address) => new sdk.Account(address, `${log.sends}`),
    sendTransaction: async ({ fee }) => {
      log.sends++;
      log.fees.push(Number(fee));
      if (sent === null) throw new Error("The connection broke.");
      return { status: sent };
    },
    getTransaction: async () => {
      const status = lookups[Math.min(log.looks++, lookups.length - 1)];
      if (status === null) throw new Error("There is no connection.");
      return { status, ledger: 7, latestLedgerCloseTime: `${now}`, oldestLedgerCloseTime: `${oldest}` };
    },
  };
  const sleep = async (ms) => {
    log.slept += ms;
    now += ms / 1000;
  };
  return { log, wake: (seconds) => (now += seconds), desk: { sdk, server, passphrase: "test", now: () => now, sleep } };
}
const operation = () => sdk.Operation.bumpSequence({ bumpTo: "1" });
const send = ({ desk }) => new Sender(desk, new Uint8Array(32).fill(1)).send(operation());

test("a transaction that arrives is sent once", async () => {
  const place = desk(["NOT_FOUND", "NOT_FOUND", "SUCCESS"]);
  const { ledger, hash } = await send(place);
  assert.equal(ledger, 7);
  assert.match(hash, /^[0-9a-f]{64}$/);
  assert.equal(place.log.sends, 1);
});

test("nothing is sent twice because the connection breaks or the computer sleeps", async () => {
  // It takes far longer than the transaction is valid until the server answers again.
  const place = desk([...Array(3 * VALID).fill(null), "SUCCESS"]);
  await send(place);
  assert.equal(place.log.sends, 1);
  assert.ok(place.log.slept > 2 * 1000 * VALID);
});

test("nothing is sent twice because only the answer to it got lost", async () => {
  const place = desk(["NOT_FOUND", "SUCCESS"], { sent: null });
  await send(place);
  assert.equal(place.log.sends, 1);
});

test("a transaction that can never get into a ledger any more is sent again", async () => {
  const late = Array(2 * VALID + 2).fill("NOT_FOUND");
  const place = desk([...late, "SUCCESS"]);
  await send(place);
  assert.equal(place.log.sends, 2);
});

test("what fails on the ledger or is not taken is sent again, but not for ever", async () => {
  const failing = desk(["FAILED", "FAILED", "SUCCESS"]);
  await send(failing);
  assert.equal(failing.log.sends, 3);
  const busy = desk([], { sent: "TRY_AGAIN_LATER" });
  await assert.rejects(send(busy), /it is busy/);
  assert.equal(busy.log.sends, 5);
  // Nobody can keep it out by bidding a little more than it does.
  assert.deepEqual(busy.log.fees, [100_000, 300_000, 900_000, 2_700_000, 8_100_000]);
});

test("nobody guesses what became of a transaction", async () => {
  const silent = desk([null]);
  await assert.rejects(send(silent), Unsure);
  assert.equal(silent.log.sends, 1);
  const forgetful = desk(["NOT_FOUND"], { oldest: START + 86_400 });
  forgetful.desk.sleep = async () => forgetful.wake(2 * 86_400);
  await assert.rejects(send(forgetful), Unsure);
  assert.equal(forgetful.log.sends, 1);
});

test("a transaction that is signed for later stays out of the way of all others", async () => {
  const place = desk(["SUCCESS"]);
  const sender = new Sender(place.desk, new Uint8Array(32).fill(1));
  await sender.send(operation());
  const text = await sender.prepare(operation(), START + 150);
  assert.equal(place.log.sends, 1, "nothing is sent yet");

  const { sequence, minAccountSequence, timeBounds, signatures, source } = sdk.TransactionBuilder.fromXdr(text, "test");
  assert.equal(source, sender.address);
  assert.equal(signatures.length, 1);
  // It can go out now or after others, and those that come first keep the next numbers.
  assert.equal(minAccountSequence, "1");
  assert(BigInt(sequence) > 1_000n);
  assert.equal(timeBounds.maxTime, `${START + 150}`);
});

test("an account only agrees to the call that it sends", async () => {
  const { Address, Contract, StrKey, hash, xdr } = sdk;
  const [ours, other] = [1, 2].map((fill) => StrKey.encodeContract(new Uint8Array(32).fill(fill)));
  const long = new Uint8Array(500).fill(9);
  const whole = [xdr.ScVal.scvU32(7), xdr.ScVal.scvBytes(long)];
  const hashed = [whole[0], xdr.ScVal.scvBytes(hash(long))];
  /** What is sent if the contract wants the account to agree to this. */
  const sentIf = async (contract, name, args) => {
    const agreed = xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: name, args }),
    );
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: agreed, subInvocations: [] }),
    });
    const place = desk(["SUCCESS"]);
    place.desk.server.simulateTransaction = async () => ({
      _parsed: true,
      result: { auth: [entry], retval: xdr.ScVal.scvVoid() },
      transactionData: new sdk.SorobanDataBuilder(),
      minResourceFee: "100",
      latestLedger: 7,
      events: [],
    });
    const call = new Contract(ours).call("claim", ...whole);
    await new Sender(place.desk, new Uint8Array(32).fill(1)).send(call);
    return place.log.sends;
  };
  assert.equal(await sentIf(ours, "claim", whole), 1);
  assert.equal(await sentIf(ours, "claim", hashed), 1, "the hash of a long argument will do");
  const isRefusal = (error) => error instanceof Refusal && /more from the account/.test(error.message);
  for (const [contract, name, given] of [
    [other, "claim", whole],
    [ours, "close", whole],
    [ours, "claim", [xdr.ScVal.scvU32(8), whole[1]]],
    [ours, "claim", whole.slice(0, 1)],
    [ours, "claim", [whole[0], xdr.ScVal.scvBytes(hash(long).reverse())]],
  ]) {
    await assert.rejects(sentIf(contract, name, given), isRefusal);
  }
});
