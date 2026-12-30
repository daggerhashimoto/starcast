import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import {
  Ed25519Signer, HttpSellerTransport, SellerConnection, SellerResponseError, SettlementError,
  type PluginEvent, generateX25519KeyPair, ZERO_USAGE,
} from "@starcast/protocol";
import {
  FileChannelStore, MemoryChannelStore, StarcastNode, type StarcastNodeOptions, type SellerPlugin,
  changeInstructions, instructions, recoveryPlan, saveInstructions, sellerEarnings, sellerState,
} from "../src/index.js";
import { acquireWriter, writePrivate } from "../src/local_state.js";
import { qualifyGenerated } from "../src/qualify.js";
import { TESTNET, reviewStartup } from "../src/sell.js";
import {
  ask, createLedger, fundedBuyer, MockModel, MODEL, offering, openBuyerChannel, readAll, startMarket, waitFor,
} from "./support.js";

const config = { plugins: [{ plugin: "mock", offerings: [offering] }] };
const pricing = offering.pricing_nusd;
const file = async (dir: string, name: string) => JSON.parse(await readFile(join(dir, name), "utf8"));

async function operator(t: TestContext, plugin?: SellerPlugin) {
  const root = await mkdtemp(join(tmpdir(), "starcast-owner-"));
  const ledger = createLedger();
  const key = Keypair.random();
  const signer = Ed25519Signer.fromStellarSecret(key.secret());
  const dir = join(root, ledger.domain.channelsContractId, signer.stellarAddress);
  const buyer = fundedBuyer(ledger);
  const e2ee = generateX25519KeyPair();
  const model = new MockModel();
  const store = new FileChannelStore(dir, true);
  const options: StarcastNodeOptions = {
    plugins: [plugin ?? model], signer, settlement: ledger.adapterFor(signer.stellarAddress),
    operatorMs: 60_000, endpoint: { mode: "direct" }, e2ee, store,
  };
  const node = new StarcastNode(options);
  await node.start();
  t.after(async () => {
    await node.stop({ settle: false, drainMs: 0 });
    await rm(root, { recursive: true, force: true });
  });
  const connection = new SellerConnection(new HttpSellerTransport(node.publicUrl + "/v1"));
  const open = () => openBuyerChannel(ledger, buyer, node.sellerId, node.sellerAddress, {
    maxAmountStroops: 500_000n,
    seller: { address: node.sellerAddress, ed25519PkHex: node.sellerId, encryptionX25519PkHex: e2ee.publicKeyHex },
  });
  const change = async (action: string, extra: Partial<Parameters<typeof changeInstructions>[2]> = {}) => {
    const result = await changeInstructions(dir, config, { action, ...extra, apply: true });
    await node.checkOperations();
    return result;
  };
  return { dir, root, key, ledger, signer, buyer, open, connection, model, node, options, change, store };
}

const refusal = (code: string, expected?: string) => (error: unknown) => {
  assert.ok(error instanceof SellerResponseError, String(error));
  assert.equal(error.code, code);
  if (expected) assert.match(error.message, new RegExp(expected));
  return true;
};

test("pause blocks new encrypted work before dispatch but still accepts a late voucher and close", async (t) => {
  const { node, dir, connection, open, change, model, options, ledger, buyer } = await operator(t);
  const channel = open();
  const request = ask("private request");
  const prepared = channel.prepareInfer(request, pricing);
  const first = await readAll(await connection.infer(prepared));
  assert.ok(first.receipt);
  channel.acceptReceipt(first.receipt);
  const before = await sellerEarnings(options);
  assert.equal(before.open_receivable_stroops, "0");
  assert.equal(before.channels[0]!.receipts[0]!.covered, false);
  const preview = await changeInstructions(dir, config, { action: "pause" });
  assert.equal(preview.applied, false);
  assert.equal((await instructions(dir)).revision, 0);
  await change("pause");
  await assert.rejects(channel.infer(connection, ask("not dispatched"), pricing), refusal("overloaded", "not accepting"));
  assert.equal(model.requests.length, 1);
  await channel.pay(connection);
  const pending = await sellerEarnings(options);
  assert.equal(pending.open_receivable_stroops, first.receipt.cumulative_amount_stroops);
  assert.equal((await channel.close(connection)).status, "settled");
  assert.equal(node.openChannels, 0);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 0n);
  assert.equal((await file(dir, "status.json")).accepting, false);
  await change("resume");
  assert.equal((await file(dir, "status.json")).accepting, true);
});

test("new prices leave a running encrypted turn and its receipt alone, stale terms fail without rerun", async (t) => {
  const { model, open, connection, dir, change, options } = await operator(t);
  model.pieceDelayMs = 60;
  const channel = open();
  const pending = channel.infer(connection, ask("original terms"), pricing).then(readAll);
  await waitFor(() => model.requests.length > 0, "the first turn reaches the backend");
  const before = await instructions(dir);
  await change("price", { service: MODEL, input: "125", output: "510" });
  const first = await pending;
  assert.deepEqual(first.receipt!.pricing_nusd, pricing);
  await assert.rejects(channel.infer(connection, ask("old terms"), pricing), refusal("price_changed"));
  assert.equal(model.requests.length, 1);
  await assert.rejects(saveInstructions(dir, before, { mode: "paused" }), /changed/);
  model.pieceDelayMs = 0;
  const current = { ...pricing, input: 125, output: 510 };
  const second = await readAll(await channel.infer(connection, ask("current terms"), current));
  assert.deepEqual(second.receipt!.pricing_nusd, current);
  assert.equal((await file(dir, "manifest.json")).offerings[0].pricing_nusd.output, 510);
  await change("pause", { service: MODEL });
  await assert.rejects(channel.infer(connection, ask("paused model"), current), refusal("unknown_service"));
  await change("resume", { service: MODEL });
  assert.equal((await file(dir, "manifest.json")).offerings[0].pricing_nusd.output, 510);
  await change("settle", { channel: channel.channelIdHex });
  await waitFor(async () => (await instructions(dir)).settlement === null, "manual settlement");
  const result = await sellerEarnings(options);
  assert.equal(result.channels.length, 1);
  assert.equal(result.channels[0]!.receipts.length, 2);
  assert.equal(result.unmatched_settlements, 1);
  assert.equal(result.gross_settled_stroops, second.receipt!.cumulative_amount_stroops);
});

test("guided launch rechecks saved prices under ownership and permits a matching rate card", async (t) => {
  const { dir, node, options } = await operator(t);
  await node.stop({ settle: false });
  const guided = { ...config, onboarding: { source: "local" } };
  const reviewed = { ...options, store: new FileChannelStore(dir, true), requireState: true };
  assert.equal(await reviewStartup(guided, reviewed), null);

  // A new override arrives between the off-line preview and acquiring the seller writer.
  const rates = join(dir, "rates.json");
  const cacheMismatch = { ...pricing, cache_read: pricing.cache_read + 1 };
  await writePrivate(rates, JSON.stringify(cacheMismatch));
  await changeInstructions(dir, config, { action: "price", service: MODEL, rates, apply: true });
  await assert.rejects(reviewStartup(guided, { ...reviewed }), /Saved rates differ/);
  const restored = new StarcastNode(reviewed);
  await restored.start();
  try {
    assert.equal(await file(dir, "manifest.json"), null);
    assert.deepEqual((await file(dir, "status.json")).withheld_for_price, [MODEL]);
    await changeInstructions(dir, config, { action: "pause", apply: true });
    await restored.checkOperations();
    await changeInstructions(dir, config, { action: "resume", apply: true });
    await restored.checkOperations();
    assert.equal((await file(dir, "status.json")).accepting, false);
    await writePrivate(rates, JSON.stringify(pricing));
    await changeInstructions(dir, config, { action: "price", service: MODEL, rates, apply: true });
    await restored.checkOperations();
    assert.deepEqual((await file(dir, "status.json")).withheld_for_price, []);
    assert.deepEqual((await file(dir, "manifest.json")).offerings[0].pricing_nusd, pricing);
  } finally { await restored.stop({ settle: false }); }

  const matched = { ...options, store: new FileChannelStore(dir, true), requireState: true };
  assert.equal(await reviewStartup(guided, matched), null);
  const restarted = new StarcastNode(matched);
  await restarted.start();
  try {
    assert.equal((await file(dir, "status.json")).accepting, true);
    // Explicit repricing under the running owner remains effective.
    await changeInstructions(dir, config, { action: "price", service: MODEL, input: "150", output: "600", apply: true });
    await restarted.checkOperations();
    assert.equal((await file(dir, "manifest.json")).offerings[0].pricing_nusd.output, 600);
  } finally { await restarted.stop({ settle: false }); }
});

test("a stale price withholds new work during recovery without losing a late voucher", async (t) => {
  const { dir, node, connection, open, change, model, options, ledger, buyer } = await operator(t);
  const channel = open();
  const turn = await readAll(await connection.infer(channel.prepareInfer(ask("original terms"), pricing)));
  assert.ok(turn.receipt);
  channel.acceptReceipt(turn.receipt);
  await change("price", { service: MODEL, input: "125", output: "510" });
  await node.stop({ settle: false });
  const launch = { ...options, store: new FileChannelStore(dir, true), requireState: true, qualifyOnAdmission: true };
  const recovery = await reviewStartup({ ...config, onboarding: { source: "local" } }, launch);
  assert.deepEqual(recovery, {
    operation: "seller_recovery", mode: "accepting", open_channels: 1, pending_openings: 0, withheld_for_price: [MODEL],
  });
  const restored = new StarcastNode(launch);
  await restored.start();
  try {
    await restored.heartbeat();
    const reconnected = new SellerConnection(new HttpSellerTransport(restored.publicUrl + "/v1"));
    assert.equal(await file(dir, "manifest.json"), null);
    assert.equal((await file(dir, "status.json")).accepting, false);
    await channel.pay(reconnected);
    await assert.rejects(channel.infer(reconnected, ask("must not dispatch"), pricing), refusal("unknown_service"));
    assert.equal(model.requests.length, 1);
    assert.equal((await channel.close(reconnected)).status, "settled");
    assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 0n);
    const report = await sellerEarnings(launch);
    assert.equal(report.gross_settled_stroops, turn.receipt.cumulative_amount_stroops);
    assert.deepEqual(report.channels[0]!.receipts[0]!.pricing_nusd, pricing);
  } finally { await restored.stop({ settle: false }); }
});

test("a drain instruction and the latest voucher survive restart, retire cannot admit again", async (t) => {
  const { dir, node, connection, open, options, store, ledger, buyer } = await operator(t);
  const channel = open();
  await readAll(await channel.infer(connection, ask("drain after this"), pricing));
  await node.stop({ settle: false });
  assert.equal((await store.load())[0]!.voucher!.seq, 1n);
  await changeInstructions(dir, config, { action: "drain", apply: true });
  const restored = new StarcastNode({ ...options, store: new FileChannelStore(dir, true), requireState: true });
  await restored.start();
  try {
    await waitFor(async () => (await instructions(dir)).mode === "paused", "drained and remained paused");
    await restored.checkOperations();
    assert.equal((await file(dir, "status.json")).accepting, false);
    assert.equal(restored.openChannels, 0);
    assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 0n);
    assert.equal((await store.history())[0]!.final!.gross_stroops, String(channel.voucher!.cumulativeAmountStroops));
    await changeInstructions(dir, config, { action: "retire", apply: true });
    await restored.checkOperations();
    await waitFor(async () => (await instructions(dir)).mode === "retired", "permanent retirement");
    await assert.rejects(changeInstructions(dir, config, { action: "resume", apply: true }), /cannot resume/);
  } finally { await restored.stop({ settle: false }); }
});

test("V04 recovery restores a paused model, drains the signed total after a crash and reconciles one payout", async (t) => {
  const rate = (output: number) => ({ ...pricing, input: 0, cache_read: 0, cache_write: 0, output });
  const one = { ...offering, pricing_nusd: rate(101_660) };
  const two = { ...offering, service_id: MODEL + "@next", aliases: [], pricing_nusd: rate(500_000) };
  const models = [one, two];
  const calls: string[] = [];
  const plugin: SellerPlugin = {
    name: "local", health: async () => ({ ok: true, queue_depth: 0 }), offerings: async () => models,
    async *infer(request): AsyncGenerator<PluginEvent> {
      calls.push(request.service_id);
      yield { type: "delta", text: "ok" };
      yield { type: "usage", ...ZERO_USAGE, input_tokens: 2, output_tokens: 1 };
      yield { type: "done", finish_reason: "stop" };
    },
  };
  const { dir, root, key, node, ledger, signer, buyer, open, options, connection, store } = await operator(t, plugin);
  const channel = open();
  const infer = (spec: typeof one) => channel.infer(connection, ask("private", {
    service_id: spec.service_id, max_output_tokens: 1,
  }), spec.pricing_nusd).then(readAll);
  const first = await infer(one);
  assert.equal(first.receipt!.cumulative_amount_stroops, "1017");
  const source = { plugins: [{ plugin: "vllm", offerings: models }] };
  await changeInstructions(dir, source, { action: "pause", service: one.service_id, apply: true });
  await changeInstructions(dir, source, { action: "price", service: two.service_id, input: "0", output: "1412200", apply: true });
  await node.checkOperations();
  await assert.rejects(infer(one), refusal("unknown_service"));
  await assert.rejects(infer(two), refusal("price_changed"));
  const second = await infer({ ...two, pricing_nusd: rate(1_412_200) });
  assert.equal(second.receipt!.cumulative_amount_stroops, "15139");
  assert.deepEqual(calls, [one.service_id, two.service_id]);
  await node.stop({ settle: false });
  const openReport = await sellerEarnings(options);
  assert.equal(openReport.open_receivable_stroops, "15139");
  assert.deepEqual(openReport.channels[0]!.receipts.map((r) => r.pricing_nusd?.output), [101_660, 1_412_200]);
  await changeInstructions(dir, source, { action: "drain", apply: true });
  assert.equal((await recoveryPlan(options))?.mode, "draining");

  // Start the actual daemon on the same volume, then kill it during the first
  // ledger read. No live RPC, account setup, model calls or transaction submission.
  let modelCalls = 0;
  const rpc = createServer((request, response) => {
    if (request.url === "/rpc") return; // No reply before the simulated crash.
    modelCalls++;
    response.writeHead(503).end();
  });
  rpc.listen(0, "127.0.0.1");
  await once(rpc, "listening");
  t.after(() => { rpc.closeAllConnections(); rpc.close(); });
  const base = "http://127.0.0.1:" + (rpc.address() as AddressInfo).port;
  const configPath = join(root, "config.json");
  await writePrivate(configPath, JSON.stringify({
    onboarding: { source: "local" }, data_dir: root, chain: TESTNET.chain,
    rpc_url: base + "/rpc", channels_contract: ledger.domain.channelsContractId, deposits_contract: TESTNET.depositsContract,
    endpoint: { mode: "direct", port: 0, public_url: base }, plugins: [{ ...source.plugins[0], base_url: base + "/v1" }],
  }));
  const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const args = [entry, "--config", configPath, "--require-state"];
  const env = { HOME: root, STARCAST_NODE_SECRET: key.secret() };
  const { stdout } = await promisify(execFile)(process.execPath, [...args, "--check"], { env });
  assert.deepEqual(JSON.parse(stdout), {
    operation: "seller_recovery", mode: "draining", open_channels: 1, pending_openings: 0, withheld_for_price: [two.service_id],
  });
  const request = once(rpc, "request", { signal: AbortSignal.timeout(30_000) });
  const child = spawn(process.execPath, args, { env, stdio: "ignore" });
  const exited = once(child, "exit");
  try {
    const [received] = await Promise.race([request, exited.then(() => { throw new Error("Recovery stopped before settlement"); })]);
    assert.equal(received.url, "/rpc", "draining cannot issue local test calls");
    assert.equal(modelCalls, 0);
    assert.equal((await store.load())[0]!.settlementAttempts, 1);
    assert.equal((await file(dir, "status.json")).accepting, false);
  } finally {
    child.kill("SIGKILL");
    await exited;
  }
  assert.equal((await file(dir, "seller.lock")).pid, child.pid);
  const pending = await sellerEarnings(options);
  assert.equal(pending.open_receivable_stroops, "0");
  assert.equal(pending.pending_settlement_stroops, "15139");
  assert.equal(pending.channels[0]!.seller_payout_stroops, null);
  assert.equal(pending.uncollected_stroops, "0");

  // The ledger applies the next close but its acknowledgement is lost. A
  // subsequent retry only learns the result. Neither payment nor fee repeats.
  let tx: string | null = null;
  const adapter = ledger.adapterFor(signer.stellarAddress);
  const close = adapter.closeChannel.bind(adapter);
  adapter.closeChannel = async (voucher) => {
    const result = await close(voucher);
    if (result.txHash) {
      tx = result.txHash;
      throw new SettlementError("unavailable", "Fixture lost close acknowledgement");
    }
    return result;
  };
  let now = Date.now();
  const restarted = new StarcastNode({ ...options, now: () => now, settlement: adapter,
    store: new FileChannelStore(dir, true), requireState: true, qualifyOnAdmission: true });
  await restarted.start();
  try {
    await waitFor(async () => (await store.load())[0]?.lastSettlementFailure === "unavailable", "unknown close result");
    assert.equal((await sellerEarnings(options)).pending_settlement_stroops, "15139");
    assert.equal((await instructions(dir)).mode, "draining");
    await restarted.sweep();
    now += 6_000;
    await restarted.checkOperations();
    await waitFor(async () => (await instructions(dir)).mode === "paused", "drain after ambiguous close");
    assert.equal(restarted.openChannels, 0);
    assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 0n);
    assert.equal(ledger.payouts.get(signer.stellarAddress), 14_761n);
    assert.equal(ledger.treasury, 378n);
    assert.deepEqual(calls, [one.service_id, two.service_id]);
    const saved = await instructions(dir);
    assert.deepEqual(saved.paused, [one.service_id]);
    assert.equal(saved.prices[two.service_id]!.output, 1_412_200);
    const [closed] = await store.history();
    const ref = { network: adapter.chain, contract: adapter.domain.channelsContractId, history_complete: true, stale: false };
    const event = { event_id: "fixture", type: "channel_settled", tx_hash: tx, seq: "2", spent_stroops: "15139",
      seller_payout_stroops: "14761", protocol_fee_stroops: "378", treasury_deferred: true,
      receipt_hash: closed!.voucher!.receiptHashHex, usage_hash: closed!.voucher!.usageHashHex };
    const row = { ...ref, channel_id: channel.channelIdHex, buyer: buyer.stellarAddress, seller: signer.stellarAddress,
      status: "settled", reserved_stroops: "500000", released_stroops: "484861", reconciliation: "matched", events: [event] };
    const indexed = { ...ref, role: "seller", address: signer.stellarAddress, channels: [row] };
    const result = await sellerEarnings(options, { ledger: indexed });
    assert.equal(result.channels.length, 1);
    assert.equal(result.pending_settlement_stroops, "0");
    assert.equal(result.gross_settled_stroops, "15139");
    assert.equal(result.verified_fee_stroops, "378");
    assert.equal(result.verified_payout_stroops, "14761");
    assert.equal(result.channels[0]!.treasury_deferred, true);
    assert.deepEqual(result.channels[0]!.services?.map((r) => [r.service_id, r.gross_settled_stroops]),
      [[one.service_id, "1017"], [two.service_id, "14122"]]);
    assert.equal(result.channels[0]!.settlement_attempts, 3);
    for (const evidence of [{ ...indexed, role: "buyer" }, { ...indexed, address: buyer.stellarAddress },
      { ...indexed, channels: [{ ...row, released_stroops: "484862" }] },
      { ...indexed, channels: [{ ...row, events: [event, { type: "channel_timeout_refunded" }] }] }]) {
      const unknown = await sellerEarnings(options, { ledger: evidence });
      assert.equal(unknown.unmatched_settlements, 1);
      assert.equal(unknown.channels[0]!.seller_payout_stroops, null);
    }
  } finally { await restarted.stop({ settle: false }); }
});

test("receipt deltas round once, and an uncertain close cannot be replaced by a newer voucher", async (t) => {
  const { node, options, open, model, connection, buyer, ledger, store } = await operator(t);
  const first = { ...offering, pricing_nusd: { ...pricing, input: 0, output: 1, cache_read: 0, cache_write: 0 } };
  const second = { ...first, service_id: MODEL + "@other", aliases: [] };
  model.offered = [first, second];
  await node.heartbeat();
  const channel = open();
  for (const spec of [first, second]) {
    await readAll(await channel.infer(connection, ask("one", { service_id: spec.service_id }), spec.pricing_nusd));
  }
  const next = await readAll(await connection.infer(channel.prepareInfer(ask("late"), first.pricing_nusd)));
  const adapter = options.settlement;
  const close = adapter.closeChannel.bind(adapter);
  adapter.closeChannel = async (voucher) => {
    await close(voucher);
    throw new SettlementError("unavailable", "Confirmation lost");
  };
  ledger.requestClose(buyer.stellarAddress, channel.channelIdHex);
  await node.sweep();
  channel.acceptReceipt(next.receipt!);
  await assert.rejects(channel.pay(connection), refusal("settlement_unavailable"));
  adapter.closeChannel = close;
  await node.sweep();
  const [row] = (await sellerEarnings(options)).channels;
  assert.equal(row!.voucher_seq, "2");
  assert.equal(row!.gross_settled_stroops, "1");
  assert.deepEqual(row!.receipts.map((r) => r.turn_stroops), ["1", "0", "0"]);
  assert.deepEqual(row!.services?.map((s) => [s.service_id, s.receipt_count, s.gross_settled_stroops]),
    [[MODEL, 2, "1"], [second.service_id, 1, "0"]]);
  const [closed] = await store.history();
  for (const issued of [undefined, closed!.issued!.slice(1), closed!.issued!.slice().reverse(),
    closed!.issued!.map((r) => ({ ...r, turn_nusd: "1234" }))]) {
    const old = new MemoryChannelStore();
    await old.archiveClosed({ ...closed!, issued });
    const [incomplete] = (await sellerEarnings({ ...options, store: old })).channels;
    assert.equal(incomplete!.gross_settled_stroops, "1");
    assert.equal(incomplete!.attribution_complete, false);
    assert.equal(incomplete!.services, null);
    assert(incomplete!.receipts.every((r) => r.turn_stroops === null));
  }
});

test("one writer, matching state volume and valid operations are prerequisites for serving", async (t) => {
  const { node, options, dir, connection, open, change } = await operator(t);
  assert.ok((await sellerState(options, "require")).initialized);
  await assert.rejects(new StarcastNode(options).start(), /Another writer/);
  await change("pause");
  await rm(join(dir, "instructions.json"));
  await node.checkOperations();
  await assert.rejects(open().infer(connection, ask("lost instructions"), pricing), refusal("overloaded"));
  await node.stop({ settle: false });
  await rm(join(dir, "seller-state.json"));
  const restore = () => new StarcastNode({ ...options, requireState: true }).start();
  await assert.rejects(restore(), /Missing seller-state/);
  await writeFile(join(dir, "seller-state.json"), JSON.stringify({ version: 1, seller: "wrong-volume" }));
  await assert.rejects(restore(), /identity/);
  const owner = await acquireWriter(dir, "seller");
  await owner.release();
});

test("a durable directory withdrawal hides the offer while the tunnel stays available for close", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "starcast-withdraw-"));
  const store = new FileChannelStore(dir, true);
  const { discovery, connection, ledger, node, directoryUrl, clock } = await startMarket(t, { node: { store, operatorMs: 60_000 } });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [live] = await discovery.query({ model: MODEL });
  assert.ok(live);
  const buyer = fundedBuyer(ledger);
  const channel = openBuyerChannel(ledger, buyer, node.sellerId, node.sellerAddress);
  await readAll(await channel.infer(connection, ask("before withdrawal"), pricing));
  await changeInstructions(dir, config, { action: "pause", apply: true });
  await node.checkOperations();
  const response = await fetch(directoryUrl + "/v1/sellers/" + node.sellerId);
  assert.equal(response.status, 200);
  assert.equal((await response.json() as { paused: boolean }).paused, true);
  assert.deepEqual(await discovery.query({ model: MODEL }), []);
  assert.equal((await channel.close(connection)).status, "settled");
  clock.now += 2_000;
  await changeInstructions(dir, config, { action: "resume", apply: true });
  await node.checkOperations();
  assert.equal((await discovery.query({ model: MODEL })).length, 1);
  await node.stop({ settle: false });
});

test("a same-second relaunch honors withdrawal and qualifies each resumed service separately", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "starcast-relist-"));
  const ledger = createLedger();
  const plugin = new MockModel();
  const plain = MODEL + "@plain";
  plugin.offered = [{ ...offering, supports_tools: true }, {
    ...offering, service_id: plain, aliases: [], supports_tools: true,
  }];
  const local: string[] = [];
  const serve = plugin.infer.bind(plugin);
  plugin.infer = async function* (request, signal) {
    const messages = JSON.stringify(request.messages);
    if (request.tools || !/ORBIT|fee\(14\)|tool_result|one to fifty/.test(messages)) {
      plugin.behaviour = request.service_id === plain ? "bad_tools" : "good";
      yield* serve(request, signal);
      return;
    }
    local.push(request.service_id);
    const text = messages.includes("tool_result") ? "ORD-314" : messages.includes("fee(14)") ? "28" : "ORBIT";
    yield { type: "delta", text };
    yield { type: "usage", ...ZERO_USAGE, input_tokens: 3, output_tokens: 1 };
    yield { type: "done", finish_reason: "stop" };
  };
  const setup = { plugins: [{ plugin: "mock", offerings: plugin.offered }] };
  const { node, clock, directoryUrl, directory, discovery, seller } = await startMarket(t, {
    ledger, directory: { allowUnprobed: false, shopper: { identities: [fundedBuyer(ledger)], ledger: ledger.adapterFor("unused") } },
    node: { plugins: [plugin], store: new FileChannelStore(dir, true), operatorMs: 60_000, qualifyOnAdmission: true },
  });
  const status = async () => (await fetch(directoryUrl + "/v1/sellers/" + node.sellerId)).json() as Promise<{
    paused: boolean; online: boolean; manifest: { issued_at_unix: number };
    offerings: { status: string; service_id: string; last_probe_stroops: string | null; probe_max_stroops: string;
      evidence: { tools: string; next_probe_at_unix: number | null } }[];
  }>;
  assert.equal((await discovery.query({})).length, 0);
  await directory.runDueProbes();
  const first = await status();
  assert.deepEqual(first.offerings.map((o) => o.status).sort(), ["listed", "pending"]);
  const admitted = first.offerings.find((o) => o.status === "listed")!;
  assert(BigInt(admitted.last_probe_stroops!) > 0n);
  assert(BigInt(admitted.last_probe_stroops!) <= BigInt(admitted.probe_max_stroops));
  assert(admitted.evidence.next_probe_at_unix);
  assert.equal(first.offerings.find((o) => o.status === "pending")!.last_probe_stroops, null);
  await changeInstructions(dir, setup, { action: "pause", service: plain, apply: true });
  await changeInstructions(dir, setup, { action: "pause", apply: true });
  await node.checkOperations();
  assert.equal((await status()).paused, true);
  await node.stop({ settle: false });
  local.length = 0;
  const restored = new StarcastNode({
    signer: seller, settlement: ledger.adapterFor(seller.stellarAddress), requireState: true,
    store: new FileChannelStore(dir, true), plugins: [plugin], directoryUrl, operatorMs: 60_000,
    qualifyOnAdmission: true, now: () => clock.now,
  });
  await restored.start();
  try {
    await waitFor(async () => (await status()).online, "paused tunnel after restart");
    assert.deepEqual(local, []);
    await changeInstructions(dir, setup, { action: "resume", apply: true });
    await restored.checkOperations();
    const resumed = await status();
    assert.equal(resumed.paused, false);
    assert(resumed.manifest.issued_at_unix > first.manifest.issued_at_unix);
    assert.deepEqual(resumed.offerings.map((o) => o.service_id), [MODEL]);
    assert.deepEqual([...new Set(local)], [MODEL]);
    await changeInstructions(dir, setup, { action: "resume", service: plain, apply: true });
    await restored.checkOperations();
    const both = await status();
    assert.equal(both.offerings.find((o) => o.service_id === plain)!.evidence.tools, "unsupported");
    assert.notEqual(both.offerings.find((o) => o.service_id === MODEL)!.evidence.tools, "unsupported");
    assert.deepEqual((await file(dir, "status.json")).local_tests.map((r: { tools: string }) => r.tools), ["passed", "failed"]);
  } finally {
    await restored.stop({ settle: false });
    await rm(dir, { recursive: true, force: true });
  }
});

for (const refund of [true, false]) {
  test(refund ? "V05 buyer refund arrives first" : "V06 seller settles after request_close", async (t) => {
    const spec = { ...offering, pricing_nusd: { ...pricing, input: 0, output: 200_000, cache_write: 0, cache_read: 0 } };
    const plugin: SellerPlugin = {
      name: "offline", health: async () => ({ ok: true, queue_depth: 0 }), offerings: async () => [spec],
      async *infer(): AsyncGenerator<PluginEvent> {
        yield { type: "delta", text: "ok" };
        yield { type: "usage", ...ZERO_USAGE, input_tokens: 2, output_tokens: 1 };
        yield { type: "done", finish_reason: "stop" };
      },
    };
    const { node, open, ledger, buyer, options, connection, signer } = await operator(t, plugin);
    const channel = open();
    await readAll(await channel.infer(connection, ask("one", { max_output_tokens: 1 }), spec.pricing_nusd));
    ledger.requestClose(buyer.stellarAddress, channel.channelIdHex);
    if (refund) {
      ledger.sequence += 180;
      ledger.finalizeTimeoutClose(channel.channelIdHex);
    }
    await node.sweep();
    const exportLedger = {
      channel_id: channel.channelIdHex, seller_id: signer.publicKeyHex, service_id: MODEL,
      started_at_unix: 1, attempts: 1, successful_requests: 1, owed_stroops: "2000",
    };
    const result = await sellerEarnings(options, {
      probes: { source: "directory_probe", version: 1, network: options.settlement.chain,
        contract: options.settlement.domain.channelsContractId, channels: [exportLedger] },
      shim: { version: 1, source: "phala", attempts: [{
        id: "a".repeat(36), channel_id: channel.channelIdHex, held_nusd: "200000",
        result: { outcome: "late_error" }, invoice: null, source: "unclassified",
      }] },
    });
    const [row] = result.channels;
    assert.equal(row!.issued_stroops, "2000");
    assert.equal(row!.gross_settled_stroops, refund ? "0" : "2000");
    assert.equal(row!.status, refund ? "refunded" : "settled");
    assert.equal(row!.uncollected_stroops, refund ? "2000" : "0");
    assert.equal(row!.open_receivable_stroops, "0");
    assert.equal(row!.released_stroops, refund ? "500000" : "498000");
    assert.equal(row!.receipts[0]!.source, "directory_probe");
    assert.equal(result.shim!.attempts[0]!.source, "directory_probe");
    assert.equal(result.shim!.held_nusd, "200000");
    assert.equal(ledger.payouts.get(signer.stellarAddress) ?? 0n, refund ? 0n : 1950n);
    assert.equal(ledger.treasury, refund ? 0n : 50n);
  });
}

test("a self-operated backend must complete strict tools and consume a tool result to claim tool support", async () => {
  const model = new MockModel();
  const serve = model.infer.bind(model);
  model.offered = [{ ...offering, supports_tools: true }];
  model.infer = async function* (request, signal) {
    const serialized = JSON.stringify(request.messages);
    if (request.tools) { yield* serve(request, signal); return; }
    const text = serialized.includes("tool_result") ? "ORD-314" : serialized.includes("fee(14)") ? "28" : "ORBIT";
    yield { type: "delta", text };
    yield { type: "usage", ...ZERO_USAGE, input_tokens: 4, output_tokens: 2 };
    yield { type: "done", finish_reason: "stop" };
  };
  const options = { signer: Ed25519Signer.random(), settlement: createLedger().adapterFor("demo"), plugins: [model] };
  const [report] = await qualifyGenerated(options);
  assert.ok(report!.passed);
  assert.equal(report!.tools, "passed");
  assert.equal((await model.offerings())[0]!.supports_tools, true);
  model.behaviour = "bad_tools";
  const [withoutTools] = await qualifyGenerated(options);
  assert.ok(withoutTools!.passed);
  assert.equal(withoutTools!.tools, "failed");
  assert.equal((await model.offerings())[0]!.supports_tools, false);
});

test("a replacement lock owner cannot be silently overwritten", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "starcast-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const owner = await acquireWriter(dir, "seller");
  await writePrivate(join(dir, "seller.lock"), "{}");
  await assert.rejects(owner.check(), /lost ownership/);
  await assert.rejects(owner.release(), /lost ownership/);
});
