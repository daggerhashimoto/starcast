/** Buying from several sellers with one deposit: opening, reusing, replacing and settling channels. */

import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { ChannelRecords } from "../src/lib/channel_records.js";
import { DirectoryClient, type DirectoryOffering } from "../src/lib/directory.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { E2eeError } from "../src/lib/e2ee.js";
import { InsufficientFundsError, ReceiptError, SellerResponseError, WalletSetupError } from "../src/lib/errors.js";
import { BuyerSession, type BuyerSessionOptions } from "../src/lib/session.js";
import { StarcastLedger } from "../src/lib/soroban.js";
import { MemoryStorage, type SellerOptions, type TestSeller, ask, jsonError, offering, readAll } from "./support.js";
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

describe("settling", () => {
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
    assert.deepEqual(results.map((r) => r.status).sort(), ["failed", "settled"]);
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

