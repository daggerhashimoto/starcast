/** Testnet-domain, in-memory incident drills. This file has no remote endpoints or account secrets. */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Ed25519Signer, InMemoryLedger, computeChannelId, createWireDomain, signReserveAuth, signSpendingAuth,
} from "../packages/starcast-protocol/dist/index.js";
import { LifecycleIndex, PointsStore } from "../packages/starcast-points/dist/index.js";
import { readiness } from "./release.mjs";

const source = new URL("../", import.meta.url);
const { target } = readiness(source.pathname);
const domain = createWireDomain(target.networkPassphrase, target.channelsContract);
const accounts = () => Array.from({ length: 4 }, () => Ed25519Signer.random());

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), "starcast-rehearsal-"));
  t.after(() => rmSync(path, { force: true, recursive: true }));
  return path;
}

function opening(owner, buyer, seller, reserveNonce = 0n) {
  const salt = randomBytes(16);
  return signReserveAuth(owner, domain, {
    channelIdHex: computeChannelId(owner.publicKeyHex, seller.stellarAddress, salt),
    channelSaltHex: salt.toString("hex"), seller: seller.stellarAddress, buyer: buyer.stellarAddress,
    sessionTtlLedgers: 500, reserveNonce, maxAmountStroops: 400_000n, deadlineLedger: 1_010,
  });
}

function voucher(buyer, channelIdHex, seq, amount) {
  return signSpendingAuth(buyer, domain, {
    channelIdHex, seq, cumulativeAmountStroops: amount, usageHashHex: randomBytes(32).toString("hex"),
    receiptHashHex: randomBytes(32).toString("hex"),
  });
}

test("lost seller, wallet rotation, frozen module and RPC outage preserve existing rights and final withdrawal", async (t) => {
  const [buyer, rotated, active, lost] = accounts();
  const ledger = new InMemoryLedger({ domain });
  const account = buyer.stellarAddress;
  const balance = () => ledger.getBuyer(account);
  ledger.deposit(account, buyer.publicKeyHex, 1_000_000n);
  const one = opening(buyer, buyer, active);
  const two = opening(buyer, buyer, lost);
  ledger.openChannel(active.stellarAddress, one);
  ledger.openChannel(lost.stellarAddress, two);
  assert.equal(balance().availableStroops, 200_000n);
  assert.equal(balance().activeChannels, 2);
  const owed = voucher(buyer, one.channelIdHex, 2n, 20_000n);
  const abandoned = voucher(buyer, two.channelIdHex, 1n, 1_000n);

  ledger.rotateSigningKey(account, rotated.publicKeyHex);
  assert.throws(() => ledger.openChannel(active.stellarAddress, opening(buyer, buyer, active)));
  ledger.moduleFrozen = true;
  const next = opening(rotated, buyer, active, balance().reserveNonceFloor);
  assert.throws(() => ledger.openChannel(active.stellarAddress, next), { code: "module_frozen" });
  ledger.revokeModuleApproval(account);
  ledger.withdraw(account, 200_000n);
  assert.equal(balance().availableStroops, 0n);

  // The read service is unavailable, including after it restarts. Neither failure submits a payment.
  const offline = async () => { throw new Error("synthetic RPC outage"); };
  const options = {
    directory: directory(t), networkPassphrase: target.networkPassphrase, contracts: [
      { contract: target.channelsContract, kind: "channels" },
    ], providers: [{ scan: offline, inspect: offline }],
  };
  const before = new LifecycleIndex(options);
  await before.sync();
  assert.equal(before.status().sources[0].stale, true);
  before.close();
  const restarted = new LifecycleIndex({ ...options, requireState: true });
  await restarted.sync();
  assert.ok(restarted.status().sources[0].alerts.includes("ledger_lag"));
  assert.equal(restarted.status().sources[0].history_complete, false);
  assert.equal(restarted.channel(target.chain, target.channelsContract, one.channelIdHex), null);
  restarted.close();
  assert.equal(balance().activeChannels, 2);

  // Once direct state is readable, reconcile it. The original key still covers its own existing channel.
  assert.equal(ledger.getChannel(one.channelIdHex).buyerPkHex, buyer.publicKeyHex);
  ledger.requestClose(account, two.channelIdHex);
  ledger.closeChannel(active.stellarAddress, owed);
  assert.equal(ledger.getChannel(one.channelIdHex).highestSeq, 2n);
  assert.equal(ledger.getChannel(two.channelIdHex).status, "close_requested");
  assert.equal(balance().activeChannels, 1);
  assert.equal(balance().availableStroops, 380_000n);
  ledger.sequence += 179;
  assert.throws(() => ledger.finalizeTimeoutClose(two.channelIdHex));
  ledger.sequence++;
  ledger.finalizeTimeoutClose(two.channelIdHex);
  assert.throws(() => ledger.closeChannel(lost.stellarAddress, abandoned));
  assert.equal(balance().activeChannels, 0);
  assert.equal(balance().availableStroops, 780_000n);
  const finalWithdrawal = balance().availableStroops;
  ledger.withdraw(account, finalWithdrawal);
  assert.equal(balance().availableStroops, 0n);
  assert.equal(200_000n + finalWithdrawal + ledger.payouts.get(active.stellarAddress) + ledger.treasury, 1_000_000n);
  assert.equal(ledger.payouts.get(lost.stellarAddress), 0n);
});

test("when settlement wins the same-ledger race against a refund, it pays only the final cumulative voucher", () => {
  const [buyer, seller] = accounts();
  const ledger = new InMemoryLedger({ domain });
  ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, 500_000n);
  const reserve = opening(buyer, buyer, seller);
  const id = reserve.channelIdHex;
  ledger.openChannel(seller.stellarAddress, reserve);
  ledger.requestClose(buyer.stellarAddress, id);
  const previous = voucher(buyer, id, 1n, 6_000n);
  const latest = voucher(buyer, id, 2n, 10_000n);
  ledger.sequence += 180;
  ledger.closeChannel(seller.stellarAddress, latest);
  assert.throws(() => ledger.finalizeTimeoutClose(id));
  assert.throws(() => ledger.closeChannel(seller.stellarAddress, latest));
  assert.throws(() => ledger.closeChannel(seller.stellarAddress, previous));
  assert.equal(ledger.getBuyer(buyer.stellarAddress).availableStroops, 490_000n);
  assert.equal(ledger.payouts.get(seller.stellarAddress) + ledger.treasury, 10_000n);
});

test("first-install commands create no HTTP listener and strict supervised restarts refuse missing state", (t) => {
  function run(service, args, expected = 0) {
    const binary = new URL("packages/starcast-" + service + "/dist/cli.js", source);
    const answer = spawnSync(process.execPath, [binary.pathname, ...args], {
      cwd: source, env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 10_000,
    });
    assert.equal(answer.status, expected, answer.stderr);
    assert.doesNotMatch(answer.stdout, /Listening/);
    return answer;
  }
  const root = directory(t);
  const path = join(root, "state.json");
  const args = ["--state-file", path, "--history-file", join(root, "history.json")];
  assert.match(run("directory", [...args, "--require-state"], 1).stderr, /Missing directory state/);
  run("directory", [...args, "--initialize-state"]);
  assert.equal(JSON.parse(readFileSync(path, "utf8")).network, "stellar-testnet");
  assert.equal(existsSync(path + ".writer"), false);
  const data = directory(t);
  const pins = [
    "--data-dir", data, "--channels-contract", target.channelsContract, "--deposits-contract", target.depositsContract,
  ];
  assert.match(run("points", [...pins, "--require-state"], 1).stderr, /Missing points checkpoint/);
  run("points", [...pins, "--initialize-state"]);
  assert.equal(existsSync(join(data, "lifecycle")), false);
  run("points", [...pins, "--lifecycle", "--require-state", "--initialize-state"]);
  const store = PointsStore.openWriter(data, target.networkPassphrase, true);
  assert.equal(store.cursor.cursor, null);
  assert.equal(store.eventCount, 0);
  store.close();
  rmSync(join(data, "lifecycle", target.channelsContract, "checkpoint.json"));
  assert.match(run("points", [...pins, "--lifecycle", "--require-state"], 1).stderr, /checkpoint/);
  rmSync(join(data, "cursor.json"));
  assert.match(run("points", [...pins, "--initialize-state"], 1).stderr, /Missing points cursor/);
});
