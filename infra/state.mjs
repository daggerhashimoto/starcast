#!/usr/bin/env node
/** Offline backup and isolated restore. All output contains counts, never signed authorizations. */

import { createHash } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { StateOwner } from "../packages/starcast-points/dist/state_owner.js";
import { LedgerArchive, PointsStore, projectChannel } from "../packages/starcast-points/dist/index.js";
import { OfferHistory, ProbeFunds, QualityTracker, Registry, readProbeAccounting } from "../packages/starcast-directory/dist/index.js";
import { instructions, providerFolders, readSellerMarker } from "../packages/starcast-node/dist/operator.js";
import {
  MAX_I128, buildReserveAuthPreimage, canonicalHashHex, createWireDomain, readAddress, readHex, readInteger,
  hasOwnChannelId, readReceipt, turnNanodollars, verifyReceipt, verifyReserveAuth, verifySpendingAuth,
} from "../packages/starcast-protocol/dist/index.js";
import { report as phalaReport } from "./shims/phala-shim.mjs";

const { StrKey } = createRequire(new URL("../packages/starcast-protocol/package.json", import.meta.url))("@stellar/stellar-sdk");

class StateError extends Error {}
const check = (ok, reason = "Invalid or incomplete service state") => { if (!ok) throw new StateError(reason); };
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const sum = (values) => values.reduce((total, value) => total + BigInt(value), 0n).toString();
const json = (root, name) => JSON.parse(readFileSync(join(root, name), "utf8"));
const networks = {
  "stellar-testnet": "Test SDF Network ; September 2015",
  "stellar-mainnet": "Public Global Stellar Network ; September 2015",
};

function identity({ kind, network, contract, seller }) {
  check(["directory", "points", "seller", "phala", "provider"].includes(kind), "Unknown service");
  if (["phala", "provider"].includes(kind)) return { kind };
  check(Object.hasOwn(networks, network), "Expected an explicit network");
  createWireDomain(networks[network], contract);
  if (kind !== "seller") return { kind, network, contract };
  readAddress(seller, "seller");
  return { kind, network, contract, seller };
}

function budgetFolders(root) {
  try {
    return providerFolders(root);
  } catch {
    throw new StateError("Missing provider folder, link or unexpected entry");
  }
}

// Match each writer's actual lock. Only the matching package may recover a confirmed local dead PID.
// Backups exclude ephemeral locks, live projections and interrupted atomic writes.
async function fenced(root, kind, work) {
  const owners = [];
  let budgets = [];
  const capture = (path) => owners.push(new StateOwner(join(root, path)));
  try {
    if (kind === "directory") {
      for (const name of ["state.json", "history.json", "probes.json"]) capture(name + ".writer");
    } else if (kind === "points") {
      capture(".writer");
      const lifecycle = join(root, "lifecycle");
      check(lstatSync(lifecycle).isDirectory(), "Missing lifecycle state");
      capture("lifecycle/.writer");
    } else {
      const { acquireWriter } = await import("../packages/starcast-node/dist/local_state.js");
      const names = kind === "seller" ? ["seller", "operator"] : [kind === "phala" ? "phala" : "budget"];
      for (const name of names) owners.push(await acquireWriter(root, name));
      if (kind === "seller") {
        budgets = budgetFolders(root);
        for (const directory of budgets) owners.push(await acquireWriter(join(root, directory), "budget"));
      }
    }
    const result = await work();
    if (kind === "seller") check(canonicalHashHex(budgets) === canonicalHashHex(budgetFolders(root)), "Provider folders changed");
    for (const owner of owners) {
      if (owner.check) await owner.check();
      else owner.assertCurrent();
    }
    return result;
  } finally {
    const released = await Promise.allSettled(owners.reverse().map(async (owner) => owner.release()));
    check(released.every((entry) => entry.status === "fulfilled"), "Lost state ownership during backup");
  }
}

const allowed = {
  directory: /^(?:state|history|probes)\.json$/,
  points: /^(?:cursor\.json|(?:events|quality|audits|epochs)\/[A-Za-z0-9_-]+\.json|lifecycle\/(?:sources\.json|C[A-Z2-7]{55}\/(?:[a-f0-9]{64}|checkpoint)\.json))$/,
  seller: /^(?:managed|(?:seller-state|status|manifest|instructions|[a-f0-9]{64}(?:\.(?:opening|refunded|closed))?)\.json)$/,
  phala: /^(?:costs\.ndjson|initialized)$/,
  provider: /^(?:(?:attempts|pending)\.json|initialized|\d{4}-\d\d-\d\d\.micro)$/,
};

function durableDir(path) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function inventory(root, kind, destination, live = false) {
  const files = {};
  const budgets = kind === "seller" ? budgetFolders(root) : [];
  const allowedFolders = new Set(budgets.flatMap((path) => [path, dirname(path), dirname(dirname(path))]));
  function visit(subdir) {
    const path = join(root, subdir);
    check(lstatSync(path).isDirectory(), "Unexpected state folder or link");
    if (subdir) {
      check(allowedFolders.has(subdir) ||
        (kind === "points" && /^(?:events|quality|audits|epochs|lifecycle(?:\/C[A-Z2-7]{55})?)$/.test(subdir)));
      files[subdir + "/"] = null;
      if (destination) mkdirSync(join(destination, subdir), { mode: 0o700 });
    }
    for (const name of readdirSync(path).sort()) {
      const relative = join(subdir, name);
      const entry = join(root, relative);
      const info = lstatSync(entry);
      if (info.isDirectory()) { visit(relative); continue; }
      check(info.isFile(), "Refusing a link or non-file in state");
      if (live && (name.endsWith(".tmp") || /^(?:\.writer|(?:state|history|probes)\.json\.writer|(?:operator|seller|phala|budget)\.lock)$/.test(name))) continue;
      check(budgets.includes(subdir) ? allowed.provider.test(name) : allowed[kind].test(relative),
        "Unexpected file in state. Keep credentials and ephemeral replicas separate");
      const bytes = readFileSync(entry);
      files[relative] = hash(bytes);
      if (destination) writeFileSync(join(destination, relative), bytes, { flag: "wx", mode: 0o600, flush: true });
    }
    if (destination) durableDir(join(destination, subdir));
  }
  visit("");
  return files;
}

function directoryReport(root, { network, contract }, domain) {
  const state = json(root, "state.json");
  check(state.version === 1 && state.network === network && Object.hasOwn(state, "shopper"));
  new QualityTracker({ initialStatus: "pending", now: Date.now }).restore(state.quality);
  new Registry({ chain: network, allowLocalEndpoints: false, maxSellers: 1000, now: Date.now })
    .restoreWithdrawals(state.withdrawals ?? []);
  if (existsSync(join(root, "history.json"))) new OfferHistory(network, () => {}, join(root, "history.json"));
  if (existsSync(join(root, "probes.json"))) {
    const probes = json(root, "probes.json");
    check(probes.version === 1 && probes.source === "directory_probe" && probes.network === network && probes.contract === contract);
    readProbeAccounting(probes.channels);
  }
  if (state.shopper === null) return { shopper: false };
  check(state.shopper.domain?.channelsContractId === contract && state.shopper.domain.networkIdHex === domain.networkIdHex,
    "Directory shopper has a different or missing payment domain");
  const funds = new ProbeFunds({ total: MAX_I128, perSeller: MAX_I128 }, Date.now);
  funds.restore(state.shopper);
  readProbeAccounting(state.shopper.probes ?? []);
  return {
    shopper: true, open_probes: funds.channels.length, reserved_stroops: sum(funds.channels.map((c) => c.reserveStroops)),
    maximum_owed_stroops: sum(funds.channels.map((c) => c.owedStroops)),
    day: state.shopper.day, daily_spent_stroops: sum(state.shopper.spent.map((c) => c.stroops)),
  };
}

function pointsReport(root, { network, contract }) {
  const cursor = json(root, "cursor.json");
  check(cursor.network_passphrase === networks[network] && cursor.cursors?.[contract], "Missing or wrong points cursor");
  for (const name of ["events", "quality", "audits", "epochs"]) check(lstatSync(join(root, name)).isDirectory());
  const points = new PointsStore(root, networks[network]);
  const folder = join(root, "lifecycle");
  const sources = json(folder, "sources.json");
  check(sources.version === 1 && sources.network === network && Array.isArray(sources.contracts));
  check(sources.contracts.some((c) => c.contract === contract && c.kind === "channels"));
  const saved = readdirSync(folder).filter((name) => name.startsWith("C"));
  check(sources.contracts.length === saved.length && new Set(sources.contracts.map((c) => c.contract)).size === saved.length);
  const contracts = sources.contracts.map((source) => {
    check(["channels", "deposits"].includes(source.kind));
    const archive = new LedgerArchive(folder, network, source);
    const progress = archive.progress;
    check(progress.cursor && progress.indexedThroughLedger > 0, "A lifecycle contract has no verified page");
    let open = 0;
    let inconsistent = 0;
    for (const events of archive.channels.values()) {
      const covered = events[0].type === "channel_opened" && archive.covers(events[0].ledger, progress.indexedThroughLedger);
      const projection = projectChannel(events, covered);
      if (!projection.terminal) open++;
      if (!projection.consistent) inconsistent++;
    }
    return {
      kind: source.kind, indexed_events: progress.count, indexed_through_ledger: progress.indexedThroughLedger,
      open_channels: open, gaps: archive.gaps(), unknown_events: archive.unknownCount, inconsistent_channels: inconsistent,
      history_complete: !inconsistent && archive.covers(source.startLedger ?? 1, progress.indexedThroughLedger),
    };
  });
  return { settlements: points.eventCount, contracts };
}

async function sellerReport(root, id, domain, saving) {
  const saved = json(root, "seller-state.json");
  const { FileChannelStore } = await import("../packages/starcast-node/dist/store.js");
  const folders = budgetFolders(root);
  const journals = folders.map((folder) => folder.split(sep).join("/")).sort();
  try {
    readSellerMarker(saved, { ...id, provider_journals: journals });
  } catch {
    throw new StateError("Wrong seller identity, network, publication timestamp or provider journals");
  }
  // Old archives must still restore byte for byte. Never certify a new backup
  // without the configuration's independent inventory of expected providers.
  check(!saving || saved.version !== 1, "Use the original config and manage initialize --upgrade --apply to upgrade the seller marker first");
  const state = new FileChannelStore(root);
  const controls = await instructions(root);
  const open = await state.load();
  const closed = await state.history();
  const pending = await state.loadOpenings();
  const byId = new Map(open.map((row) => [row.channelIdHex, row]));
  const terminal = new Map(closed.map((row) => [row.channelIdHex, row]));
  check(terminal.size === closed.length, "Two terminal records name one channel");
  const overlaps = new Set();
  for (const filename of readdirSync(root).filter((name) => /^[0-9a-f]{64}\./.test(name))) {
    const data = json(root, filename);
    const key = filename.slice(0, 64);
    check((data.reserve ?? data).channelIdHex === key, "Channel filename and identity disagree");
  }
  for (const opening of pending) {
    buildReserveAuthPreimage(domain, opening);
    readHex(opening.signatureHex, "reserve signature", 64);
    check(opening.seller === id.seller && opening.maxAmountStroops > 0n);
    // A stop between saving the open channel and removing its opening leaves both files.
    const known = byId.get(opening.channelIdHex) ?? terminal.get(opening.channelIdHex);
    if (known) {
      check(opening.buyer === known.buyer && hasOwnChannelId(known.buyerPkHex, opening) &&
        verifyReserveAuth(known.buyerPkHex, domain, opening), "Contradictory opening");
      overlaps.add(opening.channelIdHex);
    }
  }
  for (const row of [...open, ...closed]) {
    const voucher = row.voucher;
    readAddress(row.buyer, "buyer");
    readHex(row.buyerPkHex, "buyer key", 32);
    readInteger(row.expiryLedger, "expiry", 1);
    check(row.reservedStroops > 0n && row.lastSeq >= 0n && row.cumulativeNusd >= 0n);
    const archived = terminal.get(row.channelIdHex);
    if (archived && archived !== row) {
      check(archived.buyer === row.buyer && archived.lastSeq === row.lastSeq &&
        archived.voucher?.signatureHex === voucher?.signatureHex, "Conflicting terminal and live records");
      overlaps.add(row.channelIdHex);
    }
    if (voucher) {
      check(voucher.channelIdHex === row.channelIdHex && voucher.seq > 0n && voucher.seq <= row.lastSeq &&
        voucher.cumulativeAmountStroops <= row.reservedStroops && verifySpendingAuth(row.buyerPkHex, domain, voucher),
      "Invalid seller voucher or payment domain");
    }
    let seq = voucher?.seq ?? 0n;
    let cumulative = voucher?.cumulativeAmountStroops ?? 0n;
    for (const entry of row.unpaid) {
      const receipt = readReceipt(entry.receipt);
      const seller = StrKey.encodeEd25519PublicKey(Buffer.from(receipt.seller_ed25519_pk, "hex"));
      const turn = turnNanodollars(receipt.usage, receipt.pricing_nusd);
      const total = BigInt(receipt.cumulative_nusd);
      check(receipt.channel_id === row.channelIdHex && seller === id.seller && BigInt(receipt.seq) === ++seq &&
        turn === BigInt(receipt.turn_nusd) && total >= turn && (total - turn + 99n) / 100n === cumulative &&
        (total + 99n) / 100n === BigInt(receipt.cumulative_amount_stroops) && verifyReceipt(receipt),
        "Unpaid receipts do not follow the last voucher");
      cumulative = BigInt(receipt.cumulative_amount_stroops);
    }
    check(seq === row.lastSeq && cumulative === (row.cumulativeNusd + 99n) / 100n && cumulative <= row.reservedStroops);
  }
  const vouchers = open.filter((c) => c.voucher);
  const budgets = [];
  for (const directory of folders) {
    budgets.push(await inspect(join(root, directory), { kind: "provider" }));
  }
  return {
    ...(budgets.length ? { provider_journals: budgets } : {}),
    mode: controls.mode, pending_openings: pending.filter((r) => !overlaps.has(r.channelIdHex)).length,
    recovery_overlaps: overlaps.size, live_channels: open.length, archived_channels: closed.length,
    highest_vouchers: vouchers.length, unpaid_receipts: open.reduce((total, c) => total + c.unpaid.length, 0),
    voucher_stroops: sum(vouchers.map((c) => c.voucher.cumulativeAmountStroops)),
    earliest_expiry_ledger: open.length ? open.reduce((n, c) => Math.min(n, c.expiryLedger), Infinity) : null,
  };
}

function outcomes(attempts) {
  const result = (row) => (row.charge ?? row.result)?.outcome;
  return {
    local_tests: attempts.filter((row) => row.source === "local_test").length,
    late_errors: attempts.filter((row) => result(row) === "late_error").length,
    cancellations: attempts.filter((row) => result(row) === "cancelled").length,
  };
}

async function inspect(root, id, saving = false) {
  const domain = id.network ? createWireDomain(networks[id.network], id.contract) : null;
  if (id.kind === "directory") return directoryReport(root, id, domain);
  if (id.kind === "points") return pointsReport(root, id);
  if (id.kind === "seller") return sellerReport(root, id, domain, saving);
  check(readFileSync(join(root, "initialized"), "utf8") === "1", "Missing provider initialization marker");
  if (id.kind === "phala") {
    const { attempts } = phalaReport(root);
    return {
      attempts: attempts.length, unresolved: attempts.filter((row) => !row.invoice).length,
      ...outcomes(attempts),
      unreviewed_overruns: attempts.filter((a) => a.invoice && !a.review && BigInt(a.invoice.nusd) > BigInt(a.held_nusd)).length,
      held_nusd: sum(attempts.map((a) => a.invoice ? 0 : a.held_nusd)),
      actual_nusd: sum(attempts.map((a) => a.invoice?.nusd ?? 0)),
    };
  }
  const { ProviderBudget } = await import("../packages/starcast-node/dist/plugins/provider_budget.js");
  // The provider reader can finish a pending journal transition. Rehearse that on
  // a disposable copy so backup and restore both preserve the original bytes.
  const pending = existsSync(join(root, "pending.json"));
  const trial = pending ? mkdtempSync(join(dirname(root), ".budget-")) : root;
  try {
    if (pending) inventory(root, "provider", trial);
    await new ProviderBudget(trial, 1n).status();
  } finally {
    if (pending) rmSync(trial, { recursive: true, force: true });
  }
  const { attempts, legacy } = json(root, "attempts.json");
  const actual = (a) => a.resolution?.actual_micro ?? a.charge?.actual_micro;
  return {
    pending_transition: pending, attempts: attempts.length, unresolved: attempts.filter((row) => actual(row) == null).length,
    ...outcomes(attempts), legacy_reserved_micro: sum(Object.values(legacy)),
    unreviewed_overruns: attempts.filter((a) => !a.resolution && actual(a) != null && BigInt(actual(a)) > BigInt(a.held_micro)).length,
    held_micro: sum(attempts.map((row) => actual(row) == null ? row.held_micro : 0)),
    actual_micro: sum(attempts.map((row) => actual(row) ?? 0)),
  };
}

const BACKUP_VERSION = 2;

// The older expense report predates outcome counts. Compare every claim it recorded, then
// return the extended report derived from the same independently fingerprinted journal.
function comparableReport(manifest, report) {
  if (manifest.version !== 1 || !["provider", "phala"].includes(manifest.id.kind)) return report;
  const previous = { ...report };
  for (const name of ["local_tests", "late_errors", "cancellations", "unreviewed_overruns", "legacy_reserved_micro"]) {
    delete previous[name];
  }
  if (!report.pending_transition && !Object.hasOwn(manifest.report, "pending_transition")) delete previous.pending_transition;
  return previous;
}

// Keep the fingerprint with the operator, separately from the private backup. A checksum is not proof of origin.
export async function stateCopy(options) {
  const id = identity(options);
  const saving = options.command === "backup";
  check(saving || options.command === "restore", "Use backup or restore");
  const from = resolve(options.source);
  check(lstatSync(from).isDirectory(), "Missing state directory");
  const source = realpathSync(from);
  const destination = join(realpathSync(dirname(resolve(options.destination))), basename(resolve(options.destination)));
  check(!destination.startsWith(source + sep) && !lstatSync(destination, { throwIfNoEntry: false }),
    "Choose a new isolated destination outside the source");
  const temporary = mkdtempSync(join(dirname(destination), ".state-"));
  try {
    let result;
    const stage = join(temporary, "data");
    mkdirSync(stage, { mode: 0o700 });
    if (saving) {
      result = await fenced(source, id.kind, async () => {
        const files = inventory(source, id.kind, stage, true);
        const report = await inspect(stage, id, true);
        check(canonicalHashHex(files) === canonicalHashHex(inventory(source, id.kind, null, true)), "State changed during backup");
        check(canonicalHashHex(files) === canonicalHashHex(inventory(stage, id.kind)), "Backup copy differs from source");
        const manifest = { version: BACKUP_VERSION, id, files, report };
        writeFileSync(join(temporary, "manifest.json"), JSON.stringify(manifest), { mode: 0o600, flag: "wx", flush: true });
        return { digest: canonicalHashHex(manifest), report };
      });
    } else {
      check(lstatSync(join(source, "manifest.json")).isFile());
      const manifest = json(source, "manifest.json");
      check([1, BACKUP_VERSION].includes(manifest.version) && options.digest && options.digest === canonicalHashHex(manifest),
        "Untrusted backup fingerprint");
      check(canonicalHashHex(manifest.id) === canonicalHashHex(id), "Restore identity mismatch");
      const files = inventory(join(source, "data"), id.kind, stage);
      check(canonicalHashHex(files) === canonicalHashHex(manifest.files), "Damaged or incomplete backup");
      const report = await inspect(stage, id);
      check(canonicalHashHex(files) === canonicalHashHex(inventory(stage, id.kind)) &&
        canonicalHashHex(comparableReport(manifest, report)) === canonicalHashHex(manifest.report),
        "Restored claims differ from the backup");
      result = { digest: options.digest, report };
    }
    durableDir(temporary);
    check(!lstatSync(destination, { throwIfNoEntry: false }), "Destination changed during verification");
    renameSync(saving ? temporary : stage, destination);
    durableDir(dirname(destination));
    return result;
  } finally {
    rmSync(temporary, { force: true, recursive: true });
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const keys = ["kind", "source", "destination", "network", "contract", "seller", "digest"];
  const { values } = parseArgs({ args, options: Object.fromEntries(keys.map((key) => [key, { type: "string" }])) });
  console.log(JSON.stringify(await stateCopy({ command, ...values })));
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    // JSON parsing errors may contain private file contents or values. Do not forward them.
    console.error(error instanceof StateError ? error.message : "State copy stopped. Check ownership, required files and validation");
    process.exitCode = 1;
  });
}
