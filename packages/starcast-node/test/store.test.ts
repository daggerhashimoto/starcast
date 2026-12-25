import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { Ed25519Signer, type SettlementAdapter, ZERO_USAGE } from "@starcast/protocol";
import {
  ChannelBook,
  type ChannelState,
  DEFAULT_SELLER_POLICY,
  FileChannelStore,
  type Turn,
  readNodeConfig,
  readSellerSecret,
} from "../src/index.js";
import { offering } from "./support.js";

async function folder(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), "starcast-store-"));
  t.after(() => rm(path, { recursive: true }));
  return path;
}

const state = (id: string, change: Partial<ChannelState> = {}): ChannelState => ({
  channelIdHex: id.repeat(64),
  buyer: "GBUYER",
  buyerPkHex: "ab".repeat(32),
  reservedStroops: 2n ** 70n,
  expiryLedger: 12,
  cumulativeNusd: 12_345n,
  lastSeq: 3n,
  unpaid: [],
  voucher: {
    channelIdHex: id.repeat(64),
    seq: 3n,
    cumulativeAmountStroops: 124n,
    usageHashHex: "00".repeat(32),
    receiptHashHex: "11".repeat(32),
    signatureHex: "22".repeat(64),
  },
  recentRequests: [["12345678n", 1_798_140_000]],
  lastUsedAt: 5,
  closing: false,
  ...change,
});

test("channels come back from disk as they were", async (t) => {
  const path = join(await folder(t), "channels");
  const store = new FileChannelStore(path);
  assert.deepEqual(await store.load(), []);
  await store.save(state("a"));
  await store.save(state("b", { voucher: null, closing: true }));
  const loaded = await new FileChannelStore(path).load();
  loaded.sort((x, y) => (x.channelIdHex < y.channelIdHex ? -1 : 1));
  assert.deepEqual(loaded, [state("a"), state("b", { voucher: null, closing: true })]);
  assert.equal((await stat(path)).mode & 0o777, 0o700);
  assert.equal((await stat(join(path, `${"a".repeat(64)}.json`))).mode & 0o777, 0o600);
  await store.delete("a".repeat(64));
  assert.deepEqual(await readdir(path), [`${"b".repeat(64)}.json`]);
});

test("a refunded channel is kept under a name that is not loaded again", async (t) => {
  const path = await folder(t);
  const store = new FileChannelStore(path);
  await store.save(state("a"));
  // Not on disk yet, as after a failed save.
  for (const id of ["a", "b"]) await store.archiveRefunded(state(id, { closing: true }));
  const archived = ["a", "b"].map((id) => `${id.repeat(64)}.refunded.json`);
  assert.deepEqual((await readdir(path)).sort(), archived);
  assert.equal((await stat(join(path, archived[0]!))).mode & 0o777, 0o600);
  assert.equal(JSON.parse(await readFile(join(path, archived[0]!), "utf8")).voucher.seq, "3");
  assert.deepEqual(await store.load(), []);
});

test("a turn that ends after its channel closed does not bring the channel back", async (t) => {
  const path = await folder(t);
  const store = new FileChannelStore(path);
  await store.save(state("a", { expiryLedger: 10_000 }));
  const settlement: Partial<SettlementAdapter> = {
    getLedger: async () => 1,
    getChannel: async () => ({ status: "close_requested" }) as Awaited<ReturnType<SettlementAdapter["getChannel"]>>,
    closeChannel: async () => ({ value: "settled", txHash: null }),
  };
  const book = new ChannelBook({
    signer: Ed25519Signer.random(),
    settlement: settlement as SettlementAdapter,
    store,
    policy: DEFAULT_SELLER_POLICY,
    now: Date.now,
    log: () => {},
  });
  await book.load();
  const channel = book.require("a".repeat(64));
  const turn: Turn = {
    requestId: "request-1",
    requestHash: "00".repeat(32),
    serviceId: offering.service_id,
    bodyBytes: 100,
    maxOutputTokens: 100,
    pricing: offering.pricing_nusd,
    ceilingNusd: 1n,
    cancel: new AbortController(),
  };
  await book.beginTurn(channel, turn);
  await book.sweep();
  assert.equal(turn.cancel.signal.aborted, true);
  assert.equal(book.size, 0);

  const usage = { ...ZERO_USAGE, output_tokens: 5 };
  await book.finishTurn(channel, turn, { usage, finishReason: "cancelled", responseHash: "00".repeat(32) });
  assert.deepEqual(await readdir(path), []);
});

test("the last of many writes at once is the one that stays", async (t) => {
  const path = await folder(t);
  const store = new FileChannelStore(path);
  await Promise.all(Array.from({ length: 30 }, (_, i) => store.save(state("a", { cumulativeNusd: BigInt(i) }))));
  assert.equal((await store.load())[0]!.cumulativeNusd, 29n);
  assert.equal((await readdir(path)).length, 1, "no temporary files are left");
});

test("the seller's key comes from the environment or a private file only", async (t) => {
  const secret = Keypair.random().secret();
  assert.equal(readSellerSecret({ STARCAST_NODE_SECRET: secret }), secret);
  assert.throws(() => readSellerSecret({}), /STARCAST_NODE_SECRET/);
  const path = join(await folder(t), "seller.key");
  writeFileSync(path, `${secret}\n`, { mode: 0o600 });
  assert.equal(readSellerSecret({ STARCAST_NODE_SECRET_FILE: path }), secret);
  chmodSync(path, 0o644);
  assert.throws(() => readSellerSecret({ STARCAST_NODE_SECRET_FILE: path }), /chmod 600/);

  const config = {
    directory_url: "https://directory.example.com",
    channels_contract: "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA",
    deposits_contract: "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA",
    plugins: [{ plugin: "external-http", base_url: "http://127.0.0.1:9000" }],
    policy: { min_reserve_stroops: "250000", idle_close_sec: 60, max_open_channels: 20 },
  };
  const options = readNodeConfig(config, secret);
  assert.equal(options.signer.stellarAddress, Keypair.fromSecret(secret).publicKey());
  assert.deepEqual(options.policy, { minReserveStroops: 250_000n, idleCloseMs: 60_000, maxOpenChannels: 20 });
  assert.throws(() => readNodeConfig({ ...config, policy: { max_open_channels: 721 } }, secret), /max_open_channels/);
  assert.throws(() => readNodeConfig({ ...config, seller_secret: secret }, secret), /does not belong/);
  assert.throws(() => readNodeConfig({ ...config, directory_url: "http://127.0.0.1:1" }, secret), /directory_url/);
  assert.throws(() => readNodeConfig({ ...config, chain: "stellar-mainnet" }, secret), /rpc_url/);
});
