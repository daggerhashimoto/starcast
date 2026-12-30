/** Buying after a stopped, missing or ambiguous first channel response. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChannelRecords } from "../src/lib/channel_records.js";
import { DirectoryClient } from "../src/lib/directory.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { BuyerSession } from "../src/lib/session.js";
import { StarcastLedger } from "../src/lib/soroban.js";
import { planTurn } from "../src/lib/turn_budget.js";
import { MemoryStorage, ask, readAll } from "./support.js";
import { FakeTestnet, config } from "./testnet.js";

async function fixture(stop?: AbortController, outputPrice?: number) {
  const net = new FakeTestnet();
  globalThis.fetch = net.fetch as typeof fetch;
  const seller = net.addSeller();
  if (outputPrice) seller.offered = { ...seller.offered, pricing_nusd: { ...seller.offered.pricing_nusd, output: outputPrice } };
  const signer = await Ed25519Signer.random();
  const address = signer.stellarAddress;
  net.fund(address);
  net.ledger.deposit(address, signer.publicKeyHex, 2_000_000n);
  net.ledger.approveModule(address);
  const directory = new DirectoryClient(config, net.fetch);
  const target = (await directory.getOfferings()).offerings[0]!;
  const records = new ChannelRecords(new MemoryStorage());
  const ledger = new StarcastLedger(config, { fetch: net.fetch, sleep: async () => {} });
  const session = new BuyerSession({ config, address, signer, ledger, directory, records, fetch: net.fetch,
    observe: async update => { if (update.stage === "submitted") stop?.abort(); } });
  const lock = () => session.currentLock(target.sellerPk);
  const quote = (text: string) => planTurn(target, ask(text), lock());
  const buy = (text: string, approval = quote(text).approval, signal?: AbortSignal) =>
    readAll(session.infer(target, ask(text), { approval, signal }));
  const account = () => net.ledger.getBuyer(address)!;
  return { net, seller, quote, lock, buy, account, records: () => records.list(address) };
}

test("stop before dispatch releases the unsent reserve and reviews the full next lock", async () => {
  const stop = new AbortController();
  const { seller, account, quote, buy, lock, records } = await fixture(stop);
  await assert.rejects(buy("stop", undefined, stop.signal), { name: "AbortError" });
  assert.equal(account().lockedStroops, 0n);
  assert.equal(seller.requests.length, 0);
  assert.equal(records().length, 0);
  assert.equal(lock(), null);
  const next = quote("next");
  assert.equal(next.lockedStroops, 0n);
  assert.equal(next.approval.maxAdditionalLockStroops, 500_000n);
  await buy("next");
  assert.equal(account().activeChannels, 1);
});

for (const landed of [false, true]) test("lost opening response with " + (landed ? "an active reserve" : "no ledger record"), async () => {
  const { net, seller, quote, buy, account, lock, records } = await fixture();
  const respond = seller.respond.bind(seller);
  seller.respond = async (...args) => {
    seller.respond = respond;
    if (landed) await (await respond(...args)).text();
    throw new TypeError("lost first response");
  };
  await assert.rejects(buy("first"));
  assert.equal(account().lockedStroops, landed ? 500_000n : 0n);
  const pending = quote("next");
  assert.equal(pending.unconfirmed, true);
  assert.equal(pending.lockedStroops, 0n);
  assert.equal(pending.approval.maxAdditionalLockStroops, 500_000n);
  assert.equal(pending.reservedAfterStroops, 500_000n);
  assert.equal(records().length, 1);
  const channel = records()[0]!.channelIdHex;
  assert.equal(pending.approval.channelId, channel);
  const count = seller.requests.length;
  for (const bad of [{ ...pending.approval, maxAdditionalLockStroops: 0n },
    { ...pending.approval, reviewedLockStroops: 500_000n, maxAdditionalLockStroops: 0n }]) {
    await assert.rejects(buy("next", bad), { code: "price_changed" });
  }
  net.trouble = call => call === "get_channel" ? "offline" : undefined;
  await assert.rejects(buy("next", pending.approval));
  assert.equal(seller.requests.length, count);
  assert.equal(lock()?.unconfirmed, true);
  net.trouble = () => undefined;
  const next = await buy("next", pending.approval);
  assert.equal(next.receipt.channel_id, channel);
  assert.equal(account().activeChannels, 1);
  assert.equal(account().lockedStroops, 500_000n);
  assert.deepEqual(seller.model.prompts, landed ? ["first", "next"] : ["next"]);
  const after = quote("last");
  assert.equal(after.unconfirmed, false);
  assert.equal(after.lockedStroops, 500_000n);
  assert.equal(after.approval.maxAdditionalLockStroops, 0n);
  await assert.rejects(buy("next", pending.approval), { code: "price_changed" });
});

test("a follow-up larger than a missing reserve must wait for the original channel", async () => {
  const { net, seller, buy, account, records, quote } = await fixture(undefined, 100_000);
  net.trouble = call => call.endsWith("/infer") ? "offline" : undefined;
  await assert.rejects(buy("first"));
  net.trouble = () => undefined;
  const opening = records()[0]!.channelIdHex;
  const next = quote("next");
  assert.equal(next.approval.channelId, opening);
  assert.ok(next.approval.maxAdditionalLockStroops > 500_000n);
  await assert.rejects(buy("next"), { code: "reserve_unconfirmed" });
  assert.equal(seller.requests.length, 0);
  assert.equal(records().length, 1);
  assert.equal(quote("next").approval.channelId, opening);
  assert.equal(account().lockedStroops, 0n);
});

test("an expired unconfirmed opening cannot silently create a second reserve", async () => {
  const { net, seller, buy, account, records, lock } = await fixture();
  net.trouble = call => call.endsWith("/infer") ? "offline" : undefined;
  await assert.rejects(buy("first"));
  net.trouble = () => undefined;
  net.ledger.sequence = records()[0]!.deadlineLedger + 1;
  await assert.rejects(buy("next"), { code: "price_changed" });
  assert.equal(seller.requests.length, 0);
  assert.equal(lock(), null);
  assert.equal(account().lockedStroops, 0n);
});
