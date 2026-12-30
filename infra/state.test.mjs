/** Isolated files, generated identities, and an in-memory ledger. No network or funded accounts. */

import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  Ed25519Signer, InMemoryLedger, canonicalHashHex, computeChannelId, createWireDomain, signReceipt, signReserveAuth, signSpendingAuth,
  ZERO_USAGE,
} from "../packages/starcast-protocol/dist/index.js";
import { ProbeFunds } from "../packages/starcast-directory/dist/index.js";
import { LifecycleIndex, PointsStore } from "../packages/starcast-points/dist/index.js";
import { FileChannelStore } from "../packages/starcast-node/dist/store.js";
import { acquireWriter } from "../packages/starcast-node/dist/local_state.js";
import { rememberDirectoryIssue, sellerState } from "../packages/starcast-node/dist/operator.js";
import { ProviderBudget } from "../packages/starcast-node/dist/plugins/provider_budget.js";
import { PhalaBudget } from "./shims/phala-shim.mjs";
import { stateCopy } from "./state.mjs";

const network = "stellar-testnet";
const networkPassphrase = "Test SDF Network ; September 2015";
const contract = "CDYN742LIOAUQW7VYQTE7SJS5EWTAW7GUJMT2MPUCI7VW5Y5VNQF5WDA";
const domain = createWireDomain(networkPassphrase, contract);
const hex = () => randomBytes(32).toString("hex");
const write = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });

function sellerVolume(root, signer, routes) {
  return {
    signer, settlement: { chain: network, domain }, store: new FileChannelStore(root),
    plugins: routes.map((route) => ({ budget: new ProviderBudget(join(root, route), 10_000n) })),
  };
}

async function initializeSeller(options, mode = "initialize", issue) {
  const { store } = options;
  store.owner = await acquireWriter(store.directory, "seller");
  try {
    await sellerState(options, mode);
    if (issue !== undefined) await rememberDirectoryIssue(options, issue);
  } finally {
    await store.owner.release();
    store.owner = undefined;
  }
}

function fixture(t, kind, seller) {
  const root = mkdtempSync(join(tmpdir(), "starcast-state-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const source = join(root, "state");
  mkdirSync(source, { mode: 0o700 });
  const archive = join(root, "private");
  const restored = join(root, "restored");
  const backup = { command: "backup", source, destination: archive, kind, seller, network, contract };
  const restore = { ...backup, command: "restore", source: archive, destination: restored };
  return { source, archive, restored, backup, restore };
}

test("a dead directory owner is fenced, and outstanding holds plus daily charges survive restoration", async (t) => {
  const { source, archive, restored, backup, restore } = fixture(t, "directory");
  const sellerId = hex();
  const buyer = Ed25519Signer.random().stellarAddress;
  const funds = new ProbeFunds({ perSeller: 500n, total: 1000n }, Date.now);
  const channel = { channelIdHex: hex(), sellerId, buyer, reserveStroops: 320n, owedStroops: 40n, deadlineLedger: 100 };
  funds.lock(channel);
  const paid = { ...channel, channelIdHex: hex() };
  funds.lock(paid);
  funds.release(paid, 20n);
  write(join(source, "state.json"), { version: 1, network, quality: [], shopper: { ...funds.state(), probes: [], domain } });
  const ownerModule = new URL("../packages/starcast-directory/dist/state_owner.js", import.meta.url).href;
  const lock = join(source, "state.json.writer");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e",
    'const {StateOwner} = await import(process.argv[1]); new StateOwner(process.argv[2]); process.exit(17)', ownerModule, lock]);
  assert.equal(child.status, 17);
  assert.equal(existsSync(lock), true);
  writeFileSync(join(source, "state.json.crash.tmp"), "not committed");
  const snapshot = await stateCopy(backup);
  assert.equal(snapshot.report.open_probes, 1);
  assert.equal(snapshot.report.reserved_stroops, "320");
  assert.equal(snapshot.report.maximum_owed_stroops, "40");
  assert.equal(snapshot.report.daily_spent_stroops, "20");
  assert.equal(statSync(archive).mode & 0o777, 0o700);
  const options = { ...restore, digest: snapshot.digest };
  await assert.rejects(stateCopy({ ...options, digest: hex() }), /fingerprint/);
  await assert.rejects(stateCopy({ ...options, network: "stellar-mainnet" }), /identity/);
  assert.deepEqual(await stateCopy(options), snapshot);
  assert.equal(existsSync(join(restored, "state.json.writer")), false);
  assert.equal(existsSync(join(restored, "state.json.crash.tmp")), false);
  assert.equal(statSync(join(restored, "state.json")).mode & 0o777, 0o600);
  const next = new ProbeFunds({ perSeller: 500n, total: 1000n }, Date.now);
  next.restore(JSON.parse(readFileSync(join(restored, "state.json"), "utf8")).shopper);
  assert.equal(next.exhausted(sellerId, 161n), "seller");
  await assert.rejects(stateCopy(options), /isolated/);
  appendFileSync(join(archive, "data/state.json"), " ");
  await assert.rejects(stateCopy({ ...options, destination: join(archive, "../rejected") }), /Damaged/);
  assert.equal(existsSync(join(archive, "../rejected")), false);
});

test("missing files, credential files and symlinks cannot be copied into fresh service state", async (t) => {
  const { source, archive, backup } = fixture(t, "directory");
  await assert.rejects(stateCopy(backup));
  write(join(source, "state.json"), { version: 1, network, quality: [], shopper: null });
  symlinkSync("state.json", join(source, "probes.json"));
  await assert.rejects(stateCopy(backup), /link/);
  rmSync(join(source, "probes.json"));
  writeFileSync(join(source, "unexpected.secret"), "synthetic");
  await assert.rejects(stateCopy(backup), /credentials/);
  assert.equal(existsSync(archive), false);
});

test("points backup refuses concurrent writers and reports the original coverage gap after restore", async (t) => {
  const { source, restored, backup, restore } = fixture(t, "points");
  const store = PointsStore.openWriter(source, networkPassphrase);
  store.commitPage(contract, { events: [], indexedThroughUnix: 1800000000, historyStartUnix: 0, cursor: "11", caughtUp: true });
  const contracts = [{ kind: "channels", contract, startLedger: 1 }];
  const index = new LifecycleIndex({ directory: join(source, "lifecycle"), networkPassphrase, contracts });
  index.archive(contract).accept({
    from: { startLedger: 7 }, cursor: String(11n << 32n) + "-4294967295", oldest: 7, latest: 11,
    latestClosedAtUnix: 1800000000, limit: 10, events: [],
  });
  await assert.rejects(stateCopy(backup), /writer/);
  store.close();
  await assert.rejects(stateCopy(backup), /writer/);
  index.close();
  const copy = await stateCopy(backup);
  assert.deepEqual(copy.report.contracts[0].gaps, [{ from: 1, through: 6 }]);
  assert.equal(copy.report.contracts[0].history_complete, false);
  assert.deepEqual(await stateCopy({ ...restore, digest: copy.digest }), copy);
  const resumed = new LifecycleIndex({ directory: join(restored, "lifecycle"), networkPassphrase, contracts, requireState: true });
  assert.ok(resumed.status().sources[0].alerts.includes("history_gap"));
  resumed.close();
  rmSync(join(source, "lifecycle", contract, "checkpoint.json"));
  await assert.rejects(stateCopy({ ...backup, destination: join(source, "../missing-ledger") }), /checkpoint/);
});

test("the offline CLI replays missing XDR into a restored lifecycle archive without changing the live or points cursor", async (t) => {
  const { source, restored, backup, restore } = fixture(t, "points");
  const { Address, ScInt, xdr } = createRequire(new URL("../packages/starcast-points/package.json", import.meta.url))("@stellar/stellar-sdk");
  const deposits = "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO";
  const contracts = [{ kind: "channels", contract }, { kind: "deposits", contract: deposits }];
  const historical = join(source, "../historical");
  const channel = hex();
  const identity = {
    channel_id: xdr.ScVal.scvBytes(Buffer.from(channel, "hex")),
    buyer: Address.fromString(Ed25519Signer.random().stellarAddress).toScVal(),
    seller: Address.fromString(Ed25519Signer.random().stellarAddress).toScVal(),
  };
  const reserved = new ScInt(500_000n).toI128();
  const stamp = 1_800_000_000;
  const id = (ledger, index) => String(BigInt(ledger) << 32n) + "-" + index;
  function event(ledger, type, fields) {
    const data = { ...identity, ...fields };
    return {
      type: "contract", contractId: contract, ledger, txHash: hex(), id: id(ledger, 1),
      ledgerClosedAt: new Date((stamp + ledger) * 1000).toISOString(), transactionIndex: 1, operationIndex: 1,
      topic: [xdr.ScVal.scvSymbol(type).toXDR("base64")],
      value: xdr.ScVal.scvMap(Object.keys(data).sort().map((key) =>
        new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val: data[key] }))).toXDR("base64"),
    };
  }
  function storeWindow(directory, oldest, latest, row) {
    const index = new LifecycleIndex({ directory, networkPassphrase, contracts });
    const page = {
      from: { startLedger: oldest }, cursor: id(latest, 0xffff_ffff), oldest, latest,
      latestClosedAtUnix: stamp + latest, limit: 100,
    };
    index.archive(contract).accept({ ...page, events: [row] });
    index.archive(deposits).accept({ ...page, events: [] });
    index.close();
  }
  storeWindow(historical, 1, 6, event(3, "channel_opened", {
    reserved_stroops: reserved, expiry_ledger: xdr.ScVal.scvU32(100),
  }));
  storeWindow(join(source, "lifecycle"), 7, 11, event(8, "channel_cancelled", { refunded_stroops: reserved }));
  const points = PointsStore.openWriter(source, networkPassphrase);
  points.commitPage(contract, { events: [], indexedThroughUnix: stamp, historyStartUnix: 0, cursor: "11", caughtUp: true });
  points.close();
  const snapshot = await stateCopy(backup);
  assert.equal(snapshot.report.contracts[0].history_complete, false);
  await stateCopy({ ...restore, digest: snapshot.digest });
  const cli = new URL("../packages/starcast-points/dist/cli.js", import.meta.url);
  const cursor = readFileSync(join(restored, "cursor.json"));
  for (const count of [1, 0]) {
    const result = spawnSync(process.execPath, [
      cli.pathname, "--data-dir", restored, "--channels-contract", contract, "--deposits-contract", deposits,
      "--lifecycle-replay", historical, "--rpc-url", "http://127.0.0.1:1", "--horizon-url", "http://127.0.0.1:1",
    ], { env: { PATH: process.env.PATH }, timeout: 10_000, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout + result.stderr, new RegExp("Replayed " + count + " new lifecycle events"));
    assert.doesNotMatch(result.stdout + result.stderr, /Listening/);
    assert.deepEqual(readFileSync(join(restored, "cursor.json")), cursor);
  }
  const index = new LifecycleIndex({ directory: join(restored, "lifecycle"), networkPassphrase, contracts, requireState: true });
  t.after(() => index.close());
  assert.ok(index.status().sources.every((s) => s.history_complete && !s.gaps.length && s.cursor === id(11, 0xffff_ffff)));
  const record = index.channel(network, contract, channel);
  assert.equal(record.history_complete, true);
  assert.equal(record.status, "cancelled");
  assert.equal(record.released_stroops, "500000");
  assert.deepEqual(record.events.map((e) => e.type), ["channel_opened", "channel_cancelled"]);
});

test("a restored voucher settles once and a separate timed-out lock remains withdrawable offline", async (t) => {
  const seller = Ed25519Signer.random();
  const buyer = Ed25519Signer.random();
  const { source, restored, backup, restore } = fixture(t, "seller", seller.stellarAddress);
  const ledger = new InMemoryLedger({ domain });
  ledger.deposit(buyer.stellarAddress, buyer.publicKeyHex, 1_000_000n);
  const db = new FileChannelStore(source);
  await initializeSeller(sellerVolume(source, seller, ["providers/openai/gpt-6.2-sol"]));
  function reserve() {
    const salt = randomBytes(16);
    const channelIdHex = computeChannelId(buyer.publicKeyHex, seller.stellarAddress, salt);
    return signReserveAuth(buyer, domain, {
      channelIdHex, seller: seller.stellarAddress, buyer: buyer.stellarAddress,
      channelSaltHex: salt.toString("hex"), maxAmountStroops: 200_000n, deadlineLedger: 1050, sessionTtlLedgers: 500, reserveNonce: 1n,
    });
  }
  const first = reserve();
  const second = reserve();
  ledger.openChannel(seller.stellarAddress, first);
  ledger.openChannel(seller.stellarAddress, second);
  const channelIdHex = first.channelIdHex;
  const voucher = signSpendingAuth(buyer, domain, {
    channelIdHex, seq: 3n, cumulativeAmountStroops: 10_000n, usageHashHex: hex(), receiptHashHex: hex(),
  });
  const receipt = signReceipt(seller, {
    receipt_version: 1, request_id: "offline-drill", channel_id: channelIdHex, seller_ed25519_pk: seller.publicKeyHex,
    service_id: "offline", seq: "4", usage: { ...ZERO_USAGE, output_tokens: 1 },
    pricing_nusd: { input: 10, output: 100, cache_read: 0, cache_write: 0, long_context_threshold: 0 },
    turn_nusd: "100", cumulative_nusd: "1000100", cumulative_amount_stroops: "10001",
    request_hash: hex(), response_hash: hex(), finish_reason: "stop", issued_at_unix: 1800000000,
  });
  const row = {
    channelIdHex, buyer: buyer.stellarAddress, buyerPkHex: buyer.publicKeyHex, reservedStroops: 200_000n,
    expiryLedger: 1500, lastSeq: 4n, cumulativeNusd: 1_000_100n, voucher, unpaid: [{ receipt, encrypted: true }],
    lastUsedAt: 1800000000, recentRequests: [], closing: true,
  };
  // Simulate a crash after the first channel write, before removing its opening record.
  await db.saveOpening(first);
  await db.save(row);
  await db.saveOpening(second);
  // The configured private seller puts its expense ledgers underneath this same state root.
  const expensePath = join(source, "providers", "openai", "gpt-6.2-sol");
  const day = "2026-09-01";
  const budget = new ProviderBudget(expensePath, 10_000n, 0n, () => Date.parse(day));
  const attempt = await budget.hold(8_000n, { source: "private_trial", channelId: channelIdHex });
  await attempt.finish(null, "late_error");
  const digest = createHash("sha256").update(readFileSync(join(expensePath, "attempts.json"))).digest("hex");
  write(join(expensePath, "pending.json"), { version: 1, day, digest });
  writeFileSync(join(expensePath, day + ".micro"), "0");
  const owner = await acquireWriter(source, "seller");
  await assert.rejects(stateCopy(backup), /writer/);
  await owner.release();
  const journalOwner = await acquireWriter(expensePath, "budget");
  await assert.rejects(stateCopy(backup), /writer/);
  await journalOwner.release();
  const snapshot = await stateCopy(backup);
  assert.equal(snapshot.report.pending_openings, 1);
  assert.equal(snapshot.report.recovery_overlaps, 1);
  assert.equal(snapshot.report.unpaid_receipts, 1);
  assert.equal(snapshot.report.highest_vouchers, 1);
  assert.equal(snapshot.report.voucher_stroops, "10000");
  assert.equal(snapshot.report.provider_journals.length, 1);
  assert.equal(snapshot.report.provider_journals[0].held_micro, "8000");
  assert.equal(snapshot.report.provider_journals[0].pending_transition, true);
  assert.ok(!JSON.stringify(snapshot).includes(voucher.signatureHex));
  assert.ok(!JSON.stringify(snapshot).includes(channelIdHex));
  await stateCopy({ ...restore, digest: snapshot.digest });
  const restoredBudget = join(restored, "providers", "openai", "gpt-6.2-sol");
  assert.equal(readFileSync(join(restoredBudget, day + ".micro"), "utf8"), "0");
  const expenses = new ProviderBudget(restoredBudget, 10_000n);
  await expenses.requireState();
  assert.equal(await expenses.canHold(1n), false);
  assert.equal(readFileSync(join(restoredBudget, day + ".micro"), "utf8"), "8000");
  assert.equal(readFileSync(join(expensePath, day + ".micro"), "utf8"), "0");
  const [restoredRow] = await new FileChannelStore(restored).load();
  assert.deepEqual(restoredRow, row);
  const available = () => ledger.getBuyer(buyer.stellarAddress).availableStroops;
  assert.equal(available(), 600_000n);
  ledger.closeChannel(seller.stellarAddress, restoredRow.voucher);
  assert.throws(() => ledger.closeChannel(seller.stellarAddress, restoredRow.voucher));
  assert.equal(ledger.payouts.get(seller.stellarAddress) + ledger.treasury, 10_000n);
  ledger.requestClose(buyer.stellarAddress, second.channelIdHex);
  assert.throws(() => ledger.finalizeTimeoutClose(second.channelIdHex));
  ledger.sequence += 180;
  ledger.finalizeTimeoutClose(second.channelIdHex);
  assert.equal(available(), 990_000n);
  ledger.withdraw(buyer.stellarAddress, available());
  assert.equal(available(), 0n);
  await db.save({ ...row, voucher: { ...voucher, seq: 2n } });
  await assert.rejects(stateCopy({ ...backup, destination: join(source, "../damaged") }), /voucher/);
});

test("seller backup verifies the complete route inventory and publication timestamp used on restart", async (t) => {
  const signer = Ed25519Signer.random();
  const { source, backup, restore, restored, archive } = fixture(t, "seller", signer.stellarAddress);
  const routes = ["providers/openai/gpt-6.2-sol", "providers/anthropic/claude-opus-5.5"];
  const seller = sellerVolume(source, signer, routes);
  await initializeSeller(seller, "initialize", 42);
  const marker = join(source, "seller-state.json");
  const saved = JSON.parse(readFileSync(marker));
  assert.equal(saved.version, JSON.parse(readFileSync(new URL("./release-formats.json", import.meta.url))).seller);
  assert.deepEqual(saved.provider_journals, [...routes].sort());
  assert.equal(saved.last_directory_issue, 42);
  for (const changes of [{ last_directory_issue: -1 }, { last_directory_issue: "42" }, { last_directory_issue: undefined },
    { provider_journals: undefined }, { provider_journals: [routes[0], routes[0]] }, { version: 1 }]) {
    write(marker, { ...saved, ...changes });
    await assert.rejects(sellerState(seller, "require"));
    await assert.rejects(stateCopy(backup), /timestamp or provider journals/);
    assert.equal(existsSync(archive), false);
  }
  write(marker, saved);
  await assert.rejects(sellerState(sellerVolume(source, signer, routes.slice(1)), "require"), /provider journals/);
  const copy = await stateCopy(backup);
  assert.equal(copy.report.provider_journals.length, 2);
  await stateCopy({ ...restore, digest: copy.digest });
  assert.equal((await sellerState(sellerVolume(restored, signer, [...routes].reverse()), "require")).lastIssue, 42);
  const destination = join(source, "../incomplete");
  for (const folder of ["providers/openai", "providers"]) {
    rmSync(join(source, folder), { recursive: true });
    await assert.rejects(sellerState(seller, "require"), /Missing provider journal/);
    await assert.rejects(stateCopy({ ...backup, destination }), /provider journals/);
    assert.equal(existsSync(destination), false);
  }
});

test("a trusted legacy seller restores unchanged and upgrades only after checking the original journals", async (t) => {
  const signer = Ed25519Signer.random();
  const { source, backup, archive, restore, restored } = fixture(t, "seller", signer.stellarAddress);
  const routes = ["providers/openai/gpt-6.2-sol"];
  await initializeSeller(sellerVolume(source, signer, routes));
  await stateCopy(backup);
  // Reconstruct an archive written before the seller marker included its route list.
  const legacy = { version: 1, network, contract, seller: signer.stellarAddress, last_directory_issue: 37 };
  const marker = join(archive, "data", "seller-state.json");
  write(marker, legacy);
  const path = join(archive, "manifest.json");
  const manifest = JSON.parse(readFileSync(path));
  manifest.files["seller-state.json"] = createHash("sha256").update(readFileSync(marker)).digest("hex");
  write(path, manifest);
  await stateCopy({ ...restore, digest: canonicalHashHex(manifest) });
  const seller = sellerVolume(restored, signer, routes);
  const upgraded = { ...backup, source: restored, destination: join(restored, "../upgraded") };
  assert.equal((await sellerState(seller, "inspect")).version, 1);
  await assert.rejects(sellerState(seller, "require"), /manage initialize/);
  await assert.rejects(stateCopy(upgraded), /manage initialize/);
  await assert.rejects(initializeSeller(seller), /manage initialize/);
  await assert.rejects(initializeSeller(sellerVolume(restored, signer, []), "upgrade"), /provider journal/);
  const missing = "providers/anthropic/claude-opus-5.5";
  await assert.rejects(initializeSeller(sellerVolume(restored, signer, [...routes, missing]), "upgrade"), /Missing provider journal/);
  assert.equal(existsSync(join(restored, missing)), false);
  assert.deepEqual(JSON.parse(readFileSync(join(restored, "seller-state.json"))), legacy);
  const empty = fixture(t, "seller", signer.stellarAddress).source;
  await assert.rejects(initializeSeller(sellerVolume(empty, signer, routes), "upgrade"), /Missing seller-state/);
  assert.equal(existsSync(join(empty, "providers")), false);
  await initializeSeller(seller, "upgrade");
  await assert.rejects(initializeSeller(seller, "upgrade"), /version 1/);
  const current = await sellerState(seller, "require");
  assert.equal(current.version, 2);
  assert.equal(current.lastIssue, 37);
  assert.deepEqual(current.provider_journals, routes);
  assert.equal((await stateCopy(upgraded)).report.provider_journals.length, 1);
});

test("a missing or linked nested provider journal cannot yield a partial seller backup", async (t) => {
  const seller = Ed25519Signer.random().stellarAddress;
  const { source, backup, archive } = fixture(t, "seller", seller);
  write(join(source, "seller-state.json"), { version: 2, network, contract, seller, last_directory_issue: 0,
    provider_journals: ["providers/anthropic/claude-opus-5.5"] });
  const folder = join(source, "providers", "anthropic");
  mkdirSync(folder, { recursive: true });
  await assert.rejects(stateCopy(backup), /provider folder/);
  const model = join(folder, "claude-opus-5.5");
  symlinkSync(source, model);
  await assert.rejects(stateCopy(backup), /provider folder/);
  rmSync(model);
  mkdirSync(model);
  writeFileSync(join(model, "initialized"), "1");
  await assert.rejects(stateCopy(backup), /Missing provider journal/);
  assert.equal(existsSync(archive), false);
  assert.equal(existsSync(join(source, "budget.lock")), false);
  assert.equal(existsSync(join(source, "seller.lock")), false);
});

test("an interrupted provider journal transition is replayed in isolation and preserved byte for byte", async (t) => {
  const { source, restored, backup, restore } = fixture(t, "provider");
  const day = "2026-09-01";
  const budget = new ProviderBudget(source, 10_000n, 0n, () => Date.parse(day));
  await budget.initialize();
  const hold = await budget.hold(8_000n);
  await hold.finish(1_000n);
  const digest = createHash("sha256").update(readFileSync(join(source, "attempts.json"))).digest("hex");
  write(join(source, "pending.json"), { version: 1, day, digest });
  writeFileSync(join(source, day + ".micro"), "8000");
  const copy = await stateCopy(backup);
  assert.equal(copy.report.pending_transition, true);
  assert.equal(copy.report.actual_micro, "1000");
  assert.deepEqual(await stateCopy({ ...restore, digest: copy.digest }), copy);
  for (const dir of [source, restored]) {
    assert.equal(readFileSync(join(dir, day + ".micro"), "utf8"), "8000");
    assert.ok(existsSync(join(dir, "pending.json")));
  }
  await new ProviderBudget(restored, 10_000n).status();
  assert.equal(readFileSync(join(restored, day + ".micro"), "utf8"), "1000");
  assert.equal(existsSync(join(restored, "pending.json")), false);
});

test("provider and shim holds remain reserved without a paid call", async (t) => {
  const provider = fixture(t, "provider");
  const budget = new ProviderBudget(provider.source, 10_000n);
  const hold = await budget.hold(6_000n);
  await hold.finish(null, "late_error");
  const copy = await stateCopy(provider.backup);
  assert.equal(copy.report.held_micro, "6000");
  assert.equal(copy.report.unresolved, 1);
  assert.equal(copy.report.late_errors, 1);
  await stateCopy({ ...provider.restore, digest: copy.digest });
  const restored = new ProviderBudget(provider.restored, 10_000n);
  assert.equal(await restored.canHold(6_000n), false);
  const phala = fixture(t, "phala");
  const config = { dir: phala.source, max: 50, limit: 10_000n, providerLimit: 10_000n, localLimit: 10_000n };
  const shim = new PhalaBudget(config);
  const attempt = shim.reserve(6_000n, null, true);
  shim.finish(attempt, "late_error");
  await assert.rejects(stateCopy(phala.backup), /writer/);
  shim.close();
  const snapshot = await stateCopy(phala.backup);
  assert.equal(snapshot.report.held_nusd, "6000");
  assert.equal(snapshot.report.local_tests, 1);
  assert.equal(snapshot.report.late_errors, 1);
  await stateCopy({ ...phala.restore, digest: snapshot.digest });
  const again = new PhalaBudget({ ...config, dir: phala.restored });
  assert.equal(again.reserve(6_000n, null, true), null);
  again.close();
});

test("restoring after the UTC reset preserves provider overruns until their separate review", async (t) => {
  let now = Date.parse("2026-09-01T23:59:00Z");
  const provider = fixture(t, "provider");
  writeFileSync(join(provider.source, "2026-09-01.micro"), "10", { mode: 0o600 });
  const budget = new ProviderBudget(provider.source, 10_000n, 5_000n, () => now);
  await budget.initialize();
  const hold = await budget.hold(4_000n, { source: "local_test" });
  await hold.finish(4_100n, "cancelled");
  const copy = await stateCopy(provider.backup);
  assert.equal(copy.report.unresolved, 0);
  assert.equal(copy.report.legacy_reserved_micro, "10");
  assert.equal(copy.report.unreviewed_overruns, 1);
  assert.equal(copy.report.local_tests, 1);
  assert.equal(copy.report.cancellations, 1);
  const phala = fixture(t, "phala");
  const config = { dir: phala.source, max: 50, limit: 10_000n, providerLimit: 10_000n, localLimit: 10_000n };
  const shim = new PhalaBudget(config, () => now);
  const id = shim.reserve(4_000n, null, false);
  shim.finish(id, "completed");
  shim.reconcile(id, "5", "offline-reference");
  shim.close();
  const snapshot = await stateCopy(phala.backup);
  assert.equal(snapshot.report.actual_nusd, "5000");
  assert.equal(snapshot.report.unreviewed_overruns, 1);
  now += 120_000;
  assert.deepEqual(await stateCopy({ ...provider.restore, digest: copy.digest }), copy);
  assert.deepEqual(await stateCopy({ ...phala.restore, digest: snapshot.digest }), snapshot);
  const next = new ProviderBudget(provider.restored, 10_000n, 5_000n, () => now);
  await next.requireState();
  assert.equal(await next.canHold(1n), false);
  await next.reconcile(hold.id, 4_100n, "offline-reference");
  assert.equal(await next.canHold(1n), true);
  const again = new PhalaBudget({ ...config, dir: phala.restored }, () => now);
  try {
    assert.equal(again.reserve(1n, null, false), null);
    again.review(id, "offline-review");
    assert.equal(again.totals().ok, true);
  } finally {
    again.close();
  }
});

test("a trusted version 1 backup verifies every original claim and reconstructs the new expense counts", async (t) => {
  const { source, archive, backup, restore } = fixture(t, "provider");
  const budget = new ProviderBudget(source, 10_000n);
  const hold = await budget.hold(4_000n);
  await hold.finish(null, "late_error");
  const fresh = await stateCopy(backup);
  const path = join(archive, "manifest.json");
  const manifest = JSON.parse(readFileSync(path));
  assert.equal(manifest.version, JSON.parse(readFileSync(new URL("./release-formats.json", import.meta.url))).backup);
  manifest.version = 1;
  manifest.report = { attempts: 1, unresolved: 1, held_micro: "0", actual_micro: "0", pending_transition: false };
  write(path, manifest);
  await assert.rejects(stateCopy({ ...restore, digest: canonicalHashHex(manifest) }), /claims differ/);
  manifest.report.held_micro = "4000";
  write(path, manifest);
  const recovered = await stateCopy({ ...restore, digest: canonicalHashHex(manifest) });
  assert.deepEqual(recovered.report, fresh.report);
  assert.equal(recovered.report.late_errors, 1);
});
