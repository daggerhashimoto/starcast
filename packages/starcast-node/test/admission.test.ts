/** What a seller accepts and refuses, seen from the buyer's end of the connection. */

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import {
  AUTH_HEADER,
  Ed25519Signer,
  HttpSellerTransport,
  InMemoryLedger,
  RESERVE_HEADER,
  type SellerRequest,
  type SellerResponseError,
  type SettlementAdapter,
  type StreamEvent,
  createWireDomain,
  decodeHeaderJson,
  encodeHeaderJson,
  signRequestAuth,
  signSpendingAuth,
  signTopUpAuth,
  spendingAuthToJson,
  topUpAuthToJson,
} from "@starcast/protocol";
import type { SellerPolicy } from "../src/index.js";
import { ask, domain, fundedBuyer, offering, openBuyerChannel, readAll, startMarket, waitFor } from "./support.js";

const { pricing_nusd: pricing } = offering;
const CONTRACT = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Takes a while for each transaction, as a real one does, and counts them. */
class SlowLedger extends InMemoryLedger {
  /** Opens that were asked for, and those that then reached the ledger. */
  asked = 0;
  opens = 0;
  topUps = 0;
  topUpMs = 0;
  /** How long the seller takes to hear of a channel that is open on the ledger. */
  confirmMs = 0;

  constructor(private readonly openMs: number) {
    super({ domain });
  }

  override adapterFor(...args: Parameters<InMemoryLedger["adapterFor"]>): SettlementAdapter {
    const adapter = super.adapterFor(...args);
    const open = adapter.openChannel.bind(adapter);
    adapter.openChannel = async (reserve, options) => {
      this.asked += 1;
      if (this.openMs > 0) await sleep(this.openMs);
      options?.signal?.throwIfAborted();
      this.opens += 1;
      const opened = await open(reserve, options);
      if (this.confirmMs > 0) await sleep(this.confirmMs);
      return opened;
    };
    const topUp = adapter.topUpChannel.bind(adapter);
    adapter.topUpChannel = async (auth) => {
      this.topUps += 1;
      if (this.topUpMs > 0) await sleep(this.topUpMs);
      return topUp(auth);
    };
    return adapter;
  }
}

/** A direct node, one funded buyer, and an unopened channel between them. */
async function setup(t: TestContext, policy: Partial<SellerPolicy> = {}, openMs = 0) {
  const ledger = new SlowLedger(openMs);
  const market = await startMarket(t, {
    node: { endpoint: { mode: "direct" }, keepAliveMs: 20, policy },
    ledger,
  });
  const { node, connection, clock } = market;
  const buyer = fundedBuyer(ledger);
  const open = (change = {}, signer = buyer) =>
    openBuyerChannel(ledger, signer, node.sellerId, node.sellerAddress, { now: () => clock.now, ...change });
  const refused = async (request: SellerRequest, status: number, code: string, details: object = {}) => {
    await assert.rejects(connection.infer(request), (err: SellerResponseError) => {
      assert.equal(`${err.status} ${err.code}`, `${status} ${code}`, err.message);
      assert.deepEqual({ ...err.details, ...details }, err.details);
      return true;
    });
  };
  const transport = new HttpSellerTransport(`${node.publicUrl}/v1`);
  return { ...market, ledger, buyer, open, refused, transport };
}

test("a request must be signed by the buyer, for this body, just now", async (t) => {
  const { ledger, open, refused, clock, buyer } = await setup(t);
  const channel = open();
  const prepared = channel.prepareInfer(ask("Hi"), pricing);
  const { [AUTH_HEADER]: header, ...unsigned } = prepared.headers;
  await refused({ ...prepared, headers: unsigned }, 401, "invalid_auth");
  await refused({ ...prepared, body: prepared.body.replace("Hi", "Ho") }, 401, "invalid_auth");
  const auth = decodeHeaderJson(header!, AUTH_HEADER) as Parameters<typeof signRequestAuth>[1];
  const withAuth = (value: unknown) => ({
    ...prepared,
    headers: { ...prepared.headers, [AUTH_HEADER]: encodeHeaderJson(value) },
  });
  await refused(withAuth(signRequestAuth(Ed25519Signer.random(), auth)), 401, "invalid_auth");
  await refused(withAuth(signRequestAuth(buyer, { ...auth, request_id: "another-one" })), 401, "invalid_auth");
  clock.now += 121_000;
  await refused(prepared, 401, "invalid_auth");
  assert.equal(ledger.getChannel(channel.channelIdHex), null, "none of these may cost the seller a transaction");
});

test("model, prices and size are checked before a channel is opened", async (t) => {
  const { ledger, open, refused, model, node } = await setup(t);
  const channel = open();
  await refused(channel.prepareInfer(ask("Hi", { service_id: "other" }), pricing), 404, "unknown_service");
  await refused(channel.prepareInfer(ask("Hi", { max_output_tokens: 9_000 }), pricing), 400, "invalid_request");
  const raised = { ...pricing, output: 500 };
  model.offered = [{ ...offering, pricing_nusd: raised }];
  await node.heartbeat();
  await refused(channel.prepareInfer(ask("Hi"), pricing), 409, "price_changed", { pricing_nusd: raised });
  assert.equal(ledger.getChannel(channel.channelIdHex), null);
});

test("a reserve is refused with a reason before it costs a transaction", async (t) => {
  const { ledger, open, refused, buyer } = await setup(t);
  const attempt = (change: object, reason: string, signer = buyer) =>
    refused(open(change, signer).prepareInfer(ask("Hi"), pricing), 402, "reserve_rejected", { reason });
  await attempt({ maxAmountStroops: 99_999n }, "below_minimum");
  await attempt({ sessionTtlLedgers: 100 }, "ttl_too_short");
  await attempt({ maxAmountStroops: 60_000_000n }, "insufficient_available");
  await attempt({ deadlineLedger: ledger.sequence - 1 }, "deadline_passed");
  await attempt({ deadlineLedger: ledger.sequence + 721 }, "deadline_too_far");
  await attempt({}, "buyer_not_found", Ed25519Signer.random());
  await attempt({ seller: { address: Ed25519Signer.random().stellarAddress, ed25519PkHex: "" } }, "not_authorized");
  ledger.bumpNonceFloor(buyer.stellarAddress, 5n);
  await attempt({ reserveNonce: 4n }, "nonce_too_low");
  ledger.rotateSigningKey(buyer.stellarAddress, Ed25519Signer.random().publicKeyHex);
  await attempt({ reserveNonce: 5n }, "bad_signature");

  const elsewhere = createWireDomain("Public Global Stellar Network ; September 2015", CONTRACT);
  await refused(open({ domain: elsewhere }).prepareInfer(ask("Hi"), pricing), 403, "wrong_domain");
});

test("a channel ID that was not made from the reserve's salt costs no transaction", async (t) => {
  const { ledger, open, refused } = await setup(t);
  const channel = open();
  const prepared = channel.prepareInfer(ask("Hi"), pricing);
  const reserve = decodeHeaderJson(prepared.headers[RESERVE_HEADER]!, RESERVE_HEADER) as object;
  // The salt is not covered by the signature, so this reserve is still signed correctly.
  const header = encodeHeaderJson({ ...reserve, channel_salt: "00".repeat(16) });
  await refused({ ...prepared, headers: { ...prepared.headers, [RESERVE_HEADER]: header } }, 402, "reserve_rejected", {
    reason: "invalid_channel_id",
  });
  assert.equal(ledger.opens, 0);
  assert.equal(ledger.getChannel(channel.channelIdHex), null);
});

test("the queue of channels to open is short, and the next buyer hears at once when to come back", async (t) => {
  const { ledger, open, transport, connection } = await setup(t, { maxWaitingOpens: 2 }, 800);
  const waiting = [open(), open()].map(async (channel) =>
    readAll(await channel.infer(connection, ask("Hi"), pricing)),
  );
  await waitFor(() => ledger.asked === 2, "the queue is full");
  const startedAt = performance.now();
  const reply = await transport.request("infer", open().prepareInfer(ask("Hi"), pricing));
  assert.ok(performance.now() - startedAt < 600, "it does not wait for its turn first");
  assert.deepEqual([reply.status, reply.headers["retry-after"]], [429, "5"]);
  let body = "";
  for await (const chunk of reply.body) body += chunk;
  assert.deepEqual([JSON.parse(body).error.code, JSON.parse(body).error.retryable], ["overloaded", true]);
  await Promise.all(waiting);
  assert.equal(ledger.opens, 2);
  await readAll(await open().infer(connection, ask("Hi"), pricing));
});

test("no channel is opened for a buyer who has left, and their place is free at once", async (t) => {
  const { ledger, open, connection, buyer, model } = await setup(t, { maxWaitingOpens: 1 }, 800);
  const gone = open();
  const leaving = new AbortController();
  const lost = gone.infer(connection, ask("Hi"), pricing, leaving.signal);
  await waitFor(() => ledger.asked === 1, "the open waits");
  leaving.abort();
  await assert.rejects(lost);
  await sleep(200);
  await readAll(await open().infer(connection, ask("Hi"), pricing));
  assert.equal(ledger.getChannel(gone.channelIdHex), null);
  assert.deepEqual([ledger.opens, model.requests.length], [1, 1]);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 1_000_000n);
});

test("a channel is opened as long as one of its requests still waits for it", async (t) => {
  const { ledger, open, connection } = await setup(t, {}, 300);
  const channel = open();
  const leaving = new AbortController();
  const lost = channel.infer(connection, ask("I will not wait"), pricing, leaving.signal);
  const kept = channel.infer(connection, ask("I will"), pricing);
  await sleep(50);
  leaving.abort();
  await assert.rejects(lost);
  assert.equal((await readAll(await kept)).text, "You said: I will");

  // All have left, and one comes back before the open has noticed.
  const other = open();
  const leavingToo = new AbortController();
  const lostToo = other.infer(connection, ask("Hi"), pricing, leavingToo.signal);
  await sleep(50);
  leavingToo.abort();
  await assert.rejects(lostToo);
  await sleep(50);
  assert.equal((await readAll(await other.infer(connection, ask("Back"), pricing))).text, "You said: Back");
  assert.equal(ledger.opens, 2);
});

test("a top-up is checked in full before it costs a transaction", async (t) => {
  const { ledger, open, connection, buyer, node } = await setup(t);
  const channel = open();
  await readAll(await channel.infer(connection, ask("Hi"), pricing));
  const good = {
    channelIdHex: channel.channelIdHex,
    newReservedStroops: 2_000_000n,
    deadlineLedger: ledger.sequence + 60,
    seller: node.sellerAddress,
  };
  const send = (change: Partial<typeof good> = {}, signer = buyer) =>
    connection.sendVoucher({ topup: topUpAuthToJson(domain, signTopUpAuth(signer, domain, { ...good, ...change })) });
  const refused = (sent: Promise<unknown>, reason: string) =>
    assert.rejects(sent, { status: 402, code: "top_up_rejected", details: { reason } });

  await refused(send({}, Ed25519Signer.random()), "bad_signature");
  await refused(send({ newReservedStroops: 1n }, Ed25519Signer.random()), "bad_signature");
  await refused(send({ seller: Ed25519Signer.random().stellarAddress }), "not_authorized");
  await refused(send({ deadlineLedger: ledger.sequence - 1 }), "deadline_passed");
  assert.equal((await send({ newReservedStroops: 1_000_000n })).reserved_stroops, "1000000", "nothing to do");
  assert.equal(ledger.topUps, 0);

  assert.equal((await send({ deadlineLedger: ledger.sequence })).reserved_stroops, "2000000");
  assert.equal((await send()).reserved_stroops, "2000000", "sending it again is harmless");
  assert.equal(ledger.topUps, 1);

  // Vouchers still need the channel's first key, but top-ups need the current one.
  const rotated = Ed25519Signer.random();
  ledger.rotateSigningKey(buyer.stellarAddress, rotated.publicKeyHex);
  await refused(send({ newReservedStroops: 3_000_000n }), "bad_signature");
  assert.equal((await send({ newReservedStroops: 3_000_000n }, rotated)).reserved_stroops, "3000000");
  assert.equal(ledger.topUps, 2);
});

test("a channel has one top-up on its way at a time", async (t) => {
  const { ledger, open, connection } = await setup(t);
  const [channel, other] = [open(), open()];
  for (const each of [channel, other]) await readAll(await each.infer(connection, ask("Hi"), pricing));
  ledger.topUpMs = 150;
  const topUp = (amount: bigint, at = channel) => at.topUp(connection, amount, ledger.sequence + 60);
  const results = await Promise.allSettled([
    ...[2n, 2n, 3n, 4n].map((millions) => topUp(millions * 1_000_000n)),
    topUp(2_000_000n, other),
  ]);
  const failed = results.flatMap((r) => (r.status === "rejected" ? [`${r.reason.status} ${r.reason.code}`] : []));
  assert.deepEqual(failed, Array(3).fill("429 overloaded"));
  assert.equal(results[4]!.status, "fulfilled", "other channels do not wait for it");
  assert.equal(ledger.topUps, 2);
  assert.equal((await topUp(5_000_000n)).reserved_stroops, "5000000");
});

test("the first request of a channel must bring a reserve", async (t) => {
  const { open, refused } = await setup(t);
  const { headers, body } = open().prepareInfer(ask("Hi"), pricing);
  const { [RESERVE_HEADER]: _reserve, ...rest } = headers;
  await refused({ headers: rest, body }, 402, "reserve_required", { min_reserve_stroops: "100000" });
});

test("parallel first requests share one channel and are billed one after another", async (t) => {
  const { ledger, open, connection, buyer } = await setup(t);
  const channel = open();
  const replies = await Promise.all(
    ["a", "b", "c"].map(async (text) => readAll(await channel.infer(connection, ask(text), pricing))),
  );
  assert.deepEqual(replies.map((reply) => reply.receipt!.seq).sort(), ["1", "2", "3"]);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.activeChannels, 1);
  assert.equal(channel.voucher!.seq, 3n);
  assert.equal(channel.cumulativeNusd, 3n * (100n + 3n * 400n));
});

test("a seller with all its channels open takes no more, and locks nothing for them", async (t) => {
  const { ledger, open, connection, refused, buyer, node } = await setup(t, { maxOpenChannels: 2 }, 100);
  // All three ask before the first one is open.
  const channels = [open(), open(), open()];
  const replies = await Promise.allSettled(
    channels.map(async (channel) => readAll(await channel.infer(connection, ask("Hi"), pricing))),
  );
  assert.deepEqual(replies.map(({ status }) => status).sort(), ["fulfilled", "fulfilled", "rejected"]);
  const extra = channels[replies.findIndex(({ status }) => status === "rejected")]!;
  await refused(extra.prepareInfer(ask("Hi"), pricing), 429, "too_many_channels");
  await assert.rejects(extra.infer(connection, ask("Hi"), pricing), { status: 429, retryable: true });
  assert.equal(ledger.getChannel(extra.channelIdHex), null);
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 2n * 1_000_000n);

  const [first, second] = channels.filter((channel) => channel !== extra);
  await readAll(await first!.infer(connection, ask("Open channels still work"), pricing));
  await second!.close(connection);
  await readAll(await extra.infer(connection, ask("Now there is room"), pricing));
  assert.equal(node.openChannels, 2);
});

test("a request cannot be replayed", async (t) => {
  const { open, connection, refused } = await setup(t);
  const prepared = open().prepareInfer(ask("Hi"), pricing);
  await readAll(await connection.infer(prepared));
  await refused(prepared, 409, "duplicate_request");
});

test("unpaid receipts stop the next request, at once or after a grace period", async (t) => {
  const { open, connection, refused, clock } = await setup(t);
  const channel = open();
  const receipts: unknown[] = [];
  for (let i = 0; i < 4; i++) {
    const { receipt } = await readAll(await connection.infer(channel.prepareInfer(ask("Hi"), pricing)));
    receipts.push(receipt);
  }
  await refused(channel.prepareInfer(ask("Hi"), pricing), 402, "voucher_required", { receipts });

  const late = open();
  const { receipt } = await readAll(await connection.infer(late.prepareInfer(ask("Hi"), pricing)));
  clock.now += 11_000;
  await refused(late.prepareInfer(ask("Hi"), pricing), 402, "voucher_required", { receipts: [receipt] });
  await assert.rejects(late.close(connection), { code: "voucher_required" });
});

test("a voucher must match its receipt to the byte", async (t) => {
  const { open, connection, buyer } = await setup(t);
  const channel = open();
  const send = (voucher: Parameters<typeof signSpendingAuth>[2], signer = buyer) =>
    connection.sendVoucher({ voucher: spendingAuthToJson(domain, signSpendingAuth(signer, domain, voucher)) });
  await assert.rejects(channel.close(connection), { code: "unknown_channel" });
  for (const text of ["one", "two"]) {
    const { receipt } = await readAll(await connection.infer(channel.prepareInfer(ask(text), pricing)));
    channel.acceptReceipt(receipt!);
  }
  const good = channel.voucher!;
  await assert.rejects(send({ ...good, cumulativeAmountStroops: 1n }), { code: "voucher_rejected" });
  await assert.rejects(send({ ...good, seq: 3n }), { code: "voucher_rejected" });
  await assert.rejects(send({ ...good, usageHashHex: "00".repeat(32) }), { code: "voucher_rejected" });
  await assert.rejects(send({ ...good, receiptHashHex: "00".repeat(32) }), { code: "voucher_rejected" });
  await assert.rejects(send(good, Ed25519Signer.random()), { code: "voucher_rejected" });
  await assert.rejects(connection.sendVoucher({}), { code: "invalid_request" });

  const ack = await channel.pay(connection);
  assert.deepEqual(ack, {
    type: "voucher_ack",
    channel_id: channel.channelIdHex,
    accepted_seq: "2",
    accepted_amount_stroops: "26",
    reserved_stroops: "1000000",
    unpaid_receipts: 0,
    top_up_suggested: false,
  });
  assert.deepEqual(await channel.pay(connection), ack, "sending it again is harmless");
  assert.equal((await send({ ...good, seq: 1n, cumulativeAmountStroops: 1n })).accepted_seq, "2");
});

test("a reserve that is too small for the next request can be topped up", async (t) => {
  const { ledger, open, connection, buyer, model } = await setup(t);
  const channel = open({ maxAmountStroops: 100_000n });
  const pricey = () => ask("Hi", { max_output_tokens: 8_192 });
  model.behaviour = "hangs";
  const reading = new AbortController();
  // Each request holds 32,768 stroops for its output and some for its input, so three fit.
  const replies = [];
  for (let i = 0; i < 3; i++) replies.push(await channel.infer(connection, pricey(), pricing, reading.signal));
  const refusal = await channel.infer(connection, pricey(), pricing).then(
    () => assert.fail("a fourth request must not fit"),
    (err: SellerResponseError) => err,
  );
  const { code, details } = refusal;
  assert.equal(code, "top_up_required");
  assert.equal(details.reserved_stroops, "100000");

  const wanted = BigInt(details.required_reserved_stroops as string);
  await assert.rejects(channel.topUp(connection, 90_000_000n, ledger.sequence + 60), {
    code: "top_up_rejected",
    details: { reason: "insufficient_available" },
  });
  const ack = await channel.topUp(connection, wanted, ledger.sequence + 60);
  assert.equal(ack.reserved_stroops, wanted.toString());
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, wanted);
  model.behaviour = "good";
  await readAll(await channel.infer(connection, pricey(), pricing));
  reading.abort();
  await Promise.allSettled(replies.map(readAll));
});

test("a bill never goes above what the buyer agreed to", async (t) => {
  const { open, connection, model, logs } = await setup(t);
  model.behaviour = "overbills";
  const { receipt } = await readAll(await open().infer(connection, ask("Hi", { max_output_tokens: 50 }), pricing));
  assert.equal(receipt!.usage.output_tokens, 50);
  assert.ok(logs.some((line) => line.startsWith("Waived")));
});

test("a waiting buyer gets keep-alives, as SSE comments or as empty lines", async (t) => {
  const { open, model, transport } = await setup(t);
  model.behaviour = "hangs";
  for (const [accept, blank] of [
    ["text/event-stream", ": keep-alive\n\n"],
    ["application/x-ndjson", "\n\n"],
  ] as const) {
    const buyer = new AbortController();
    const prepared = open().prepareInfer(ask("Hi"), pricing);
    const reply = await transport.request("infer", {
      ...prepared,
      headers: { ...prepared.headers, accept },
      signal: buyer.signal,
    });
    assert.equal(reply.headers["content-type"], accept);
    let text = "";
    await assert.rejects(async () => {
      for await (const chunk of reply.body) {
        text += chunk;
        if (text.includes(blank)) buyer.abort();
      }
    });
    assert.match(text, accept === "text/event-stream" ? /^event: delta\ndata: \{/ : /^\{"type":"delta"/);
  }
  await waitFor(() => model.aborted === 2, "both replies are cancelled");
});

test("a stopping node lets running replies finish and then settles", async (t) => {
  const { ledger, open, connection, node, model } = await setup(t);
  const paid = open();
  await readAll(await paid.infer(connection, ask("Hi"), pricing));
  model.behaviour = "hangs";
  const events = await paid.infer(connection, ask("Hi"), pricing);
  const seen: StreamEvent[] = [];
  const reading = (async () => {
    for await (const event of events) seen.push(event);
  })();
  await waitFor(() => seen.length > 0, "the reply has begun");
  const stopping = node.stop({ drainMs: 50 });
  await assert.rejects(connection.infer(paid.prepareInfer(ask("Hi"), pricing)), { code: "overloaded" });
  await stopping;
  await reading.catch(() => {});
  assert.equal(ledger.getChannel(paid.channelIdHex)!.status, "closed");
});

test("a stopping node does not leave a buyer's money locked in a channel that is just opening", async (t) => {
  const { ledger, open, connection, node, buyer, model } = await setup(t);
  ledger.confirmMs = 300;
  const channel = open();
  const lost = channel.infer(connection, ask("Hi"), pricing).then(readAll);
  lost.catch(() => {});
  await waitFor(() => ledger.getChannel(channel.channelIdHex) !== null, "the channel is on the ledger");
  await node.stop({ drainMs: 0 });
  assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "closed");
  assert.equal(ledger.getBuyer(buyer.stellarAddress)!.lockedStroops, 0n);
  assert.equal(model.requests.length, 0);
  await lost.catch(() => {});
});

test("a stopping node waits for the voucher of a reply that has just ended", async (t) => {
  const { ledger, open, connection, node, model } = await setup(t);
  const channel = open();
  model.behaviour = "hangs";
  const reading = readAll(await channel.infer(connection, ask("Hi"), pricing));
  await waitFor(() => model.requests.length === 1, "the reply has begun");
  // The reply is cut off after 50 ms. Its receipt is the only one there is, and it is paid at once.
  const startedAt = performance.now();
  await node.stop({ drainMs: 50 });
  assert.ok(performance.now() - startedAt < 5_000, "it does not sit out the grace period");
  const { receipt } = await reading;
  const owed = BigInt(receipt!.cumulative_amount_stroops);
  assert.ok(owed > 0n);
  assert.equal(ledger.getChannel(channel.channelIdHex)!.highestSeq, 1n);
  assert.equal(ledger.payouts.get(node.sellerAddress)! + ledger.treasury, owed);
});

test("a stopping node does not wait for ever for a buyer who never pays", async (t) => {
  const { ledger, open, connection, node } = await setup(t, { unpaidGraceSec: 0.3 });
  const channel = open();
  // Reads the receipt and keeps silent. The test clock stands still, so the receipt never gets old.
  await readAll(await connection.infer(channel.prepareInfer(ask("Hi"), pricing)));
  const startedAt = performance.now();
  await node.stop();
  const waited = performance.now() - startedAt;
  assert.ok(waited >= 290 && waited < 5_000, `waited ${waited} ms`);
  assert.equal(ledger.getChannel(channel.channelIdHex)!.status, "closed");
});
