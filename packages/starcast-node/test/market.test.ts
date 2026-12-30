/** Buyer -> directory -> tunnel -> node -> model, and the money back the other way. */

import assert from "node:assert/strict";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { DirectoryServer } from "@starcast/directory";
import { InMemoryLedger, SettlementError, type StreamEvent } from "@starcast/protocol";
import { FileChannelStore, StarcastNode } from "../src/index.js";
import {
  type Behaviour,
  MODEL,
  ask,
  createLedger,
  domain,
  fundedBuyer,
  offering,
  openBuyerChannel,
  readAll,
  startMarket,
  waitFor,
} from "./support.js";

test("a buyer finds a seller, streams a reply over the tunnel, pays, and the seller is paid out", async (t) => {
  const { ledger, discovery, node, seller, model } = await startMarket(t);
  const buyer = fundedBuyer(ledger);

  const [candidate] = await discovery.query({ model: "QWEN3-30b", sort: "price" });
  assert.equal(candidate!.seller_id, node.sellerId);
  assert.equal(candidate!.manifest.endpoint_mode, "tunnel");
  const { pricing_nusd: pricing } = candidate!.offering;
  const connection = discovery.dial(candidate!);
  const channel = openBuyerChannel(ledger, buyer, candidate!.seller_id, candidate!.manifest.seller_address);

  const first = await readAll(await channel.infer(connection, ask("Hello from één buyer 👋"), pricing));
  assert.equal(first.text, "You said: Hello from één buyer 👋");
  assert.deepEqual(first.types.slice(-2), ["done", "receipt"]);
  assert.equal(first.receipt!.seq, "1");
  assert.equal(first.receipt!.turn_nusd, String(5 * 100 + 7 * 400));
  assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "active");
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 1_000_000n);

  const second = await readAll(await channel.infer(connection, ask("Again"), pricing));
  assert.equal(second.receipt!.seq, "2");
  assert.equal(second.receipt!.cumulative_nusd, String(3_300 + 100 + 3 * 400));
  assert.equal(channel.voucher!.cumulativeAmountStroops, 46n, "4600 nanodollars are 46 stroops");
  assert.equal(model.requests.length, 2);

  const ack = await channel.close(connection);
  assert.equal(ack.status, "settled");
  assert.equal(ack.spent_stroops, "46");
  assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "closed");
  const account = ledger.getBuyer(buyer.stellarAddress)!;
  assert.equal(account.lockedStroops, 0n);
  assert.equal(account.availableStroops, 50_000_000n - 46n);
  assert.equal(ledger.payouts.get(seller.stellarAddress)! + ledger.treasury, 46n);
  assert.equal((await channel.close(connection)).tx_hash, ack.tx_hash, "closing twice is harmless");
  await assert.rejects(channel.infer(connection, ask("Too late"), pricing), { code: "channel_closed" });
});

const { pricing_nusd: pricing } = offering;

// --- Secret shopper ----------------------------------------------------------

/** A market whose directory tests sellers before it lists them. */
async function startProbedMarket(t: TestContext, shopperFunds = 50_000_000n) {
  const ledger = createLedger();
  const identities = [fundedBuyer(ledger, shopperFunds), fundedBuyer(ledger, shopperFunds)];
  const market = await startMarket(t, {
    ledger,
    directory: { allowUnprobed: false, shopper: { identities, ledger: ledger.adapterFor("unused") } },
  });
  const { clock, directory, discovery, node } = market;
  return {
    ...market,
    identities,
    listed: async () => (await discovery.query({ model: MODEL })).length === 1,
    quality: () => directory.quality.get(node.sellerId, MODEL),
    /** Moves the clock past any waiting time and runs the probe that is then due. */
    probe: async () => {
      clock.now += 31 * 60_000;
      await node.heartbeat();
      await directory.runDueProbes();
    },
  };
}

test("the secret shopper lists a good seller, delists it when it turns bad, and lets it back in", async (t) => {
  const { model, node, ledger, clock, listed, quality, probe, directory, logs } = await startProbedMarket(t);
  assert.equal(await listed(), false, "nothing is listed before the first probe");
  await directory.runDueProbes();
  assert.equal(quality().status, "listed", logs.join("\n"));
  assert.equal(quality().score, 1);
  assert.ok(quality().ttftMs !== null && quality().tokensPerSec! > 5);
  assert.equal(await listed(), true);

  model.behaviour = "wrong";
  await probe();
  await probe();
  assert.equal(quality().status, "listed", "two failures do not trip the circuit breaker");
  assert.equal(await listed(), false, "a recent failed check withholds the public row immediately");
  await probe();
  assert.equal(quality().status, "suspended");
  assert.equal(quality().lastFailure, "wrong_answer");
  assert.equal(quality().score, 0.25);
  assert.equal(await listed(), false, "the circuit breaker took it off the list");
  await waitFor(async () => {
    await node.heartbeat();
    return logs.includes(`${MODEL} is suspended (last test: wrong_answer) in the directory`);
  }, "the seller is told why");

  model.behaviour = "good";
  await probe();
  assert.equal(await listed(), false);
  await probe();
  assert.equal(await listed(), true);

  clock.now += 10 * 60_000;
  await node.sweep();
  assert.ok((ledger.payouts.get(node.sellerAddress) ?? 0n) > 0n, "the seller is paid for being tested");
});

test("each way to cheat or break is found", async (t) => {
  const { model, quality, probe } = await startProbedMarket(t);
  const cases: [Behaviour, string, number][] = [
    ["wrong", "wrong_answer", 0],
    ["bad_tools", "bad_tool_call", 0.7],
    ["overbills", "bad_receipt", 0],
    ["down", "unreachable", 0],
  ];
  let scores = 0;
  for (const [i, [behaviour, failure, score]] of cases.entries()) {
    model.behaviour = behaviour;
    await probe();
    scores += score;
    assert.equal(quality().lastFailure, failure);
    assert.equal(quality().score, Math.round((scores / (i + 1)) * 1_000) / 1_000, behaviour);
  }
});

test("probes look like any buyer's requests, and no two are the same", async (t) => {
  const { model, probe } = await startProbedMarket(t);
  for (let i = 0; i < 4; i++) await probe();
  assert.equal(model.requests.length, 8);
  const texts = model.requests.map((request) => JSON.stringify(request.messages));
  assert.equal(new Set(texts).size, 8);
  assert.doesNotMatch(JSON.stringify(model.requests), /probe|canary|shopper|directory|test/i);
});

test("a shopper without money says nothing about the seller", async (t) => {
  const { quality, probe, logs, model } = await startProbedMarket(t, 10n);
  await probe();
  assert.equal(quality().status, "pending");
  assert.equal(quality().lastFailure, null);
  assert.equal(model.requests.length, 0);
  assert.ok(logs.some((line) => line.includes("needs a deposit")));
});

test("an unfunded shopper preserves historical quality but the last pass eventually goes stale", async (t) => {
  const { quality, probe, listed, ledger, identities, model, node, clock } = await startProbedMarket(t);
  await probe();
  assert.equal(quality().status, "listed");
  const before = quality();
  // The seller settles the idle channel, so the next probe needs a new one.
  clock.now += 10 * 60_000;
  await node.sweep();
  for (const { stellarAddress } of identities) {
    ledger.withdraw(stellarAddress, ledger.getBuyer(stellarAddress)!.availableStroops);
  }
  // More than a day.
  for (let i = 0; i < 50; i++) await probe();
  assert.equal(model.requests.length, 2);
  assert.deepEqual(quality(), before);
  assert.equal(await listed(), false);
});

// --- Broken turns --------------------------------------------------------------

test("a failed reply costs nothing", async (t) => {
  const { ledger, node, model, connection } = await startMarket(t);
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress);
  model.behaviour = "down";
  const failed = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.deepEqual(failed.all, [
    {
      type: "error",
      error: { code: "upstream_error", message: "The model server is out of memory", retryable: true },
    },
  ]);
  model.behaviour = "good";
  const next = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(next.receipt!.seq, "1", "the failed turn got no number");
});

test("a buyer who stops reading pays for what was sent, before the next request", async (t) => {
  const { ledger, node, model, connection, clock } = await startMarket(t);
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress);
  model.behaviour = "hangs";
  const buyer = new AbortController();
  const events = await channel.infer(connection, ask("Tell me a story"), pricing, buyer.signal);
  const seen: StreamEvent[] = [];
  await assert.rejects(async () => {
    for await (const event of events) {
      seen.push(event);
      if (seen.length === 4) buyer.abort();
    }
  });
  await waitFor(() => model.aborted === 1, "the model stops working");
  assert.equal(channel.voucher, null);

  model.behaviour = "good";
  clock.now += 11_000;
  // `infer` gets voucher_required, checks the receipt, pays it, and asks again.
  const next = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(next.receipt!.seq, "2");
  assert.equal(next.receipt!.cumulative_nusd, String(4 * 100 + 2 * 400 + 100 + 3 * 400));
});

test("a model server that reports no token counts is not billed for", async (t) => {
  const { ledger, node, model, connection, logs } = await startMarket(t);
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress);
  model.behaviour = "no_usage";
  const reply = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(reply.receipt!.turn_nusd, "0");
  assert.ok(logs.some((line) => line.includes("reported no token counts")));
});

// --- Settling ------------------------------------------------------------------

test("channels settle when idle, when the buyer closes on the ledger, and before they expire", async (t) => {
  const { ledger, node, connection, clock } = await startMarket(t);
  const open = async () => {
    const buyer = fundedBuyer(ledger);
    const channel = openBuyerChannel(ledger, buyer, node.sellerId, node.sellerAddress, { now: () => clock.now });
    await readAll(await channel.infer(connection, ask("Hi"), pricing));
    return { buyer, id: channel.channelIdHex, status: () => ledger.getChannel(channel.channelIdHex)!.status };
  };
  const paid = () => (ledger.payouts.get(node.sellerAddress) ?? 0n) + ledger.treasury;

  const idle = await open();
  await node.sweep();
  assert.equal(idle.status(), "active");
  clock.now += 10 * 60_000;
  const requested = await open();
  ledger.requestClose(requested.buyer.stellarAddress, requested.id);
  const expiring = await open();
  await node.sweep();
  assert.equal(idle.status(), "closed");
  assert.equal(requested.status(), "closed");
  assert.equal(expiring.status(), "active");
  assert.equal(paid(), 2n * 13n);

  ledger.sequence += 5_000 - 360;
  await node.sweep();
  assert.equal(expiring.status(), "closed");
  assert.equal(paid(), 3n * 13n);
  assert.equal(node.openChannels, 0);
});

for (const [reason, makeUrgent] of [
  ["the buyer closes on the ledger", (ledger, buyer, id) => ledger.requestClose(buyer, id)],
  ["the channel is about to expire", (ledger) => void (ledger.sequence += 5_000 - 360)],
] satisfies [string, (ledger: InMemoryLedger, buyer: string, id: string) => void][]) {
  test(`a running reply cannot hold up the settlement when ${reason}`, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "starcast-node-"));
    const { ledger, node, model, connection } = await startMarket(t, { node: { store: new FileChannelStore(folder) } });
    t.after(() => rm(folder, { recursive: true }));
    const buyer = fundedBuyer(ledger);
    const channel = openBuyerChannel(ledger, buyer, node.sellerId, node.sellerAddress);
    await readAll(await channel.infer(connection, ask("Hi"), pricing));
    model.behaviour = "hangs";
    // It fails at the end, because the receipt for the part that was sent comes too late to be paid.
    const reading = readAll(await channel.infer(connection, ask("Hi"), pricing)).catch(() => {});
    await waitFor(() => model.requests.length === 2, "the second reply has begun");
    await node.sweep();
    assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "active", "nothing is urgent yet");

    makeUrgent(ledger, buyer.stellarAddress, channel.channelIdHex);
    await node.sweep();
    const { status, highestSeq } = ledger.getChannel(channel.channelIdHex)!;
    assert.deepEqual({ status, highestSeq }, { status: "closed", highestSeq: 1n });
    assert.equal(ledger.payouts.get(node.sellerAddress)! + ledger.treasury, 13n, "the first reply is paid for");
    await waitFor(() => model.aborted === 1, "the model stops working");
    await reading;
    assert.equal(node.openChannels, 0);
    assert.deepEqual((await readdir(folder)).sort(), ["seller-state.json", "seller.lock", "status.json"]);
  });
}

test("a channel that was refunded before it settled is reported and kept as a loss", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "starcast-node-"));
  const store = new FileChannelStore(folder);
  const { ledger, node, connection, logs } = await startMarket(t, { node: { store } });
  t.after(() => rm(folder, { recursive: true }));
  const buyer = fundedBuyer(ledger);
  const channel = openBuyerChannel(ledger, buyer, node.sellerId, node.sellerAddress);
  await readAll(await channel.infer(connection, ask("Hi"), pricing));
  const id = channel.channelIdHex;
  ledger.requestClose(buyer.stellarAddress, id);
  ledger.sequence += 180;
  ledger.finalizeTimeoutClose(id);

  await node.sweep();
  assert.ok(logs.includes(`Channel ${id} was refunded before voucher seq 1 (13 stroops) could settle`), logs.join("\n"));
  assert.ok(!logs.some((line) => line.startsWith("Closed channel")));
  assert.equal(node.openChannels, 0);
  assert.deepEqual((await readdir(folder)).sort(), [`${id}.refunded.json`, "seller-state.json", "seller.lock", "status.json"]);
  assert.deepEqual(await store.load(), []);
  const ack = await channel.close(connection);
  assert.deepEqual([ack.status, ack.spent_stroops, ack.tx_hash], ["cancelled", "0", null]);
});

test("a channel in which nothing was paid is cancelled, so the buyer's money is free again", async (t) => {
  const { ledger, node, model, connection, clock } = await startMarket(t);
  const buyer = fundedBuyer(ledger);
  const channel = openBuyerChannel(ledger, buyer, node.sellerId, node.sellerAddress);
  model.behaviour = "down";
  await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 1_000_000n);
  clock.now += 10 * 60_000;
  await node.sweep();
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.availableStroops, 50_000_000n);
});

test("settlement is tried again after the ledger was unreachable", async (t) => {
  class FlakyLedger extends InMemoryLedger {
    failures = 0;
    override closeChannel(...args: Parameters<InMemoryLedger["closeChannel"]>): string {
      if (this.failures-- > 0) throw new SettlementError("unavailable", "RPC timeout");
      return super.closeChannel(...args);
    }
  }
  const ledger = new FlakyLedger({ domain });
  const { node, connection } = await startMarket(t, { ledger });
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress);
  await readAll(await channel.infer(connection, ask("Hi"), pricing));
  ledger.failures = 1;
  await assert.rejects(channel.close(connection), { code: "settlement_unavailable", retryable: true });
  await node.sweep();
  assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "closed");
  assert.equal((await channel.close(connection)).spent_stroops, "13");
});

// --- Running a node --------------------------------------------------------------

test("vouchers survive a restart of the node", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "starcast-node-"));
  const { ledger, node, seller, model, connection, directoryUrl, clock } = await startMarket(t, {
    node: { store: new FileChannelStore(folder) },
  });
  t.after(() => rm(folder, { recursive: true }));
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress);
  const before = channel.prepareInfer(ask("Hi"), pricing);
  await readAll(await connection.infer(before));
  await node.stop({ settle: false });
  assert.deepEqual((await readdir(folder)).sort(), [`${channel.channelIdHex}.json`, "seller-state.json", "status.json"]);

  const logs: string[] = [];
  const restarted = new StarcastNode({
    signer: seller,
    settlement: ledger.adapterFor(seller.stellarAddress),
    plugins: [model],
    directoryUrl,
    store: new FileChannelStore(folder),
    now: () => clock.now,
    log: (message) => logs.push(message),
  });
  await restarted.start();
  await waitFor(() => logs.some((line) => line.includes("in the directory")), "the node is back");
  await assert.rejects(connection.infer(before), { code: "duplicate_request" }, "no replay after a restart");
  // The first receipt was never paid. The restarted node still asks for it.
  clock.now += 11_000;
  const next = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(next.receipt!.seq, "2");
  await restarted.stop();
  assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "closed", "stopping settles");
  assert.equal((ledger.payouts.get(seller.stellarAddress) ?? 0n) + ledger.treasury, 26n);
  assert.deepEqual((await readdir(folder)).sort(), ["seller-state.json", "status.json"]);
});

test("a direct node serves buyers at its own address", async (t) => {
  const { ledger, node, discovery } = await startMarket(t, { node: { endpoint: { mode: "direct" } } });
  const [candidate] = await discovery.query({ model: MODEL });
  assert.equal(candidate!.manifest.endpoint_url, node.publicUrl);
  const connection = discovery.dial(candidate!);
  const channel = openBuyerChannel(ledger, fundedBuyer(ledger), node.sellerId, node.sellerAddress);
  const reply = await readAll(await channel.infer(connection, ask("Hi"), pricing));
  assert.equal(reply.text, "You said: Hi");
  assert.equal((await channel.close(connection)).spent_stroops, "13");
  const health = await (await fetch(`${node.publicUrl}/v1/health`)).json();
  assert.deepEqual(health, { ok: true, seller_id: node.sellerId, offerings: [MODEL], turns_in_flight: 0 });
});

test("the node finds its way back to a directory that was restarted", async (t) => {
  const { directory, directoryUrl, discovery, node } = await startMarket(t, { node: { tunnelRetryMs: 10 } });
  await directory.close();
  const again = new DirectoryServer({ chain: "stellar-testnet", allowUnprobed: true });
  t.after(() => again.close());
  await again.listen(Number(new URL(directoryUrl).port));
  await waitFor(
    async () => (await discovery.query({ model: MODEL }).catch(() => [])).length === 1,
    `${node.sellerId} is listed again`,
  );
});
