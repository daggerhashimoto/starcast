import assert from "node:assert/strict";
import { test } from "node:test";
import { KeptMoney, nextMove } from "../src/desktop/money.js";
import { MemoryStorage } from "./support.js";

test("desktop wallet recovery reads original balances, upgrades on write and preserves a newer app's decisions", () => {
  const storage = new MemoryStorage();
  const key = "starcast.desktop.kept.A";
  const original = JSON.stringify({ stroops: "100000", atMs: 1 });
  storage.setItem(key, original);
  const kept = new KeptMoney(storage);
  assert.equal(kept.read("A"), 100_000n);
  assert.equal(kept.needsWithdrawalReview("A"), false);
  assert.equal(storage.getItem(key), original);
  kept.pauseDeposits("A", true);
  assert.equal(JSON.parse(storage.getItem(key)!).version, 2);
  assert.equal(new KeptMoney(storage).depositsPaused("A"), true);

  const newer = JSON.stringify({ version: 3, stroops: "200000", atMs: 2 });
  storage.setItem(key, newer);
  const previous = new KeptMoney(storage);
  assert.equal(previous.needsWithdrawalReview("A"), true);
  previous.finishWithdrawalReview("A", 0n);
  assert.equal(previous.temporary("A"), true);
  assert.equal(storage.getItem(key), newer);
  previous.beginWithdrawal("A", 300_000n);
  assert.equal(previous.read("A"), 300_000n);
  assert.equal(storage.getItem(key), newer);
  assert.equal(new KeptMoney(storage).needsWithdrawalReview("A"), true);
});

test("a delayed withdrawal survives stale balances and relaunch until the ledger shows or rejects it", () => {
  let now = 100;
  const storage = new MemoryStorage();
  const open = () => new KeptMoney(storage, () => now);
  const first = open();
  first.set("A", 300_000n);
  first.beginWithdrawal("A", 700_000n);

  now += 2 * 24 * 60 * 60 * 1_000;
  const next = open();
  next.recoverWithdrawal("A");
  assert.equal(next.needsWithdrawalReview("A"), false);
  next.lowerTo("A", 300_000n);
  assert.equal(next.read("A"), 1_000_000n, "a late balance cannot undo the user's withdrawal");
  assert.equal(next.read("B"), 0n);
  next.failedWithdrawal("A");
  assert.equal(open().read("A"), 300_000n, "failure restores only what was kept before");

  next.beginWithdrawal("A", 700_000n);
  next.lowerTo("A", 1_200_000n);
  next.failedWithdrawal("A");
  assert.equal(open().read("A"), 1_000_000n, "a credit already observed is no longer provisional");
  now += 121_000;
  next.lowerTo("A", 150_000n);
  assert.equal(open().read("A"), 150_000n, "the wallet can still spend the withdrawn amount elsewhere");
});

test("a recovered hash without its amount stays paused until the wallet balance is explicitly reviewed", () => {
  const storage = new MemoryStorage();
  const open = () => new KeptMoney(storage);
  open().recoverWithdrawal("A");
  const next = open();
  assert.equal(next.needsWithdrawalReview("A"), true);
  next.pauseDeposits("A", false);
  assert.equal(next.needsWithdrawalReview("A"), true, "a deposit retry cannot clear a withdrawal decision");
  next.finishWithdrawalReview("A", 400_000n);
  assert.equal(open().needsWithdrawalReview("A"), false);
  assert.equal(open().read("A"), 400_000n);
});

test("reviewing a deposit pauses automatic retry across relaunch and other wallet transfers", () => {
  const storage = new MemoryStorage();
  const open = () => new KeptMoney(storage);
  open().pauseDeposits("A", true);
  const next = open();
  assert.equal(next.depositsPaused("A"), true);
  assert.equal(next.depositsPaused("B"), false);
  for (const step of ["idle", "needs_manual_faucet", "ready"] as const) {
    assert.equal(nextMove({
      status: { exists: true, xlmStroops: 1n, usdcStroops: 2_500_000n, account: null, moduleApproved: false, moduleFrozen: false },
      step, depositsPaused: next.depositsPaused("A"), isConnecting: false, isPending: false, isSettling: false,
      keptStroops: 0n, triedAtStroops: null,
    }), null, "a restart cannot trigger setup or repeat a deposit while paused");
  }
  next.beginWithdrawal("A", 1_000_000n);
  next.failedWithdrawal("A");
  assert.equal(open().depositsPaused("A"), true);
  next.pauseDeposits("A", false);
  assert.equal(open().depositsPaused("A"), false);
  assert.equal(storage.items.size, 0);
});

test("a missing record is normal, but an unreadable one needs review before automatic deposits", () => {
  const storage = new MemoryStorage();
  assert.equal(new KeptMoney(storage).needsWithdrawalReview("A"), false);
  for (const raw of ["{", "null", '{"stroops":"300","atMs":1,"before":"400"}', '{"stroops":"300","atMs":1,"pauseDeposit":1}']) {
    storage.setItem("starcast.desktop.kept.A", raw);
    assert.equal(new KeptMoney(storage).needsWithdrawalReview("A"), true);
  }
  storage.removeItem("starcast.desktop.kept.A");
  const kept = new KeptMoney(storage);
  kept.set("A", 400_000n);
  storage.getItem = () => { throw new Error("unavailable"); };
  assert.equal(kept.needsWithdrawalReview("A"), true);
  assert.equal(kept.read("A"), 400_000n, "a failed read preserves the last known amount");
  kept.finishWithdrawalReview("A", 500_000n);
  assert.equal(kept.needsWithdrawalReview("A"), false);
  assert.equal(kept.read("A"), 500_000n, "an explicit decision still works in this window");
  assert.equal(kept.temporary("A"), true);
});

test("a failed or silently ignored write keeps the withdrawal in memory until storage recovers", () => {
  const storage = new MemoryStorage();
  const kept = new KeptMoney(storage);
  kept.set("A", 100_000n);
  const write = storage.setItem;
  storage.setItem = () => {};
  kept.beginWithdrawal("A", 200_000n);
  assert.equal(kept.temporary("A"), true);
  assert.equal(kept.read("A"), 300_000n);
  storage.setItem = () => { throw new Error("full"); };
  kept.lowerTo("A", 300_000n);
  assert.equal(kept.read("A"), 300_000n);
  assert.equal(kept.temporary("A"), true);
  storage.setItem = write;
  kept.lowerTo("A", 300_000n);
  assert.equal(kept.temporary("A"), false);
  assert.equal(new KeptMoney(storage).read("A"), 300_000n);

  storage.removeItem = () => { throw new Error("unavailable"); };
  kept.set("A", 0n);
  assert.equal(kept.read("A"), 0n, "a stale stored amount cannot override a newer decision in this window");
});
