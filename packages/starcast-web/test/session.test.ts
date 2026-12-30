/** Buying from several sellers with one deposit: opening, reusing, replacing and settling channels. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { toBase64 } from "../src/lib/bytes.js";
import { ChannelRecords } from "../src/lib/channel_records.js";
import { ActivityJournal, exportActivity, exportActivityCsv, hasMatchingSignature } from "../src/lib/activity.js";
import { reviewReason } from "../src/lib/activity_views.js";
import { ACTIVITY_PREFIX, ChatHistory } from "../src/lib/chat_history.js";
import { planTurn } from "../src/lib/turn_budget.js";
import { DirectoryClient, type DirectoryOffering } from "../src/lib/directory.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { E2eeError } from "../src/lib/e2ee.js";
import { InsufficientFundsError, ReceiptError, SellerResponseError, WalletSetupError } from "../src/lib/errors.js";
import { BuyerSession, type BuyerSessionOptions } from "../src/lib/session.js";
import { type BuyerLedger, StarcastLedger } from "../src/lib/soroban.js";
import { loadStellarSdk } from "../src/lib/stellarSdk.js";
import {
  MemoryStorage,
  type SellerOptions,
  type TestSeller,
  ask,
  jsonError,
  offering,
  readAll,
} from "./support.js";
import { FakeTestnet, config } from "./testnet.js";

let net: FakeTestnet;
let storage: MemoryStorage;
let records: ChannelRecords;
let ledger: StarcastLedger;
let directory: DirectoryClient;
let buyer: Ed25519Signer;

beforeEach(async () => {
  net = new FakeTestnet();
  globalThis.fetch = net.fetch as typeof fetch;
  storage = new MemoryStorage();
  records = new ChannelRecords(storage);
  ledger = new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} });
  directory = new DirectoryClient(config, net.fetch);
  buyer = await Ed25519Signer.random();
});

function newSession(change: Partial<BuyerSessionOptions> = {}): BuyerSession {
  return new BuyerSession({
    config,
    address: buyer.stellarAddress,
    signer: buyer,
    ledger,
    directory,
    records,
    fetch: net.fetch,
    ...change,
  });
}

/** A buyer with a deposit that is approved. */
function deposit(stroops = 2_000_000n, key = buyer.publicKeyHex): void {
  net.fund(buyer.stellarAddress);
  net.ledger.deposit(buyer.stellarAddress, key, stroops);
  net.ledger.approveModule(buyer.stellarAddress);
}

async function targetOf(seller: TestSeller): Promise<DirectoryOffering> {
  const { offerings } = await directory.getOfferings();
  return offerings.find((o) => o.sellerPk === seller.signer.publicKeyHex)!;
}

async function openShop(options?: SellerOptions, stroops?: bigint) {
  deposit(stroops);
  const seller = net.addSeller(options);
  return { seller, target: await targetOf(seller), session: newSession() };
}

/** What "Reclaim Channel" does. */
async function reclaim(channelId: string, action: "close" | "refund") {
  const sdk = await loadStellarSdk();
  const signer = {
    address: buyer.stellarAddress,
    async signTransaction(xdr: string) {
      const transaction = sdk.TransactionBuilder.fromXDR(xdr, config.networkPassphrase);
      transaction.addSignature(buyer.stellarAddress, toBase64(await buyer.sign(transaction.hash())));
      return transaction.toXDR();
    },
  };
  const { reservedStroops } = (await ledger.getChannel(channelId))!;
  return (await ledger.reclaimChannel(signer, { channelId, action, reservedStroops })).status;
}

const account = () => net.ledger.getBuyer(buyer.stellarAddress)!;
const opened = () => records.list(buyer.stellarAddress);
const isRefusal = (code: string) => (err: unknown) => err instanceof SellerResponseError && err.code === code;

describe("one seller", () => {
  test("the first turn opens a channel, and the next ones use it", async () => {
    const { seller, target, session } = await openShop();
    const first = await readAll(session.infer(target, ask("question one")));
    const second = await readAll(session.infer(target, ask("question two")));
    assert.equal(first.text, "You said: question one");
    assert.equal(second.text, "You said: question two");
    assert.equal(first.receipt.channel_id, second.receipt.channel_id);
    assert.equal(account().activeChannels, 1);
    assert.equal(account().lockedStroops, 500_000n);
    assert.equal(opened().length, 1);
    assert.equal(opened()[0]!.channelIdHex, first.receipt.channel_id);
    for (const { headers, body } of seller.requests.filter((r) => r.op === "infer")) {
      assert.ok(headers["x-starcast-e2ee"]);
      assert.ok(!body.includes("question ") && !body.includes('"messages"'));
    }
  });

  test("two turns at once share one channel", async () => {
    const { target, session } = await openShop();
    const replies = await Promise.all([readAll(session.infer(target, ask("a"))), readAll(session.infer(target, ask("b")))]);
    assert.deepEqual(replies.map((r) => r.text), ["You said: a", "You said: b"]);
    assert.equal(account().activeChannels, 1);
  });

  test("the channel is written down before the seller hears of it", async () => {
    const { target, session } = await openShop();
    let known = 0;
    net.trouble = (call) => {
      if (call.endsWith("/infer")) known = opened().length;
      return undefined;
    };
    await readAll(session.infer(target, ask("hello")));
    assert.equal(known, 1);
  });

  test("the records hold no key and no signature", async () => {
    const { target, session } = await openShop();
    await readAll(session.infer(target, ask("a secret question")));
    const [record] = opened();
    assert.deepEqual(Object.keys(record!).sort(), [
      "buyer",
      "channelIdHex",
      "createdAtUnix",
      "deadlineLedger",
      "sellerAddress",
      "sellerPk",
      "signingKeyHex",
    ]);
    assert.equal(record!.signingKeyHex, buyer.publicKeyHex);
    assert.ok(!storage.dump().includes("secret question"));
  });

  test("a small deposit is reserved as far as it goes, and too little is refused", async () => {
    const { target, session } = await openShop({}, 300_000n);
    await readAll(session.infer(target, ask("hello")));
    assert.equal(account().lockedStroops, 300_000n);
    buyer = await Ed25519Signer.random();
    deposit(50_000n);
    await assert.rejects(readAll(newSession().infer(target, ask("hello"))), InsufficientFundsError);
    assert.equal(opened().length, 0);
  });
});

describe("a deposit that is not ready", () => {
  const reasonOf = async (session: BuyerSession, target: DirectoryOffering) => {
    const err = await readAll(session.infer(target, ask("hello"))).then(
      () => null,
      (e: unknown) => e,
    );
    assert.ok(err instanceof WalletSetupError, String(err));
    return err.reason;
  };

  test("says what is missing, and asks no seller", async () => {
    const seller = net.addSeller();
    const target = await targetOf(seller);
    net.fund(buyer.stellarAddress);
    assert.equal(await reasonOf(newSession(), target), "no_deposit");
    net.ledger.deposit(buyer.stellarAddress, "22".repeat(32), 1_000_000n);
    assert.equal(await reasonOf(newSession(), target), "session_key_not_authorized");
    net.ledger.rotateSigningKey(buyer.stellarAddress, buyer.publicKeyHex);
    assert.equal(await reasonOf(newSession(), target), "module_not_approved");
    assert.equal(seller.requests.length, 0);
    net.ledger.approveModule(buyer.stellarAddress);
    await readAll(newSession().infer(target, ask("hello")));
  });

  test("a failed attempt does not stand in the way of the next one", async () => {
    const target = await targetOf(net.addSeller());
    net.fund(buyer.stellarAddress);
    const session = newSession();
    assert.equal(await reasonOf(session, target), "no_deposit");
    deposit();
    assert.equal((await readAll(session.infer(target, ask("now")))).text, "You said: now");
  });

  test("a nonce that was bumped is taken from the ledger", async () => {
    const { target, session } = await openShop();
    net.ledger.bumpNonceFloor(buyer.stellarAddress, 9n);
    assert.equal((await readAll(session.infer(target, ask("hello")))).text, "You said: hello");
  });
});

describe("replacing a channel", () => {
  test("one that the seller settled because nobody used it", async () => {
    const { seller, target, session } = await openShop();
    const first = await readAll(session.infer(target, ask("one")));
    seller.now = () => Date.now() + 11 * 60_000;
    await seller.book.sweep();
    assert.equal(net.ledger.getChannel(first.receipt.channel_id)!.status, "closed");
    seller.now = () => Date.now();
    const second = await readAll(session.infer(target, ask("two")));
    assert.equal(second.text, "You said: two");
    assert.notEqual(second.receipt.channel_id, first.receipt.channel_id);
    assert.equal(account().activeChannels, 1);
  });

  test("a seller that wants more from the start gets it, up to a limit", async () => {
    const { target, session } = await openShop({ policy: { minReserveStroops: 800_000n } });
    assert.equal((await readAll(session.infer(target, ask("hello")))).text, "You said: hello");
    assert.equal(account().lockedStroops, 800_000n);

    const greedy = net.addSeller({ policy: { minReserveStroops: 60_000_000n } });
    await assert.rejects(readAll(session.infer(await targetOf(greedy), ask("hello"))), SellerResponseError);
    assert.equal(account().activeChannels, 1);
  });

  test("a seller that always refuses is not asked for ever", async () => {
    const { seller, target, session } = await openShop();
    let asked = 0;
    seller.respond = async () => {
      asked += 1;
      return jsonError(409, { code: "channel_closed", message: "Closed", retryable: false });
    };
    await assert.rejects(readAll(session.infer(target, ask("hello"))), isRefusal("channel_closed"));
    assert.equal(asked, 3);
  });

  test("a seller cannot make up that the wallet is not ready", async () => {
    const { seller, target, session } = await openShop();
    seller.respond = async () =>
      jsonError(402, { code: "reserve_rejected", reason: "module_not_approved", message: "Not approved", retryable: false });
    await assert.rejects(readAll(session.infer(target, ask("hello"))), isRefusal("reserve_rejected"));
    net.ledger.revokeModuleApproval(buyer.stellarAddress);
    await assert.rejects(readAll(newSession().infer(target, ask("hello"))), WalletSetupError);
  });

  test("one that is about to expire", async () => {
    let now = Date.now();
    const { seller, target } = await openShop();
    const session = newSession({ now: () => now });
    const first = await readAll(session.infer(target, ask("one")));
    now += 24 * 3_600_000;
    seller.now = () => now;
    const second = await readAll(session.infer(target, ask("two")));
    assert.notEqual(second.receipt.channel_id, first.receipt.channel_id);
  });

  test("a wrong bill ends the channel, and the next turn gets a new one", async () => {
    const { seller, target, session } = await openShop();
    seller.model.behaviour = "overbills";
    await assert.rejects(readAll(session.infer(target, ask("one", { max_output_tokens: 4_096 }))), ReceiptError);
    seller.model.behaviour = "good";
    assert.equal((await readAll(session.infer(target, ask("two")))).text, "You said: two");
    assert.equal(opened().length, 2);
  });

  test("other errors of a seller are passed on, and the channel stays", async () => {
    const { seller, target, session } = await openShop();
    await readAll(session.infer(target, ask("one")));
    const { respond } = seller;
    seller.respond = async () => jsonError(503, { code: "overloaded", message: "Busy", retryable: true });
    await assert.rejects(readAll(session.infer(target, ask("two"))), isRefusal("overloaded"));
    seller.respond = respond;
    await readAll(session.infer(target, ask("three")));
    assert.equal(opened().length, 1);
  });

  test("a long chat raises the reserve", async () => {
    const { seller, session } = await openShop();
    seller.offered = { ...offering, pricing_nusd: { ...offering.pricing_nusd, output: 100_000 } };
    const target = await targetOf(seller);
    await readAll(session.infer(target, ask("one", { max_output_tokens: 400 })));
    const before = account().lockedStroops;
    await readAll(session.infer(target, ask("two", { max_output_tokens: 1_200 })));
    assert.ok(account().lockedStroops > before);
    assert.equal(account().activeChannels, 1);
  });
});

describe("the manifest", () => {
  test("is fetched again before it expires", async () => {
    const { target, seller } = await openShop();
    const now = Date.now() + 290_000;
    seller.now = () => now;
    const session = newSession({ now: () => now });
    assert.equal((await readAll(session.infer(target, ask("late")))).text, "You said: late");
  });

  test("with another price needs a new yes", async () => {
    const { target, seller, session } = await openShop();
    seller.offered = { ...offering, pricing_nusd: { ...offering.pricing_nusd, output: 999 } };
    // Also if the old one has not expired yet: the seller refuses the old price.
    await assert.rejects(readAll(session.infer(target, ask("hello"))), isRefusal("price_changed"));
    const now = Date.now() + 290_000;
    seller.now = () => now;
    await assert.rejects(readAll(newSession({ now: () => now }).infer(target, ask("hello"))), isRefusal("price_changed"));
    // With the new price in view it works.
    seller.now = () => Date.now();
    await readAll(session.infer(await targetOf(seller), ask("hello")));
  });

  test("that lost its key is a downgrade, whatever the user allows", async () => {
    const { target, seller, session } = await openShop();
    await readAll(session.infer(target, ask("one")));
    seller.e2ee = undefined;
    const requests = seller.requests.length;
    const plain = await targetOf(seller);
    assert.equal(plain.supportsE2ee, false);
    for (const requireE2ee of [true, false]) {
      await assert.rejects(readAll(session.infer(plain, ask("two"), { requireE2ee })), E2eeError);
    }
    const now = Date.now() + 290_000;
    seller.now = () => now;
    await assert.rejects(readAll(newSession({ now: () => now }).infer(target, ask("two"), { requireE2ee: false })), E2eeError);
    assert.equal(seller.requests.length, requests);
  });

  test("without a key needs the user's yes", async () => {
    const { target, seller, session } = await openShop({ encrypts: false });
    await assert.rejects(readAll(session.infer(target, ask("hello"))), E2eeError);
    assert.equal(seller.requests.length, 0);
    assert.equal((await readAll(session.infer(target, ask("hello"), { requireE2ee: false }))).text, "You said: hello");
  });
});

describe("approved sessions", () => {
  test("a Market requirement remains binding at execution, before a channel can open", async () => {
    const { target, seller, session } = await openShop();
    const request = ask("must stay local");
    const { approval } = planTurn(target, request, null);
    for (const filter of ["Local", "Verified TEE"] as const) {
      await assert.rejects(readAll(session.infer(target, request, { approval: { ...approval, filters: [filter] } })),
        { name: "ReplyError", code: "route_unavailable", message: filter === "Local"
          ? "Doesn’t match the “Run by seller” filter" : "Hardware verification is unavailable" });
    }
    assert.equal(seller.requests.length, 0);
    assert.equal(account().lockedStroops, 0n);
  });

  test("a changed processor, lower cap or larger lock fails before the first message", async () => {
    const { target, seller, session } = await openShop();
    const request = ask("secret");
    const { approval, minAdditionalStroops } = planTurn(target, request, null);
    for (const bad of [{ ...approval, maxTurnStroops: approval.maxTurnStroops - 1n },
      { ...approval, maxAdditionalLockStroops: minAdditionalStroops - 1n }]) {
      await assert.rejects(readAll(session.infer(target, request, { approval: bad })), isRefusal("price_changed"));
    }
    seller.offered = { ...offering, aliases: [`starcast/hosted/partner/${offering.service_id}`] };
    await assert.rejects(readAll(session.infer(target, request, { approval })), isRefusal("price_changed"));
    assert.equal(seller.requests.length, 0);
    assert.equal(account().lockedStroops, 0n);
  });

  test("a higher seller minimum cannot silently obtain another approved reserve", async () => {
    const { target, session, seller } = await openShop();
    const request = ask("one");
    const { approval } = planTurn(target, request, null);
    seller.respond = async () => jsonError(402, {
      code: "reserve_required", min_reserve_stroops: "1500000", message: "More", retryable: false,
    });
    await assert.rejects(readAll(session.infer(target, request, { approval })), isRefusal("reserve_required"));
    assert.equal(opened().length, 1);
    assert.equal(account().lockedStroops, 0n);
  });

  test("separate encrypted evidence for two requests survives reload and the redacted export", async () => {
    const { target } = await openShop();
    const key = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    const keys = { get: async () => key, getOrCreate: async () => key };
    const history = new ChatHistory(storage, keys);
    const journal = new ActivityJournal(history);
    await journal.keepProof(true);
    const session = newSession({ observe: journal.observe });
    for (const id of ["a", "b"]) {
      const request = ask(`never exported ${id}`);
      const quote = planTurn(target, request, session.currentLock(target.sellerPk));
      assert.equal(quote.approval.maxAdditionalLockStroops, id === "a" ? 500_000n : 0n);
      await readAll(session.infer(target, request, { approval: quote.approval, threadId: "thread", messageId: id }));
    }
    assert.equal(opened().length, 1);
    for (const name of storage.keys(ACTIVITY_PREFIX)) assert.match(storage.getItem(name)!, /^enc\.chat\.v1\./);
    const next = new ChatHistory(storage, keys);
    await next.open();
    const loaded = new ActivityJournal(next);
    loaded.reload();
    const { entries } = loaded.getSnapshot();
    assert.equal(entries.length, 2);
    assert.deepEqual(entries.map(e => e.bill!.seq).sort(), ["1", "2"]);
    assert.equal(entries[0]!.channelId, entries[1]!.channelId);
    for (const entry of entries) {
      assert.equal(entry.stage, "authorized");
      assert.equal(entry.responseChecked, true);
      assert.equal(await hasMatchingSignature(entry), true);
      assert.equal(await hasMatchingSignature({ ...entry, receipt: entries.find(e => e !== entry)!.receipt }), false);
      const bill = entry.bill!;
      for (const change of [{ turnNusd: "999999" }, { cumulativeStroops: "999999" }, { seq: "999" },
        { pricing: { ...bill.pricing, input: 999 } }, { usage: { ...bill.usage, output_tokens: 999 } }]) {
        assert.equal(await hasMatchingSignature({ ...entry, bill: { ...bill, ...change } }), false);
      }
    }
    const exported = exportActivity(entries);
    assert.doesNotMatch(exported, /never exported|thread|channel|sig|hash|key|address|attachment/i);
    assert.ok(!exported.includes(target.sellerPk));
    await loaded.keepProof(false);
    assert.ok(loaded.getSnapshot().entries.every(e => e.receipt === undefined));
    await loaded.clear();
    assert.equal(loaded.getSnapshot().entries.length, 0);
    assert.equal(opened().length, 1, "clearing history preserves recovery");
  });

  test("dismissing an older interruption cannot erase another tab’s signed bill or suppress the new alert", async () => {
    const { session, target } = await openShop();
    const { receipt } = await readAll(session.infer(target, ask("a private prompt")));
    const requestId = receipt.request_id, channelId = receipt.channel_id;
    const journal = new ActivityJournal(storage);
    const otherTab = new ActivityJournal(storage);
    assert.equal(journal.getSnapshot().alerts, false);
    await journal.enableAlerts(true);
    await journal.keepProof(true);
    await journal.observe({ stage: "submitted", requestId, channelId, sellerPk: target.sellerPk, threadId: "thread",
      serviceId: receipt.service_id, processors: "private processors", encrypted: true, startedAt: 100 });
    const current = () => journal.getSnapshot().entries[0]!;
    assert.equal(reviewReason(current(), 120_100, "thread"), null);
    assert.equal(reviewReason(current(), 120_099, null), null);
    assert.equal(reviewReason(current(), 120_100, null), "Delivery unconfirmed");
    await journal.observe({ stage: "interrupted", requestId });
    await journal.observe({ stage: "receiving", requestId });
    assert.equal(current().stage, "interrupted");
    otherTab.reload();
    assert.ok(otherTab.getSnapshot().alerts);
    await journal.review(requestId, "interrupted");
    assert.equal(reviewReason(current(), 120_100, null), null);
    await journal.observe({ stage: "checked", requestId, receipt, responseChecked: false });
    await journal.observe({ stage: "authorized", requestId });
    await otherTab.review(requestId, "interrupted");
    journal.reload();
    assert.equal(current().stage, "authorized");
    assert.deepEqual(current().timeline?.map(t => t.stage), ["submitted", "interrupted", "checked", "authorized"]);
    assert.ok(await hasMatchingSignature(current()));
    assert.equal(reviewReason(current(), 120_100, null), "Bill received for an incomplete reply");
    await journal.review(requestId, "authorized");
    journal.reload();
    assert.equal(reviewReason(current(), 120_100, null), null);
    const failed = { channelId, sellerAddress: target.sellerAddress, reason: "private failure", status: "failed" } as const;
    journal.settled("buyer", [failed, failed]);
    assert.equal(journal.getSnapshot().settlementIssues.size, 1);
    journal.resolved(channelId);
    assert.equal(journal.getSnapshot().settlementIssues.size, 0);
    journal.settled("buyer", [failed]);
    await journal.enableAlerts(false);
    assert.equal(journal.getSnapshot().settlementIssues.size, 0);
    const csv = exportActivityCsv([current(), { ...current(), serviceId: "=formula,\nprivate" }]);
    assert.equal(csv.trim().split("\n").length, 3);
    assert.doesNotMatch(csv, /private|formula|prompt|thread|channel|seller_pk|request_id|sig|hash|receipt|key|address/i);
    assert.ok(csv.includes(receipt.service_id));
    assert.ok(!csv.includes(channelId));
    await journal.clear();
    assert.deepEqual(storage.keys(ACTIVITY_PREFIX + "reviewed."), []);
  });

  test("database failure or disabled history never creates a plaintext fallback", async () => {
    const { target } = await openShop();
    const broken = async (): Promise<CryptoKey> => { throw new Error("No local key"); };
    const history = new ChatHistory(storage, { get: broken, getOrCreate: broken });
    const journal = new ActivityJournal(history);
    const session = newSession({ observe: journal.observe });
    await readAll(session.infer(target, ask("do not store")));
    assert.equal(journal.getSnapshot().saved, false);
    assert.equal(storage.keys(ACTIVITY_PREFIX).length, 0);
    history.setEnabled(false);
    await readAll(session.infer(target, ask("session only")));
    assert.equal(storage.keys(ACTIVITY_PREFIX).length, 0);
    assert.equal(journal.getSnapshot().entries.length, 2);
  });
});

describe("settling", () => {
  test("closes only the channel selected and can resume the other after reload", async () => {
    const { target, session } = await openShop();
    const other = await targetOf(net.addSeller());
    const first = await readAll(session.infer(target, ask("one")));
    const second = await readAll(session.infer(other, ask("two")));
    assert.equal((await session.settleChannel(first.receipt.channel_id))?.status, "settled");
    assert.deepEqual(opened().map(r => r.channelIdHex), [second.receipt.channel_id]);
    assert.equal(await session.settleChannel(first.receipt.channel_id), null);
    assert.equal(account().activeChannels, 1);
    const later = newSession({ records: new ChannelRecords(storage) });
    assert.equal((await later.settleChannel(second.receipt.channel_id))?.status, "settled");
    assert.equal(account().activeChannels, 0);
  });
  test("closes the channels of all sellers and returns the rest", async () => {
    const { target, session } = await openShop();
    const other = await targetOf(net.addSeller());
    await readAll(session.infer(target, ask("one")));
    await readAll(session.infer(other, ask("two")));
    assert.equal(account().activeChannels, 2);
    const results = await session.settleAll();
    assert.deepEqual(results.map((r) => r.status), ["settled", "settled"]);
    const spent = results.reduce((sum, r) => sum + (r.status === "settled" ? r.spentStroops : 0n), 0n);
    assert.ok(spent > 0n);
    assert.equal(account().activeChannels, 0);
    assert.equal(account().availableStroops, 2_000_000n - spent);
    assert.deepEqual(opened(), []);
    assert.deepEqual(await session.settleAll(), []);
    // And the next chat opens a new one.
    await readAll(session.infer(target, ask("three")));
    assert.equal(account().activeChannels, 1);
  });

  test("includes the channels of an earlier page load", async () => {
    const { target, session } = await openShop();
    const { receipt } = await readAll(session.infer(target, ask("one")));
    const later = newSession({ records: new ChannelRecords(storage) });
    const [result] = await later.settleAll();
    assert.equal(result!.status, "settled");
    assert.equal(result!.channelId, receipt.channel_id);
    assert.equal(account().activeChannels, 0);
  });

  test("with a lost key it points to the way over the ledger", async () => {
    const { target, session } = await openShop();
    const { receipt } = await readAll(session.infer(target, ask("one")));
    // What a page load does to a Freighter session.
    const key = await Ed25519Signer.random();
    const later = newSession({ signer: key });
    const [result] = await later.settleAll();
    assert.equal(result!.status, "needs_request_close");
    assert.equal(result!.channelId, receipt.channel_id);
    assert.equal(opened().length, 1);
  });

  test("a seller that is offline does not hold up the others", async () => {
    const { seller, target, session } = await openShop();
    const other = await targetOf(net.addSeller());
    await readAll(session.infer(target, ask("one")));
    await readAll(session.infer(other, ask("two")));
    net.trouble = (call) => (call.includes(seller.signer.publicKeyHex) ? "offline" : undefined);
    const results = await session.settleAll();
    assert.deepEqual(results.map((r) => r.status).sort(), ["needs_request_close", "settled"]);
    assert.equal(opened().length, 1);
    net.trouble = () => undefined;
    assert.deepEqual((await session.settleAll()).map((r) => r.status), ["settled"]);
  });

  test("a channel that never came to be is forgotten once its reserve is void", async () => {
    const { seller, target, session } = await openShop();
    net.trouble = (call) => (call.endsWith("/infer") ? "offline" : undefined);
    await assert.rejects(readAll(session.infer(target, ask("one"))));
    net.trouble = () => undefined;
    // The seller may still open it.
    assert.deepEqual((await session.settleAll()).map((r) => r.status), ["nothing_to_do"]);
    assert.equal(opened().length, 1);
    net.ledger.sequence += 200;
    assert.deepEqual((await newSession().settleAll()).map((r) => r.status), ["nothing_to_do"]);
    assert.equal(opened().length, 0);
    assert.equal(seller.requests.filter((r) => r.op === "infer").length, 0);
  });

  describe("a seller that says it has settled", () => {
    /** Settles at once if the ledger does not show the close, instead of after some seconds. */
    const hasty = { closeConfirmMs: 20, closePollMs: 2 };

    /** Has the seller answer every close with an ack that is made up, and do nothing. */
    function forgeAck(seller: TestSeller, change: Record<string, unknown> = {}) {
      const { respond } = seller;
      const asked: string[] = [];
      seller.respond = async (url, init) => {
        if (!url.endsWith("/close")) return respond.call(seller, url, init);
        const { channel_id } = JSON.parse(init.body as string) as { channel_id: string };
        asked.push(channel_id);
        const ack = { type: "close_ack", channel_id, status: "settled", spent_stroops: "0", tx_hash: null, ...change };
        return Response.json(ack);
      };
      return { asked, stop: () => void (seller.respond = respond) };
    }

    test("but has not leaves the channel on record, however often it is asked", async () => {
      const { seller, target } = await openShop();
      const session = newSession(hasty);
      const { receipt } = await readAll(session.infer(target, ask("one")));
      forgeAck(seller);
      // Twice, as the channel must not be taken for closed the second time. Then after a page load.
      for (const current of [session, session, newSession(hasty)]) {
        const results = await current.settleAll();
        assert.equal(results.length, 1);
        const [result] = results;
        assert.ok(result!.status === "needs_request_close", result!.status);
        assert.equal(result!.channelId, receipt.channel_id);
        assert.match(result!.reason, /reported a payment that Stellar hasn’t confirmed$/);
        assert.equal(net.ledger.getChannel(receipt.channel_id)!.status, "active");
        assert.deepEqual(opened().map((r) => r.channelIdHex), [receipt.channel_id]);
      }
      assert.equal(account().lockedStroops, 500_000n);

      // The next chat gets a channel of its own, and the way over the ledger is still open.
      const next = await readAll(session.infer(target, ask("two")));
      assert.notEqual(next.receipt.channel_id, receipt.channel_id);
      assert.equal(await reclaim(receipt.channel_id, "close"), "waiting");
      net.ledger.sequence += 200;
      assert.equal(await reclaim(receipt.channel_id, "refund"), "returned");
      const left = await session.settleAll();
      assert.equal(left.find((r) => r.channelId === receipt.channel_id)!.status, "nothing_to_do");
      assert.deepEqual(opened().map((r) => r.channelIdHex), [next.receipt.channel_id]);
    });

    test("and names another channel is not believed, and can still settle", async () => {
      const { seller, target } = await openShop();
      const session = newSession(hasty);
      const { receipt } = await readAll(session.infer(target, ask("one")));
      const forged = forgeAck(seller, { channel_id: "ab".repeat(32) });
      for (const current of [session, newSession(hasty)]) {
        const [result] = await current.settleAll();
        assert.ok(result!.status === "needs_request_close", result!.status);
        assert.match(result!.reason, /another channel$/);
        assert.equal(result!.channelId, receipt.channel_id);
        assert.equal(opened().length, 1);
      }
      assert.deepEqual(forged.asked, [receipt.channel_id, receipt.channel_id]);

      forged.stop();
      assert.deepEqual((await session.settleAll()).map((r) => r.status), ["settled"]);
      assert.equal(net.ledger.getChannel(receipt.channel_id)!.status, "closed");
      assert.deepEqual(opened(), []);
    });

    test("without naming a channel is not believed", async () => {
      const { seller, target } = await openShop();
      const session = newSession(hasty);
      await readAll(session.infer(target, ask("one")));
      forgeAck(seller, { channel_id: undefined });
      const [result] = await session.settleAll();
      assert.ok(result!.status === "needs_request_close", result!.status);
      assert.equal(opened().length, 1);
    });

    /** Shows each channel as it was, or fails, for the first `reads` reads after a close. */
    function lagging(reads: number, fails = false): BuyerLedger {
      return {
        latestLedger: () => ledger.latestLedger(),
        getBuyer: (address) => ledger.getBuyer(address),
        isModuleApproved: (address) => ledger.isModuleApproved(address),
        checkNewLocks: () => ledger.checkNewLocks(),
        getChannelsConfig: () => ledger.getChannelsConfig(),
        async getChannel(id) {
          const channel = await ledger.getChannel(id);
          if (channel?.status !== "closed" || reads-- <= 0) return channel;
          if (fails) throw new Error("The RPC node is down");
          return { ...channel, status: "active" };
        },
      };
    }

    test("is believed as soon as the ledger shows it", async () => {
      for (const fails of [false, true]) {
        const { target } = await openShop();
        const session = newSession({ ledger: lagging(3, fails), closeConfirmMs: 5_000, closePollMs: 1 });
        const { receipt } = await readAll(session.infer(target, ask("one")));
        const [result] = await session.settleAll();
        assert.ok(result!.status === "settled", result!.status);
        assert.equal(result!.spentStroops, BigInt(receipt.cumulative_amount_stroops));
        assert.deepEqual(opened(), []);
      }
    });

    test("is asked about again if the ledger cannot be read", async () => {
      const { target } = await openShop();
      const session = newSession({ ledger: lagging(1_000, true), ...hasty });
      await readAll(session.infer(target, ask("one")));
      const [result] = await session.settleAll();
      assert.ok(result!.status === "failed", result!.status);
      assert.equal(opened().length, 1);
      assert.deepEqual((await newSession().settleAll()).map((r) => r.status), ["nothing_to_do"]);
      assert.deepEqual(opened(), []);
    });
  });

  describe("a seller that is gone", () => {
    const isReclaimable = (results: Awaited<ReturnType<BuyerSession["settleAll"]>>, reason: RegExp) => {
      assert.equal(results.length, 1);
      const [result] = results;
      assert.ok(result!.status === "needs_request_close", result!.status);
      assert.match(result!.reason, reason);
      assert.doesNotMatch(result!.reason, /\.$/, "the page puts a full stop behind it");
      assert.deepEqual(opened().map((r) => r.channelIdHex), [result!.channelId]);
    };

    test("leaves a channel that can be reclaimed, before and after it expires", async () => {
      const { seller, target, session } = await openShop();
      const { receipt } = await readAll(session.infer(target, ask("one")));
      const ways: [() => void, RegExp, RegExp][] = [
        [
          () => {
            net.trouble = (call) => (call.includes(seller.signer.publicKeyHex) ? "offline" : undefined);
          },
          /^The seller could not be reached$/,
          /^The seller could not be reached$/,
        ],
        [
          () => {
            const gone = jsonError(404, { code: "seller_not_found", message: "No such seller.", retryable: false });
            net.trouble = (call) => (call.includes(seller.signer.publicKeyHex) ? gone.clone() : undefined);
            net.sellers.length = 0;
          },
          /^The seller did not answer$/,
          /^The seller is no longer listed in the directory$/,
        ],
        [
          () => {
            net.trouble = (call) => (call.startsWith("/v1/") ? jsonError(500, { code: "x", message: "x" }) : undefined);
          },
          /^The seller didn’t confirm payment$/,
          /^The directory did not answer$/,
        ],
      ];
      for (const [leave, reason, afterReload] of ways) {
        leave();
        isReclaimable(await session.settleAll(), reason);
        isReclaimable(await newSession().settleAll(), afterReload);
      }
      // About a day later. The ledger does not return the reserve by itself.
      net.ledger.sequence = net.ledger.getChannel(receipt.channel_id)!.expiryLedger + 1;
      isReclaimable(await session.settleAll(), /^The seller didn’t confirm payment$/);
      isReclaimable(await newSession().settleAll(), /^The directory did not answer$/);

      net.trouble = () => undefined;
      assert.equal(await reclaim(receipt.channel_id, "refund"), "returned");
      assert.equal(account().lockedStroops, 0n);
      assert.deepEqual((await session.settleAll()).map((r) => r.status), ["nothing_to_do"]);
      assert.deepEqual(opened(), []);
    });

    test("after it has settled leaves nothing to do", async () => {
      const { seller, target, session } = await openShop();
      const { receipt } = await readAll(session.infer(target, ask("one")));
      const { respond } = seller;
      seller.respond = async (url, init) => {
        await respond.call(seller, url, init);
        throw new TypeError("fetch failed");
      };
      assert.deepEqual((await session.settleAll()).map((r) => r.status), ["nothing_to_do"]);
      assert.equal(net.ledger.getChannel(receipt.channel_id)!.status, "closed");
      assert.deepEqual(opened(), []);
      assert.deepEqual(await session.settleAll(), []);
    });

    test("is a failure only if the ledger cannot be read either", async () => {
      const { target, session } = await openShop();
      await readAll(session.infer(target, ask("one")));
      net.trouble = () => "offline";
      for (const current of [session, newSession()]) {
        const [result] = await current.settleAll();
        assert.ok(result!.status === "failed", result!.status);
        assert.match(result!.reason, /Could not reach the Stellar network/);
        assert.equal(opened().length, 1);
      }
      net.trouble = () => undefined;
      assert.deepEqual((await session.settleAll()).map((r) => r.status), ["settled"]);
    });
  });

  describe("a seller that takes for ever", () => {
    const LATE = /^The seller did not finish closing in time$/;
    /** `Response.body` of a space every few milliseconds, which never ends. */
    function drip(status = 200) {
      const state = { isCancelled: false };
      let timer: ReturnType<typeof setInterval> | undefined;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          timer = setInterval(() => controller.enqueue(new Uint8Array([0x20])), 5);
        },
        cancel() {
          clearInterval(timer);
          state.isCancelled = true;
        },
      });
      return { state, response: new Response(body, { status, headers: { "content-type": "application/json" } }) };
    }

    /** Has the seller drip its answers to `op`, after it did what was asked if `obeys` is set. */
    function slowDown(seller: TestSeller, { op = "close", status = 200, obeys = false } = {}) {
      const { respond } = seller;
      const answers: { isCancelled: boolean }[] = [];
      seller.respond = async (url, init) => {
        if (!url.endsWith(`/${op}`)) return respond.call(seller, url, init);
        if (obeys) await respond.call(seller, url, init);
        const { state, response } = drip(status);
        answers.push(state);
        return response;
      };
      return { answers, stop: () => void (seller.respond = respond) };
    }

    async function timed<T>(work: Promise<T>): Promise<{ value: T; ms: number }> {
      const start = performance.now();
      return { value: await work, ms: performance.now() - start };
    }

    test("keeps its channel, and an honest one next to it settles", async () => {
      const { seller, target } = await openShop();
      const session = newSession({ closeTimeoutMs: 100 });
      const other = net.addSeller();
      const slow = await readAll(session.infer(target, ask("one")));
      const honest = await readAll(session.infer(await targetOf(other), ask("two")));
      const { answers, stop } = slowDown(seller);
      // In the session that opened it, and after a page load.
      for (const [current, count] of [[session, 2], [newSession({ closeTimeoutMs: 100 }), 1]] as const) {
        const { value: results, ms } = await timed(current.settleAll());
        assert.ok(ms >= 90 && ms < 3_000, `${ms} ms`);
        assert.equal(results.length, count);
        const late = results.find((r) => r.channelId === slow.receipt.channel_id);
        assert.ok(late?.status === "needs_request_close", late?.status);
        assert.match(late.reason, LATE);
        if (count === 2) assert.equal(results.find((r) => r.channelId === honest.receipt.channel_id)!.status, "settled");
        assert.deepEqual(opened().map((r) => r.channelIdHex), [slow.receipt.channel_id]);
      }
      assert.deepEqual(answers, [{ isCancelled: true }, { isCancelled: true }], "nobody goes on reading");
      assert.equal(net.ledger.getChannel(slow.receipt.channel_id)!.status, "active");
      assert.equal(await reclaim(slow.receipt.channel_id, "close"), "waiting");

      stop();
      assert.deepEqual((await session.settleAll()).map((r) => r.status), ["settled"]);
      assert.deepEqual(opened(), []);
    });

    test("has nothing left to do if the ledger shows that it has settled", async () => {
      const { seller, target } = await openShop();
      const session = newSession({ closeTimeoutMs: 100 });
      const { receipt } = await readAll(session.infer(target, ask("one")));
      slowDown(seller, { obeys: true });
      assert.deepEqual((await session.settleAll()).map((r) => r.status), ["nothing_to_do"]);
      assert.equal(net.ledger.getChannel(receipt.channel_id)!.status, "closed");
      assert.deepEqual(opened(), []);
    });

    test("cannot do it with an error or a voucher either, nor by never answering", async () => {
      const { seller, target } = await openShop();
      const session = newSession({ closeTimeoutMs: 100 });
      const { respond } = seller;
      let hangUp = (_reason: Error) => {};
      const ways: (() => void)[] = [
        () => slowDown(seller, { status: 500 }),
        () => {
          // Without its last voucher, the channel has to be paid before it can be closed.
          seller.respond = async (url, init) => {
            const isInfer = url.endsWith("/infer");
            return isInfer ? respond.call(seller, url, init) : drip().response;
          };
        },
        () => {
          // This `fetch` does not even listen to its signal.
          seller.respond = (url, init) =>
            url.endsWith("/infer") ? respond.call(seller, url, init) : new Promise((_, reject) => (hangUp = reject));
        },
      ];
      await readAll(session.infer(target, ask("one")));
      for (const slowly of ways) {
        slowly();
        const { value: results, ms } = await timed(session.settleAll());
        assert.ok(ms < 3_000, `${ms} ms`);
        assert.equal(results.length, 1);
        const [result] = results;
        assert.ok(result!.status === "needs_request_close", result!.status);
        assert.match(result!.reason, LATE);
        assert.equal(opened().length, 1);
        seller.respond = respond;
      }
      hangUp(new TypeError("fetch failed"));
    });

    test("can be given up on earlier by the caller, which is no verdict on the seller", async () => {
      const { seller, target } = await openShop();
      const session = newSession({ closeTimeoutMs: 60_000 });
      await readAll(session.infer(target, ask("one")));
      const { answers, stop } = slowDown(seller);
      for (const current of [session, newSession({ closeTimeoutMs: 60_000 })]) {
        const { value: results, ms } = await timed(current.settleAll(AbortSignal.timeout(50)));
        assert.ok(ms < 3_000, `${ms} ms`);
        assert.deepEqual(results.map((r) => r.status), ["failed"]);
        assert.equal(opened().length, 1);
      }
      assert.deepEqual(answers, [{ isCancelled: true }, { isCancelled: true }]);
      stop();
      assert.deepEqual((await session.settleAll(new AbortController().signal)).map((r) => r.status), ["settled"]);
    });
  });

  describe("a channel that nobody has seen on the ledger", () => {
    /** A turn whose request got no answer. `deliver` lets the seller have it after all, and open the channel. */
    async function loseRequest() {
      const { seller, target } = await openShop();
      let deliver: () => Promise<unknown> = () => assert.fail("no request was sent");
      const session = newSession({
        fetch: async (url, init = {}) => {
          deliver = () => seller.respond(url, init);
          throw new TypeError("fetch failed");
        },
      });
      await assert.rejects(readAll(session.infer(target, ask("one"))));
      assert.equal(opened().length, 1);
      return { deliver: () => deliver(), deadline: opened()[0]!.deadlineLedger };
    }

    test("is not forgotten if its seller opens it while the ledger is read", async () => {
      const { deliver, deadline } = await loseRequest();
      net.ledger.sequence = deadline;
      let reads = 0;
      /** Between the first two reads, the seller opens the channel and its deadline passes. */
      const afterRead = async <T>(value: T): Promise<T> => {
        if (++reads === 1) {
          await deliver();
          net.ledger.sequence = deadline + 50;
        }
        return value;
      };
      const racing: BuyerLedger = {
        latestLedger: async () => afterRead(await ledger.latestLedger()),
        getChannel: async (id) => afterRead(await ledger.getChannel(id)),
        getBuyer: (address) => ledger.getBuyer(address),
        isModuleApproved: (address) => ledger.isModuleApproved(address),
        checkNewLocks: () => ledger.checkNewLocks(),
        getChannelsConfig: () => ledger.getChannelsConfig(),
      };
      const [result] = await newSession({ ledger: racing }).settleAll();
      assert.ok(reads >= 2);
      // This page does not know the turn, so it signs for no bill. The way over the ledger is still open.
      assert.equal(result!.status, "needs_request_close");
      assert.deepEqual(opened().map((r) => r.channelIdHex), [result!.channelId]);
      assert.equal(account().lockedStroops, 500_000n);
      assert.equal(await reclaim(result!.channelId, "close"), "waiting");
      net.ledger.sequence += 200;
      assert.equal(await reclaim(result!.channelId, "refund"), "returned");
      assert.equal(account().lockedStroops, 0n);
    });

    test("is kept until its deadline is some ledgers ago", async () => {
      const { deadline } = await loseRequest();
      for (const [late, kept] of [[0, 1], [1, 1], [5, 1], [6, 0]] as const) {
        net.ledger.sequence = deadline + late;
        assert.deepEqual((await newSession().settleAll()).map((r) => r.status), ["nothing_to_do"]);
        assert.equal(opened().length, kept, `${late} ledgers after the deadline`);
      }
    });
  });

  test("other accounts' channels are left alone, and so are records that make no sense", async () => {
    const { target, session } = await openShop();
    await readAll(session.infer(target, ask("one")));
    const [record] = opened();
    const someone = await Ed25519Signer.random();
    records.add({ ...record!, channelIdHex: "ee".repeat(32), buyer: someone.stellarAddress });
    storage.setItem("starcast.v2.channel.a", '{"channelIdHex":"nonsense"}');
    storage.setItem("starcast.v2.channel.b", "{broken");
    assert.equal((await session.settleAll()).length, 1);
    assert.equal(records.list(someone.stellarAddress).length, 1);
    storage.getItem = () => {
      throw new DOMException("Blocked", "SecurityError");
    };
    assert.deepEqual(opened(), []);
  });
});

