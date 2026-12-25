/** The Soroban adapter against local RPC servers that hang, fail, lag behind or work. */

import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, describe, test } from "node:test";
import {
  Keypair,
  SorobanDataBuilder,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  Ed25519Signer,
  SettlementError,
  SorobanSettlementAdapter,
  type SorobanSettlementOptions,
  bytesToHex,
  computeChannelId,
  createWireDomain,
  signReserveAuth,
  signTopUpAuth,
} from "../src/index.js";

const PASSPHRASE = "Test SDF Network ; September 2015";
const CHANNELS = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
const DEPOSITS = StrKey.encodeContract(Buffer.alloc(32, 7));
const domain = createWireDomain(PASSPHRASE, CHANNELS);
const buyer = Ed25519Signer.fromSeedHex("11".repeat(32));
const sellerKeys = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 0x33));
const salt = Buffer.alloc(16, 0x5a);
const channelIdHex = computeChannelId(buyer.publicKeyHex, sellerKeys.publicKey(), salt);

const reserve = signReserveAuth(buyer, domain, {
  buyer: buyer.stellarAddress,
  seller: sellerKeys.publicKey(),
  channelIdHex,
  channelSaltHex: bytesToHex(salt),
  maxAmountStroops: 5_000_000n,
  deadlineLedger: 1_060,
  sessionTtlLedgers: 17_280,
  reserveNonce: 0n,
});

// --- A small chain, and RPC servers in front of it --------------------------

const bytes = (hex: string) => nativeToScVal(Buffer.from(hex, "hex"), { type: "bytes" });
const address = (value: string) => nativeToScVal(value, { type: "address" });
const u32 = (value: number) => nativeToScVal(value, { type: "u32" });

function channelScVal(status: number, reservedStroops: bigint): xdr.ScVal {
  const fields = {
    buyer: address(buyer.stellarAddress),
    buyer_ed25519_pk: bytes(buyer.publicKeyHex),
    channel_id: bytes(channelIdHex),
    close_requested_ledger: u32(0),
    expiry_ledger: u32(18_280),
    highest_seq: nativeToScVal(0n, { type: "u64" }),
    opened_ledger: u32(1_000),
    reserved_stroops: nativeToScVal(reservedStroops, { type: "i128" }),
    seller: address(sellerKeys.publicKey()),
    status: u32(status),
  };
  return xdr.ScVal.scvMap(
    Object.entries(fields).map(([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })),
  );
}

const accountXdr = xdr.LedgerEntryData.account(
  new xdr.AccountEntry({
    accountId: sellerKeys.xdrPublicKey(),
    balance: 100_000_000n,
    seqNum: 41n,
    numSubEntries: 0,
    inflationDest: null,
    flags: 0,
    homeDomain: "",
    thresholds: new Uint8Array([1, 0, 0, 0]),
    signers: [],
    ext: xdr.AccountEntryExt.v0(),
  }),
).toXdr("base64");
const accountKeyXdr = xdr.LedgerKey.account(
  new xdr.LedgerKeyAccount({ accountId: sellerKeys.xdrPublicKey() }),
).toXdr("base64");
const metaXdr = new xdr.TransactionMetaV3({
  ext: xdr.ExtensionPoint.v0(),
  txChangesBefore: [],
  operations: [],
  txChangesAfter: [],
  sorobanMeta: null,
});
const resultXdr = new xdr.TransactionResult({
  feeCharged: 100n,
  result: xdr.TransactionResultResult.txSuccess([]),
  ext: xdr.TransactionResultExt.v0(),
}).toXdr("base64");

function decode(transactionXdr: string) {
  const tx = TransactionBuilder.fromXDR(transactionXdr, PASSPHRASE);
  if ("innerTransaction" in tx) throw new Error("unexpected fee bump");
  const [operation] = tx.operations;
  if (operation?.type !== "invokeHostFunction" || operation.func.type !== "hostFunctionTypeInvokeContract") {
    throw new Error("unexpected operation");
  }
  const { functionName, args } = operation.func.value;
  return { hash: bytesToHex(tx.hash()), maxTime: Number(tx.timeBounds?.maxTime), fn: functionName.toString(), args };
}

/** Status of the one channel, by what was sent. Null until it is opened. */
class Chain {
  channel: { status: number; reserved: bigint } | null = { status: 0, reserved: 5_000_000n };
  approved = true;
  /** Every transaction as it was sent, by its hash. */
  readonly landed = new Map<string, string>();

  apply(transactionXdr: string): void {
    const { hash, fn } = decode(transactionXdr);
    if (this.landed.has(hash)) return;
    this.landed.set(hash, transactionXdr);
    if (fn === "open_channel") this.channel = { status: 0, reserved: 5_000_000n };
    if (fn === "top_up_channel") this.channel!.reserved = 6_000_000n;
    if (fn === "request_close") this.channel!.status = 1;
    if (fn === "cancel_channel" || fn === "finalize_timeout_close") this.channel!.status = 2;
  }
}

type Trouble = "hang" | "cut" | { status: number } | { error: { code: number; message: string } };

class MockRpc {
  /** RPC methods asked for, and for simulations the contract function. */
  readonly calls: string[] = [];
  /** Comes in place of the real answer, as long as it returns something. */
  trouble: (call: string, nth: number) => Trouble | undefined = () => undefined;
  /** How many reads of the channel still miss the last transaction. */
  staleReads = 0;
  /** Never shows a transaction, as if none ever landed. */
  blind = false;
  /** Comes in place of the real status of a sent transaction. */
  sendStatus: "ERROR" | null = null;
  /** Takes transactions and passes them on, but never says so. */
  swallowsSends = false;
  readonly #server = createServer((req, res) => void this.#serve(req, res));

  constructor(readonly chain = new Chain()) {}

  async start(t: TestContext): Promise<this> {
    await new Promise<void>((resolve) => this.#server.listen(0, "127.0.0.1", resolve));
    t.after(() => {
      this.#server.closeAllConnections();
      this.#server.close();
    });
    return this;
  }

  get url(): string {
    return `http://127.0.0.1:${(this.#server.address() as AddressInfo).port}`;
  }

  count(call: string): number {
    return this.calls.filter((c) => c === call).length;
  }

  async #serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { id, method, params } = JSON.parse(body);
    const call = method === "simulateTransaction" ? decode(params.transaction).fn : method;
    this.calls.push(call);
    const trouble = this.trouble(call, this.count(call));
    if (this.swallowsSends && method === "sendTransaction") return this.chain.apply(params.transaction);
    if (trouble === "hang") return;
    if (trouble === "cut") return void req.socket.destroy();
    if (trouble && "status" in trouble) return void res.writeHead(trouble.status).end("trouble");
    const answer = trouble ?? { result: this.#answer(method, call, params) };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ jsonrpc: "2.0", id, ...answer }));
  }

  #answer(method: string, call: string, params: { transaction: string; hash: string }): unknown {
    const { chain } = this;
    switch (method) {
      case "getLedgerEntries":
        return { latestLedger: 1_000, entries: [{ key: accountKeyXdr, xdr: accountXdr, lastModifiedLedgerSeq: 1 }] };
      case "sendTransaction": {
        const { hash } = decode(params.transaction);
        const status = this.sendStatus ?? (chain.landed.has(hash) ? "DUPLICATE" : "PENDING");
        if (status !== "ERROR") chain.apply(params.transaction);
        return { status, hash, latestLedger: 1_000, latestLedgerCloseTime: 1 };
      }
      case "getTransaction": {
        const envelopeXdr = this.blind ? undefined : chain.landed.get(params.hash);
        const status = envelopeXdr ? "SUCCESS" : "NOT_FOUND";
        const resultMetaXdr = xdr.TransactionMeta.v3(metaXdr).toXdr("base64");
        return { status, latestLedger: 1_000, ...(envelopeXdr ? { envelopeXdr, resultXdr, resultMetaXdr } : {}) };
      }
      default:
        return this.#simulate(call);
    }
  }

  #simulate(fn: string): unknown {
    const fails = (code: number) => ({ latestLedger: 1_000, error: `HostError: Error(Contract, #${code})` });
    const returns = (value: xdr.ScVal) => ({
      latestLedger: 1_000,
      minResourceFee: "100",
      transactionData: new SorobanDataBuilder().build().toXdr("base64"),
      results: [{ auth: [], xdr: value.toXdr("base64") }],
      events: [],
    });
    if (fn === "is_module_approved") return returns(nativeToScVal(this.chain.approved));
    if (fn !== "get_channel") return returns(xdr.ScVal.scvVoid());
    const stale = this.chain.landed.size > 0 && this.staleReads > 0;
    if (stale) this.staleReads -= 1;
    const { channel } = this.chain;
    return stale || !channel ? fails(12) : returns(channelScVal(channel.status, channel.reserved));
  }
}

function adapterOn(servers: MockRpc[], options: Partial<SorobanSettlementOptions> = {}): SorobanSettlementAdapter {
  const [first, ...rest] = servers.map((server) => server.url);
  return new SorobanSettlementAdapter({
    chain: "stellar-testnet",
    rpcUrl: first!,
    fallbackRpcUrls: rest,
    networkPassphrase: PASSPHRASE,
    channelsContractId: CHANNELS,
    depositsContractId: DEPOSITS,
    sellerSecret: sellerKeys.secret(),
    ...options,
  });
}

const failsWith = (code: string) => (err: unknown) => err instanceof SettlementError && err.code === code;

async function timed<T>(run: Promise<T>): Promise<{ result: PromiseSettledResult<T>; ms: number }> {
  const start = performance.now();
  const [result] = await Promise.allSettled([run]);
  return { result: result!, ms: performance.now() - start };
}

// Most of these wait for a timer, so they run side by side.
describe("the Soroban adapter", { concurrency: true }, () => {
  // --- Timeouts and failover --------------------------------------------------

  test("a hung RPC server costs one timeout, and then the next one is used", async (t) => {
    const hung = await new MockRpc().start(t);
    hung.trouble = () => "hang";
    const healthy = await new MockRpc().start(t);
    const adapter = adapterOn([hung, healthy], { rpcTimeoutMs: 200 });

    const first = await timed(adapter.getChannel(channelIdHex));
    assert.equal(first.result.status, "fulfilled");
    assert.ok(first.ms >= 190 && first.ms < 1_500, `took ${first.ms} ms`);
    await adapter.getChannel(channelIdHex);
    assert.equal(hung.calls.length, 1, "the server that answered last is asked first");
  });

  test("only busy, slow and unreachable servers are asked again", async (t) => {
    const busy = { error: { code: -32_004, message: "preflight queue full" } };
    const ask = async (trouble: Trouble) => {
      const server = await new MockRpc().start(t);
      server.trouble = (_call, nth) => (nth === 1 ? trouble : undefined);
      const { result } = await timed(adapterOn([server], { rpcTimeoutMs: 200 }).getChannel(channelIdHex));
      return { result, calls: server.calls.length };
    };
    const again = [busy, "hang", "cut", { status: 503 }, { status: 429 }] as const;
    for (const [i, { result, calls }] of (await Promise.all(again.map(ask))).entries()) {
      assert.deepEqual([result.status, calls], ["fulfilled", 2], JSON.stringify(again[i]));
    }
    const once = [
      [{ error: { code: -32_602, message: "invalid params" } }, "rejected"],
      [{ error: { code: -32_603, message: "internal error" } }, "unavailable"],
      [{ status: 403 }, "unavailable"],
    ] as const;
    for (const [trouble, code] of once) {
      const { result, calls } = await ask(trouble);
      assert.equal(calls, 1, JSON.stringify(trouble));
      assert.ok(result.status === "rejected" && failsWith(code)(result.reason), JSON.stringify(trouble));
    }
  });

  test("a server that refuses us is passed over, but a refused call is not taken elsewhere", async (t) => {
    const first = await new MockRpc().start(t);
    const second = await new MockRpc().start(t);
    first.trouble = () => ({ status: 403 });
    assert.ok(await adapterOn([first, second]).getChannel(channelIdHex));
    first.trouble = () => ({ error: { code: -32_602, message: "invalid params" } });
    await assert.rejects(adapterOn([first, second]).getChannel(channelIdHex), failsWith("rejected"));
    assert.equal(second.calls.length, 1);
  });

  test("a hung RPC server cannot hold up the queue past the deadline", async (t) => {
    const server = await new MockRpc().start(t);
    const adapter = adapterOn([server], { rpcTimeoutMs: 10_000, txDeadlineMs: 2_500 });
    server.trouble = (call) => (call === "getLedgerEntries" ? "hang" : undefined);
    const stuck = timed(adapter.cancelChannel(channelIdHex));
    const waiting = timed(adapter.cancelChannel(channelIdHex));
    const { result, ms } = await stuck;
    assert.ok(result.status === "rejected" && failsWith("unavailable")(result.reason));
    assert.ok(ms < 2_700, `gave up after ${ms} ms`);
    server.trouble = () => undefined;
    assert.equal((await waiting).result.status, "fulfilled", "the queue moves on");
    assert.equal(server.chain.landed.size, 1);
  });

  test("a transaction that never shows up has expired when the adapter gives up", async (t) => {
    const server = await new MockRpc().start(t);
    server.blind = true;
    const adapter = adapterOn([server], { txDeadlineMs: 3_000 });
    const { result, ms } = await timed(adapter.cancelChannel(channelIdHex));
    const gaveUpAt = Date.now();
    assert.ok(result.status === "rejected" && failsWith("unavailable")(result.reason));
    assert.ok(ms > 2_500 && ms < 3_500, `gave up after ${ms} ms`);
    const [[hash, sent]] = [...server.chain.landed] as [[string, string]];
    assert.equal((result.reason as SettlementError).txHash, hash);
    assert.ok(decode(sent).maxTime * 1_000 < gaveUpAt, "it can no longer land");
  });

  test("another server gets the very same transaction, and its refusal of a copy is no failure", async (t) => {
    const chain = new Chain();
    const first = await new MockRpc(chain).start(t);
    const second = await new MockRpc(chain).start(t);
    // The first one's answer never arrives. By the time the second is asked, the sequence number is used.
    first.swallowsSends = true;
    second.sendStatus = "ERROR";
    const adapter = adapterOn([first, second], { rpcTimeoutMs: 200 });
    const { txHash } = await adapter.cancelChannel(channelIdHex);
    assert.deepEqual([...chain.landed.keys()], [txHash]);
    assert.equal(second.count("sendTransaction"), 1);
  });

  test("a transaction that a server refuses outright is not sent again", async (t) => {
    const first = await new MockRpc().start(t);
    const second = await new MockRpc().start(t);
    first.sendStatus = "ERROR";
    await assert.rejects(adapterOn([first, second]).cancelChannel(channelIdHex), failsWith("rejected"));
    assert.deepEqual([first.count("sendTransaction"), second.calls.length], [1, 0]);
  });

  // --- Opening and topping up -------------------------------------------------

  test("open_channel gets the reserve, the channel's salt and the signature, in this order", async (t) => {
    const server = await new MockRpc().start(t);
    server.chain.channel = null;
    const { value, txHash } = await adapterOn([server]).openChannel(reserve);
    assert.equal(value.channelIdHex, channelIdHex);
    const { fn, args } = decode(server.chain.landed.get(txHash!)!);
    assert.equal(fn, "open_channel");
    assert.equal(args.length, 3);
    assert.equal(bytesToHex(scValToNative(args[0]!).channel_id), channelIdHex);
    assert.equal(bytesToHex(scValToNative(args[1]!)), bytesToHex(salt));
    assert.equal(bytesToHex(scValToNative(args[2]!)), reserve.signatureHex);
  });

  test("a server that lags behind a confirmed transaction gets a few seconds to catch up", async (t) => {
    const open = async (staleReads: number) => {
      const server = await new MockRpc().start(t);
      server.chain.channel = null;
      server.staleReads = staleReads;
      return timed(adapterOn([server]).openChannel(reserve));
    };
    const topUp = async () => {
      const server = await new MockRpc().start(t);
      server.staleReads = 0;
      const fields = { channelIdHex, newReservedStroops: 6_000_000n, deadlineLedger: 1_060, seller: reserve.seller };
      return adapterOn([server]).topUpChannel(signTopUpAuth(buyer, domain, fields));
    };
    const [late, never, raised] = await Promise.all([open(2), open(1_000), topUp()]);
    assert.ok(late.result.status === "fulfilled" && late.result.value.txHash);
    assert.ok(never.result.status === "rejected");
    const error = never.result.reason as SettlementError;
    assert.deepEqual([error.code, error.retryable], ["unavailable", true]);
    assert.ok(error.txHash);
    assert.ok(never.ms >= 3_000 && never.ms < 6_500, `gave up after ${never.ms} ms`);
    assert.equal(raised.value.reservedStroops, 6_000_000n);
  });

  test("an open whose buyer left is not sent, before its turn or just before it goes out", async (t) => {
    const server = await new MockRpc().start(t);
    const adapter = adapterOn([server], { rpcTimeoutMs: 400 });
    const other = await new MockRpc().start(t);
    other.chain.channel = null;

    // Behind another transaction in the queue.
    const queued = new AbortController();
    server.trouble = (call, nth) => (call === "getLedgerEntries" && nth === 1 ? "hang" : undefined);
    const ahead = adapter.cancelChannel(channelIdHex);
    while (server.count("getLedgerEntries") === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    server.chain.channel = null;
    const waiting = adapter.openChannel(reserve, { signal: queued.signal });
    waiting.catch(() => {});
    while (server.count("get_channel") < 2) await new Promise((resolve) => setTimeout(resolve, 5));
    queued.abort();
    server.chain.channel = { status: 0, reserved: 5_000_000n };
    await ahead;
    await assert.rejects(waiting, { name: "AbortError" });
    assert.equal(server.count("open_channel"), 0);

    // While the transaction is being prepared.
    const preparing = new AbortController();
    other.trouble = (call) => {
      if (call === "open_channel") preparing.abort();
      return undefined;
    };
    await assert.rejects(adapterOn([other]).openChannel(reserve, { signal: preparing.signal }), { name: "AbortError" });
    assert.deepEqual([other.count("open_channel"), other.count("sendTransaction")], [1, 0]);
  });

  // --- Approval and refunds ---------------------------------------------------

  test("approval is read from the deposits contract", async (t) => {
    const server = await new MockRpc().start(t);
    const adapter = adapterOn([server]);
    assert.equal(await adapter.isModuleApproved(buyer.stellarAddress), true);
    server.chain.approved = false;
    assert.equal(await adapter.isModuleApproved(buyer.stellarAddress), false);
  });

  test("a refund is requested and finished once each", async (t) => {
    const server = await new MockRpc().start(t);
    const adapter = adapterOn([server]);
    assert.ok((await adapter.requestClose(channelIdHex)).txHash);
    assert.equal((await adapter.requestClose(channelIdHex)).txHash, null, "already requested");
    assert.ok((await adapter.finalizeTimeoutClose(channelIdHex)).txHash);
    assert.equal((await adapter.finalizeTimeoutClose(channelIdHex)).txHash, null, "already refunded");
    const sent = [...server.chain.landed.values()].map((transaction) => decode(transaction));
    assert.deepEqual(sent.map(({ fn }) => fn), ["request_close", "finalize_timeout_close"]);
    for (const { args } of sent) assert.equal(bytesToHex(scValToNative(args[0]!)), channelIdHex);
  });
});
