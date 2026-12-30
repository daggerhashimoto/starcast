/** The history host is a source of discovery, never signing authority. */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Ed25519Signer } from "@starcast/protocol";
import type { Attempt } from "../src/lib/activity.js";
import { ActivityIndex, matchPayment, readChannel } from "../src/lib/lifecycle.js";
import type { ChannelRecord } from "../src/lib/soroban.js";
import { config } from "./testnet.js";

const seller = Ed25519Signer.random(), buyer = Ed25519Signer.random().stellarAddress;
const channelId = "ab".repeat(32);
const header = (n: number) => ({ event_id: `${n}-1`, ledger: n, ledger_closed_at_unix: n * 5, tx_hash: "01".repeat(32) });
const open = { ...header(1), type: "channel_opened", reserved_stroops: "50000", expiry_ledger: 200 };
const top = { ...header(2), type: "channel_topped_up", reserved_stroops: "60000", added_stroops: "10000" };
const close = { ...header(3), type: "channel_close_requested", unlock_ledger: 100 };
const paid = { ...header(4), type: "channel_settled", spent_stroops: "10000", protocol_fee_stroops: "250",
  seller_payout_stroops: "9750", usage_hash: "23".repeat(32), receipt_hash: "33".repeat(32), seq: "2" };
const refund = { ...header(100), type: "channel_timeout_refunded", refunded_stroops: "60000" };
const meta = { network: config.chain, contract: config.channelsContract, stale: false, history_complete: true };
const data = { ...meta, channel_id: channelId, seller: seller.stellarAddress, buyer, indexed_through_ledger: 300,
  indexed_through_unix: 1500, latest_ledger: 301, reconciliation: "matched", events: [open, top, close, paid] };
const current: ChannelRecord = { channelIdHex: channelId, buyer, seller: seller.stellarAddress, status: "closed",
  closeRequestedLedger: 3, openedLedger: 1, expiryLedger: 200, reservedStroops: 60000n, highestSeq: 2n, signingKeyHex: seller.publicKeyHex };
const turn: Attempt = { requestId: "r", startedAt: 12345, source: "chat", client: "web", channelId,
  serviceId: "m", processors: "Local", stage: "authorized", encrypted: true, partial: false, responseChecked: true,
  sellerPk: seller.publicKeyHex, bill: { seq: "2", receiptHash: paid.receipt_hash, cumulativeStroops: "10000", turnNusd: "400000",
    pricing: { input: 100, cache_read: 0, cache_write: 0, output: 200, long_context_threshold: 0 },
    usage: { input_tokens: 2000, output_tokens: 1000, reasoning_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 } } };

test("the public feed validates identities, order, timestamps and amounts, and accepts older aggregates", async () => {
  const snapshot = { ...meta, indexed_through_unix: 200, participants_with_checked_settlement: 0, participants_on_multiple_utc_days: 0,
    cohorts: ["directory_probe", "testnet_demo", "external_pilot", "unclassified"].map(source => ({
      source, channels: 0, settled_channels: 0, sellers: 0, settled_stroops: "0", attempts: source === "unclassified" ? null : 0,
      successful_requests: source === "unclassified" ? null : 0, unmatched_records: 0,
    })) };
  const stats = (recent_events?: unknown) =>
    new ActivityIndex(config, async () => Response.json({ ...snapshot, recent_events })).statistics();
  const payment = { ...header(12), event_id: "51539607552-2", type: "channel_settled", amount_stroops: "1234567" };
  const closing = { ...payment, event_id: "51539607552-1", type: "channel_close_requested", amount_stroops: null };
  assert.equal((await stats()).recent, null);
  assert.deepEqual((await stats([])).recent, []);
  assert.deepEqual((await stats([payment, closing])).recent?.map(row => row.amount), [1234567n, null]);
  for (const invalid of [[closing, payment], [payment, payment], [{ ...payment, ledger: 13 }], [{ ...payment, tx_hash: "bad" }],
    [{ ...payment, type: "arbitrary" }], [{ ...payment, amount_stroops: "-1" }], [{ ...payment, ledger_closed_at_unix: 201 }],
    [{ ...closing, amount_stroops: "1" }], Array(25).fill(payment)]) {
    await assert.rejects(stats(invalid));
  }
});

describe("channel activity", () => {
  test("only the exact final receipt can match a closed ledger record and the indexed payout", () => {
    const history = readChannel(data, config);
    assert.equal(matchPayment(turn, history, current), "matched");
    assert.equal(matchPayment({ ...turn, bill: { ...turn.bill!, seq: "1" } }, history, current), "earlier");
    assert.equal(matchPayment({ ...turn, bill: { ...turn.bill!, cumulativeStroops: "9999" } }, history, current), "different");
    assert.equal(matchPayment(turn, history, { ...current, status: "active" }), "open");
    for (const change of [{ complete: false }, { stale: true }, { reconciliation: "unknown" as const },
      { reconciliation: "mismatch" as const }, { buyer: seller.stellarAddress }, { id: "ba".repeat(32) }]) {
      assert.equal(matchPayment(turn, { ...history, ...change }, current), "unknown");
    }
    assert.equal(matchPayment(turn, history, null), "unknown");
    const returned = readChannel({ ...data, events: [open, top, close, refund] }, config);
    assert.equal(matchPayment(turn, returned, { ...current, highestSeq: 0n }), "refunded");
  });
  test("rejects conflicting payments and cross-contract responses, including a second terminal event", () => {
    for (const change of [{ network: "wrong" }, { contract: config.depositsContract }, { channel_id: "89".repeat(32) },
      { events: [open, top, top] }, { events: [paid] }, { events: [open, top, paid, refund] },
      { events: [open, top, close, { ...paid, spent_stroops: "10001" }] },
      { events: [open, { ...top, reserved_stroops: "90000" }] }, { events: [open, refund] }]) {
      assert.throws(() => readChannel({ ...data, ...change }, config, channelId));
    }
  });
  test("the public index enforces identity, role and monotonic pages and can be unavailable", async () => {
    const reply = { ...meta, channels: [data], next_after: channelId, role: "buyer", address: buyer };
    const index = new ActivityIndex(config, async url => {
      const request = new URL(url);
      assert.equal(request.searchParams.get("contract"), config.channelsContract);
      assert.equal(request.searchParams.get("network"), config.chain);
      return request.pathname.includes("accounts") ? Response.json(reply) : Response.json(data);
    });
    assert.equal((await index.channel(channelId)).seller, seller.stellarAddress);
    assert.equal((await index.channels(buyer, "buyer")).next, channelId);
    await assert.rejects(index.channels(buyer, "seller"), /role/);
    await assert.rejects(index.channels(buyer, "buyer", channelId), /repeated/);
    await assert.rejects(index.channels(seller.stellarAddress, "buyer"), /account/);
    await assert.rejects(new ActivityIndex(config, async () => Response.json({}, { status: 404 })).channel(channelId), /404/);
  });
  test("the deposit history is scoped to the trusted deposits contract and buyer", async () => {
    const index = new ActivityIndex(config, async url => {
      assert.equal(new URL(url).searchParams.get("contract"), config.depositsContract);
      return Response.json({ ...meta, contract: config.depositsContract, address: buyer, next_after: null,
        events: [{ ...header(5), type: "withdrawn", buyer, amount_stroops: "9076" }] });
    });
    assert.equal((await index.deposits(buyer)).events[0]?.amount, 9076n);
    await assert.rejects(index.deposits(seller.stellarAddress), /account/);
  });
});
