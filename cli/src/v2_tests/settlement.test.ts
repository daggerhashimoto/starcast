/** The two contracts: the in-memory ledger that other tests use, and the calls of the real client. */

import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import * as net from "node:net";
import { test } from "node:test";
import { Account, Keypair, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { SorobanCallError } from "../shared/stellar.js";
import {
  InMemoryV2Ledger,
  InMemoryV2SettlementAdapter,
  SettlementError,
  SorobanV2SettlementAdapter,
  StarcastV2ContractClient,
  planTopUp,
  refundLedger,
  reserveScVal,
} from "../v2_settlement.js";
import { Ed25519Signer, createWireDomain, verifyReserveAuth, verifyTopUpAuth } from "../v2_wire.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const CHANNELS = "CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN";
const DEPOSITS = "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ";
const HASH = "ab".repeat(32);

const code = (expected: string) => (err: unknown) =>
  err instanceof SettlementError && err.code === expected;

function inMemory() {
  const ledger = new InMemoryV2Ledger({ domain: createWireDomain(PASSPHRASE, CHANNELS) });
  const buyer = new InMemoryV2SettlementAdapter(ledger, Ed25519Signer.random());
  const seller = new InMemoryV2SettlementAdapter(ledger, Ed25519Signer.random());
  return { ledger, buyer, seller };
}

test("a channel opens, grows, settles, and returns what was not spent", async () => {
  const { ledger, buyer, seller } = inMemory();
  await buyer.deposit(10_000_000n);
  await buyer.approveModule();
  const reserve = await buyer.signReserve({ seller: seller.address, maxAmountStroops: 4_000_000n });
  const { value: opened } = await seller.openChannel(reserve);
  assert.equal(opened.status, "active");
  assert.equal(opened.expiryLedger, ledger.sequence + ledger.config.maxSessionTtlLedgers);

  const topUp = await buyer.signTopUp({
    channelIdHex: opened.channelIdHex,
    seller: seller.address,
    newReservedStroops: 6_000_000n,
  });
  await seller.topUpChannel(topUp);
  let account = await buyer.getBuyerAccount();
  assert.deepEqual([account?.availableStroops, account?.lockedStroops], [4_000_000n, 6_000_000n]);

  const voucher = buyer.signSpending({
    channelIdHex: opened.channelIdHex,
    seq: 3n,
    cumulativeAmountStroops: 5_000_000n,
    usageHashHex: HASH,
    receiptHashHex: HASH,
  });
  await assert.rejects(buyer.closeChannel(voucher), code("not_authorized"));
  await seller.closeChannel(voucher);
  account = await buyer.getBuyerAccount();
  assert.deepEqual([account?.availableStroops, account?.lockedStroops], [5_000_000n, 0n]);
  assert.equal(ledger.payouts.get(seller.address), 4_875_000n);
  assert.equal(ledger.treasury, 125_000n);
  await assert.rejects(seller.closeChannel(voucher), code("channel_not_active"));
  await buyer.withdraw(5_000_000n);
  await assert.rejects(buyer.withdraw(1n), code("insufficient_available"));
});

test("a buyer gets the reserve back from a seller that is gone", async () => {
  const { ledger, buyer, seller } = inMemory();
  await buyer.deposit(1_000_000n);
  await buyer.approveModule();
  const reserve = await buyer.signReserve({ seller: seller.address, maxAmountStroops: 1_000_000n });
  const { value: channel } = await seller.openChannel(reserve);
  assert.equal(refundLedger(channel, 180), channel.expiryLedger + 1);
  await assert.rejects(seller.requestClose(channel.channelIdHex), code("not_authorized"));
  const { value: closing } = await buyer.requestClose(channel.channelIdHex);
  ledger.sequence = refundLedger(closing, 180) - 1;
  await assert.rejects(buyer.finalizeTimeoutClose(channel.channelIdHex), code("timeout_active"));
  ledger.sequence += 1;
  await buyer.finalizeTimeoutClose(channel.channelIdHex);
  assert.equal((await buyer.getBuyerAccount())?.availableStroops, 1_000_000n);
});

test("a reserve cannot be used late, twice, by another seller, or for more than is there", async () => {
  const { ledger, buyer, seller } = inMemory();
  const other = new InMemoryV2SettlementAdapter(ledger, Ed25519Signer.random());
  await assert.rejects(
    buyer.signReserve({ seller: seller.address, maxAmountStroops: 1n }),
    code("buyer_not_found"),
  );
  await buyer.deposit(1_000n);
  await buyer.approveModule();
  await assert.rejects(
    buyer.signReserve({ seller: seller.address, maxAmountStroops: 1_001n }),
    code("insufficient_available"),
  );
  await assert.rejects(buyer.signReserve({ seller: buyer.address, maxAmountStroops: 1n }), code("self_channel"));
  const reserve = await buyer.signReserve({ seller: seller.address, maxAmountStroops: 400n });
  await assert.rejects(other.openChannel(reserve), code("not_authorized"));
  await assert.rejects(seller.openChannel({ ...reserve, maxAmountStroops: 500n }), code("bad_signature"));
  await assert.rejects(
    seller.openChannel({ ...reserve, channelSaltHex: "00".repeat(16) }),
    code("invalid_channel_id"),
  );
  await seller.openChannel(reserve);
  await assert.rejects(seller.openChannel(reserve), code("channel_exists"));
  const late = await buyer.signReserve({ seller: seller.address, maxAmountStroops: 400n });
  ledger.sequence = late.deadlineLedger + 1;
  await assert.rejects(seller.openChannel(late), code("deadline_passed"));
});

test("nothing is reserved without the buyer's approval of the channels contract", async () => {
  const { ledger, buyer, seller } = inMemory();
  await buyer.deposit(1_000n);
  const sign = () => buyer.signReserve({ seller: seller.address, maxAmountStroops: 100n });
  assert.equal(await buyer.isModuleApproved(), false);
  await assert.rejects(seller.openChannel(await sign()), code("module_not_approved"));
  await buyer.approveModule(DEPOSITS);
  assert.equal(await buyer.isModuleApproved(DEPOSITS), true);
  await assert.rejects(seller.openChannel(await sign()), code("module_not_approved"), "approved another contract");

  await buyer.approveModule();
  const { value: channel } = await seller.openChannel(await sign());
  await buyer.revokeModuleApproval();
  assert.equal(await buyer.isModuleApproved(), false);
  await assert.rejects(seller.openChannel(await sign()), code("module_not_approved"));
  const topUp = { channelIdHex: channel.channelIdHex, seller: seller.address };
  await seller.topUpChannel(await buyer.signTopUp({ ...topUp, newReservedStroops: 200n }));

  ledger.isModuleFrozen = true;
  await assert.rejects(
    seller.topUpChannel(await buyer.signTopUp({ ...topUp, newReservedStroops: 300n })),
    code("module_frozen"),
  );
  await buyer.approveModule();
  await assert.rejects(seller.openChannel(await sign()), code("module_frozen"));
  const voucher = { channelIdHex: channel.channelIdHex, seq: 1n, usageHashHex: HASH, receiptHashHex: HASH };
  await seller.closeChannel(buyer.signSpending({ ...voucher, cumulativeAmountStroops: 50n }));
  assert.equal((await buyer.getBuyerAccount())?.availableStroops, 950n, "what was open still settles");
});

test("a higher nonce floor voids the reserves that no seller has opened", async () => {
  const { ledger, buyer, seller } = inMemory();
  await buyer.deposit(1_000n);
  await buyer.approveModule();
  const sign = () => buyer.signReserve({ seller: seller.address, maxAmountStroops: 100n });
  const [used, unused] = [await sign(), await sign()];
  await seller.openChannel(used);
  assert.equal((await buyer.bumpNonceFloor(1n)).value.reserveNonceFloor, 1n);
  await assert.rejects(seller.openChannel(unused), code("nonce_too_low"));
  await assert.rejects(buyer.bumpNonceFloor(1n), code("nonce_too_low"));
  await seller.openChannel(await sign());

  // A new signing key voids them too, or they would hold again if the buyer went back to the old one.
  const [first, second] = [Ed25519Signer.random(), Ed25519Signer.random()];
  assert.equal(ledger.deposit("GBUYER", first.publicKeyHex, 1n).value.reserveNonceFloor, 0n);
  assert.equal(ledger.deposit("GBUYER", first.publicKeyHex, 1n).value.reserveNonceFloor, 0n);
  assert.equal(ledger.deposit("GBUYER", second.publicKeyHex, 1n).value.reserveNonceFloor, 1n);
});

test("a top-up is planned from 80% on, with room to spare and within the limits", () => {
  const plan = (committed: bigint, changes = {}) =>
    planTopUp({
      reservedStroops: 1_000n,
      committedStroops: committed,
      availableStroops: 10_000n,
      stepStroops: 1_000n,
      maxReservedStroops: 5_000n,
      ...changes,
    });
  assert.equal(plan(799n), null);
  assert.equal(plan(800n), 2_000n);
  assert.equal(plan(3_000n), 3_750n, "enough that the new total is not at 80% again");
  assert.equal(plan(4_900n), 5_000n);
  assert.equal(plan(900n, { availableStroops: 300n }), 1_300n);
  assert.equal(plan(900n, { availableStroops: 0n }), null);
  assert.equal(plan(5_000n, { reservedStroops: 5_000n }), null);
});

// ---------------------------------------------------------------------------
// The real client, with a stand-in for the RPC server
// ---------------------------------------------------------------------------

type Call = { contract: string; method: string; args: unknown[] };

/** Answers each simulated call with a contract value, or with a contract error. */
function sorobanAdapter(answer: (call: Call) => xdr.ScVal | string, wallet = Keypair.random()) {
  const client = new StarcastV2ContractClient();
  const calls: Call[] = [];
  const server = {
    getLatestLedger: async () => ({ sequence: 5_000 }),
    getAccount: async (address: string) => new Account(address, "1"),
    simulateTransaction: async (tx: { operations: { func: xdr.HostFunction }[] }) => {
      const invoke = (tx.operations[0].func as unknown as { invokeContract: xdr.InvokeContractArgs }).invokeContract;
      const call = {
        contract: String(scValToNative(xdr.ScVal.scvAddress(invoke.contractAddress))),
        method: String(invoke.functionName),
        args: invoke.args.map((arg) => scValToNative(arg) as unknown),
      };
      calls.push(call);
      const value = answer(call);
      if (typeof value === "string") return { error: value, latestLedger: 5_000, events: [], id: "1" };
      return { result: { retval: value, auth: [] }, latestLedger: 5_000, transactionData: {}, events: [], id: "1" };
    },
  };
  Object.defineProperty(client, "server", { value: server });
  const adapter = new SorobanV2SettlementAdapter({ wallet, channelsContractId: CHANNELS, client });
  return { adapter, client, calls, wallet };
}

const struct = (value: Record<string, [unknown, string]>): xdr.ScVal =>
  xdr.ScVal.scvMap(
    Object.keys(value)
      .sort()
      .map((key) => {
        const [item, type] = value[key];
        return new xdr.ScMapEntry({
          key: xdr.ScVal.scvSymbol(key),
          val: nativeToScVal(item, type ? { type: type as "u32" } : {}),
        });
      }),
  );

function configAnswer({ contract, method }: Call, token: string): xdr.ScVal | null {
  if (method === "is_authorized_module") return xdr.ScVal.scvBool(true);
  if (method !== "get_config") return null;
  if (contract === DEPOSITS) return struct({ token: [token, "address"] });
  return struct({
    deposits_contract: [DEPOSITS, "address"],
    protocol_fee_bps: [250, "u32"],
    close_timeout_ledgers: [180, "u32"],
    max_session_ttl_ledgers: [17_280, "u32"],
  });
}

test("the Soroban adapter reads the contracts and signs what they can verify", async () => {
  const wallet = Keypair.random();
  const { adapter, client, calls } = sorobanAdapter((call) => {
    const config = configAnswer(call, client.config.tokenContractId);
    if (config) return config;
    assert.equal(call.method, "get_buyer");
    return struct({
      buyer: [wallet.publicKey(), "address"],
      buyer_ed25519_pk: [Buffer.from(wallet.rawPublicKey()), "bytes"],
      available: [7_000_000n, "i128"],
      locked: [1_000_000n, "i128"],
      total_deposited: [9_000_000n, "i128"],
      total_settled: [1_000_000n, "i128"],
      total_withdrawn: [0n, "i128"],
      active_channels: [1, "u32"],
      reserve_nonce_floor: [4n, "u64"],
    });
  }, wallet);
  assert.equal((await adapter.getConfig()).depositsContractId, DEPOSITS);
  const account = await adapter.getBuyerAccount();
  assert.equal(account?.availableStroops, 7_000_000n);
  assert.deepEqual(calls.at(-1), { contract: DEPOSITS, method: "get_buyer", args: [wallet.publicKey()] });

  const seller = Keypair.random().publicKey();
  const reserve = await adapter.signReserve({ seller, maxAmountStroops: 5_000_000n });
  assert.equal(reserve.reserveNonce, 4n);
  assert.equal(reserve.deadlineLedger, 5_120);
  assert.equal(reserve.sessionTtlLedgers, 17_280);
  assert.ok(verifyReserveAuth(adapter.signerPkHex, adapter.domain, reserve));
  assert.equal(
    (scValToNative(reserveScVal(reserve)) as { max_amount_stroops: bigint }).max_amount_stroops,
    5_000_000n,
  );
  const topUp = await adapter.signTopUp({
    channelIdHex: reserve.channelIdHex,
    seller,
    newReservedStroops: 9_000_000n,
  });
  assert.ok(verifyTopUpAuth(adapter.signerPkHex, adapter.domain, topUp));
});

test("the Soroban adapter refuses contracts that hold another token", async () => {
  const { adapter } = sorobanAdapter((call) => configAnswer(call, CHANNELS)!);
  await assert.rejects(adapter.getConfig(), code("wrong_contract"));
  await assert.rejects(adapter.deposit(1_000n), code("wrong_contract"));
});

test("contract errors come back by name, and a missing record is null", async () => {
  const { adapter, client } = sorobanAdapter(
    (call) =>
      configAnswer(call, client.config.tokenContractId) ??
      (call.method === "get_channel" ? "HostError: Error(Contract, #12)" : "HostError: Error(Contract, #5)"),
  );
  assert.equal(await adapter.getChannel(HASH), null);
  assert.equal(await adapter.getBuyerAccount(), null);
  await assert.rejects(adapter.signReserve({ seller: Keypair.random().publicKey(), maxAmountStroops: 1n }), code("buyer_not_found"));
});

test("the errors of each contract have their own numbers", async () => {
  const failing = (method: string, error: number) =>
    sorobanAdapter(
      (call) =>
        (call.method === method ? `HostError: Error(Contract, #${error})` : null) ??
        configAnswer(call, new StarcastV2ContractClient().config.tokenContractId)!,
    ).adapter;
  const channels = { 23: "invalid_channel_id", 24: "module_not_approved", 25: "module_frozen", 22: "rejected" };
  for (const [error, expected] of Object.entries(channels)) {
    await assert.rejects(failing("get_channel", Number(error)).getChannel(HASH), code(expected), error);
  }
  const deposits = { 7: "nonce_too_low", 21: "rejected", 23: "rejected", 24: "module_frozen", 25: "module_not_approved" };
  for (const [error, expected] of Object.entries(deposits)) {
    await assert.rejects(failing("get_buyer", Number(error)).getBuyerAccount(), code(expected), error);
  }
});

test("the Soroban adapter calls the new entrypoints as the contracts declare them", async () => {
  const wallet = Keypair.random();
  const account = struct({
    buyer: [wallet.publicKey(), "address"],
    buyer_ed25519_pk: [Buffer.from(wallet.rawPublicKey()), "bytes"],
    available: [7_000_000n, "i128"],
    locked: [0n, "i128"],
    total_deposited: [7_000_000n, "i128"],
    total_settled: [0n, "i128"],
    total_withdrawn: [0n, "i128"],
    active_channels: [0, "u32"],
    reserve_nonce_floor: [5n, "u64"],
  });
  let approved = false;
  const { adapter, client, calls } = sorobanAdapter(
    (call) =>
      configAnswer(call, client.config.tokenContractId) ??
      (call.method === "is_module_approved" ? xdr.ScVal.scvBool(approved) : account),
    wallet,
  );
  assert.equal(await adapter.isModuleApproved(), false);
  approved = true;
  assert.equal(await adapter.isModuleApproved(), true);
  assert.deepEqual(calls.at(-1), {
    contract: DEPOSITS,
    method: "is_module_approved",
    args: [wallet.publicKey(), CHANNELS],
  });

  const sent: Call[] = [];
  let answer: xdr.ScVal = xdr.ScVal.scvVoid();
  client.write = async (_label, contract, method, args, _signer, parser) => {
    sent.push({ contract, method, args: args.map((arg) => scValToNative(arg) as unknown) });
    return { value: parser(scValToNative(answer)), txHash: HASH } as never;
  };
  assert.deepEqual(await adapter.approveModule(), { value: undefined, txHash: HASH });
  assert.deepEqual(await adapter.revokeModuleApproval(), { value: undefined, txHash: HASH });
  answer = account;
  assert.equal((await adapter.bumpNonceFloor(5n)).value.reserveNonceFloor, 5n);
  assert.deepEqual(sent, [
    { contract: DEPOSITS, method: "approve_module", args: [wallet.publicKey(), CHANNELS] },
    { contract: DEPOSITS, method: "revoke_module_approval", args: [wallet.publicKey(), CHANNELS] },
    { contract: DEPOSITS, method: "bump_nonce_floor", args: [wallet.publicKey(), 5n] },
  ]);

  const reserve = await adapter.signReserve({ seller: Keypair.random().publicKey(), maxAmountStroops: 1n });
  answer = struct({
    channel_id: [Buffer.from(reserve.channelIdHex, "hex"), "bytes"],
    buyer: [wallet.publicKey(), "address"],
    buyer_ed25519_pk: [Buffer.from(wallet.rawPublicKey()), "bytes"],
    seller: [reserve.seller, "address"],
    reserved_stroops: [1n, "i128"],
    highest_seq: [0n, "u64"],
    status: [0, "u32"],
    opened_ledger: [1, "u32"],
    expiry_ledger: [2, "u32"],
    close_requested_ledger: [0, "u32"],
  });
  await adapter.openChannel(reserve);
  const { contract, method, args } = sent.at(-1) as { contract: string; method: string; args: unknown[] };
  assert.deepEqual([contract, method, args.length], [CHANNELS, "open_channel", 3]);
  assert.ok(!("channel_salt" in (args[0] as object)), "the salt is an argument of its own");
  assert.deepEqual(args.slice(1).map((arg) => Buffer.from(arg as Uint8Array).toString("hex")), [
    reserve.channelSaltHex,
    reserve.signatureHex,
  ]);
});

test("a sent transaction with an unknown fate is not reported as failed", async () => {
  const { adapter, client } = sorobanAdapter((call) => configAnswer(call, client.config.tokenContractId)!);
  client.write = async () => {
    throw new SorobanCallError({
      message: "No answer",
      contractLabel: "starcast-deposits",
      txHash: HASH,
      outcome: "unknown",
    });
  };
  await assert.rejects(
    adapter.deposit(1_000n),
    (err) => err instanceof SettlementError && err.code === "outcome_unknown" && err.txHash === HASH,
  );
});

test("an RPC server that never answers is given up after 15 seconds", { timeout: 10_000 }, async (t) => {
  const sockets: net.Socket[] = [];
  const server = net.createServer((socket) => void sockets.push(socket.on("error", () => {})));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
  });
  // The same wait, only shorter.
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const waits = t.mock.method(AbortSignal, "timeout", () => timeout(50));
  const { port } = server.address() as AddressInfo;
  const client = new StarcastV2ContractClient({ rpcUrl: `https://127.0.0.1:${port}` });
  await assert.rejects(client.getLatestLedgerSequence(), /timeout of 15000 ?ms exceeded/);
  assert.deepEqual(waits.mock.calls.map((call) => call.arguments), [[15_000]]);
});
