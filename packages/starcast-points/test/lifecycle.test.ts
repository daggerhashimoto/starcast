/** Synthetic XDR fixtures. Every server in this suite listens on loopback. */

import assert from "node:assert/strict";
import { readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Address, Contract, Networks, ScInt, StrKey, xdr } from "@stellar/stellar-sdk";
import {
  type LedgerPage, type LifecycleSource, type RawEvent, LedgerArchive, LifecycleIndex, LifecycleRpc,
  PointsServer, PointsStore, channelKey, decodeEvent, ledgerAlerts, position,
} from "../src/index.js";
import { CHANNELS, DEPOSITS, NOON, TREASURY, contract, hash, serve, tempDir, wallet } from "./helpers.js";

const NETWORK = "stellar-testnet";
const BUYER = wallet("buyer");
const SELLER = wallet("seller");
const FIRST = hash("first");
const SECOND = hash("second");
const THIRD = hash("third");
const SOURCE = { kind: "channels", contract: CHANNELS, startLedger: 10 } as const;
const CUSTODY = { kind: "deposits", contract: DEPOSITS, startLedger: 10 } as const;
const networkPassphrase = Networks.TESTNET;
const sym = (s: string) => xdr.ScVal.scvSymbol(s);
const amount = (value: number) => new ScInt(BigInt(value)).toI128();
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));
const address = (value: string) => Address.fromString(value).toScVal();
const counter = (n: number) => xdr.ScVal.scvU32(n);
const data = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.keys(fields).sort()
  .map((name) => new xdr.ScMapEntry({ key: sym(name), val: fields[name]! })));
const index = (ledger: number, suffix = 1) =>
  String(BigInt(ledger) << 32n).padStart(19, "0") + "-" + String(suffix).padStart(10, "0");
const cursor = (ledger: number) => index(ledger, 0xffff_ffff);

function event(ledger: number, topic: string, fields: Record<string, xdr.ScVal>, id: string | null = FIRST): RawEvent {
  return {
    id: index(ledger), type: "contract", ledger, ledgerClosedAt: new Date((NOON + ledger) * 1_000).toISOString(),
    contractId: id === null ? DEPOSITS : CHANNELS, txHash: hash("tx" + ledger), operationIndex: 1, transactionIndex: 1,
    topic: [sym(topic).toXDR("base64")],
    value: data(id === null ? fields : {
      channel_id: bytes(id), buyer: address(BUYER), seller: address(SELLER), ...fields,
    }).toXDR("base64"),
  };
}

const opened = (ledger = 10, id = FIRST) => event(ledger, "channel_opened", {
  reserved_stroops: amount(500_000), expiry_ledger: counter(1_000),
}, id);

const settled = (ledger = 17, id = FIRST, value = 4_000) => event(ledger, "channel_settled", {
  seq: xdr.ScVal.scvU64(2n), spent_stroops: amount(value), protocol_fee: amount(100), seller_payout: amount(3_900),
  usage_hash: bytes(hash("usage")), receipt_hash: bytes(hash("receipt")),
}, id);

const events = [
  opened(),
  event(11, "channel_topped_up", { added_stroops: amount(25_000), reserved_stroops: amount(525_000) }),
  event(12, "channel_close_requested", { unlock_ledger: counter(192) }),
  opened(13, SECOND),
  opened(14, THIRD),
  event(15, "channel_cancelled", { refunded_stroops: amount(500_000) }, SECOND),
  event(16, "channel_close_requested", { unlock_ledger: counter(196) }, THIRD),
  settled(),
  event(196, "channel_timeout_refunded", { refunded_stroops: amount(500_000) }, THIRD),
];

const custody = [
  event(10, "deposited", {
    buyer: address(BUYER), buyer_ed25519_pk: bytes(hash("public")), amount: amount(2_000_000), available: amount(2_000_000),
  }, null),
  event(17, "treasury_fee_deferred", {
    channel_mod: address(CHANNELS), channel_id: bytes(FIRST), treasury: address(TREASURY), amount: amount(100),
  }, null),
  event(18, "unpaid_fee_claimed", { treasury: address(TREASURY), amount: amount(100) }, null),
  event(20, "withdrawn", { buyer: address(BUYER), amount: amount(1_000), available: amount(995_000) }, null),
];

function page(rows: RawEvent[], from = 10, through = 200): LedgerPage {
  return {
    from: { startLedger: from }, cursor: cursor(through), oldest: from, latest: through,
    latestClosedAtUnix: NOON + through, limit: 100, events: rows,
  };
}

test("original two-field v2 proposals are readable but incomplete v2.1 proposals fail", () => {
  const proposal = (extra: Record<string, xdr.ScVal>) => decodeEvent(CUSTODY, event(10, "channel_module_proposed", {
    channel_mod: address(CHANNELS), activate_at_ledger: counter(11), ...extra,
  }, null));
  const old = proposal({});
  assert.ok(old.type === "channel_module_proposed");
  assert.deepEqual([old.channel_mod, old.activate_at_ledger, old.expires_at_ledger, old.wasm_hash], [CHANNELS, 11, null, null]);
  const fields = { expires_at_ledger: counter(14), wasm_hash: bytes(hash("wasm")) };
  const current = proposal(fields);
  assert.ok(current.type === "channel_module_proposed");
  assert.deepEqual([current.expires_at_ledger, current.wasm_hash], [14, hash("wasm")]);
  assert.throws(() => proposal({ expires_at_ledger: fields.expires_at_ledger }), /wasm_hash/);
  assert.throws(() => proposal({ wasm_hash: fields.wasm_hash }), /expires_at_ledger/);
  assert.throws(() => proposal({ ...fields, wasm_hash: sym("invalid") }), /wasm_hash/);
  assert.throws(() => proposal({ activate_at_ledger: sym("invalid") }), /activate_at_ledger/);
});

test("recent activity stays bounded and in ledger order after replay and restart", t => {
  const options = { directory: tempDir(t), networkPassphrase, contracts: [SOURCE], now: () => NOON + 201 };
  const history = tempDir(t);
  const early = new LifecycleIndex({ ...options, directory: history });
  early.archive(CHANNELS).accept(page([opened(10), settled(17)], 10, 17));
  early.close();
  const live = new LifecycleIndex(options);
  const rows = Array.from({ length: 25 }, (_, i) => opened(i + 21, hash("open" + i)));
  live.archive(CHANNELS).accept(page(rows, 20));
  assert.equal(live.replay(history), 2);
  const feed = live.activity(NETWORK, CHANNELS).recent_events;
  assert.deepEqual(feed.map(row => row.ledger), rows.slice(1).reverse().map(row => row.ledger));
  live.close();
  const restored = new LifecycleIndex(options);
  t.after(() => restored.close());
  assert.deepEqual(restored.activity(NETWORK, CHANNELS).recent_events, feed);
});

test("all six channel events survive duplicate pages, restart, multiple sellers and deferred fee claims", (t) => {
  const directory = tempDir(t);
  const options = { directory, networkPassphrase, contracts: [SOURCE, CUSTODY], now: () => NOON + 201 };
  const initial = new LifecycleIndex(options);
  const scan = page([...events, events[0]!, events.at(-1)!]);
  assert.equal(initial.archive(CHANNELS).accept(scan), 9);
  assert.equal(initial.archive(CHANNELS).accept(scan), 0);
  assert.equal(initial.archive(DEPOSITS).accept(page(custody)), 4);
  assert.throws(() => new LifecycleIndex(options), /writer/);
  initial.close();
  const indexer = new LifecycleIndex(options);
  t.after(() => indexer.close());
  const proof = indexer.channel(NETWORK, CHANNELS, FIRST)!;
  assert.equal(proof.history_complete, true);
  assert.equal(proof.reconciliation, "unknown");
  assert.equal(proof.stale, false);
  assert.equal(proof.unlock_ledger, 192);
  assert.equal(proof.status, "settled");
  assert.equal(proof.reserved_stroops, "525000");
  assert.equal(proof.released_stroops, "521000");
  assert.deepEqual(proof.events.map((e) => e.type), [
    "channel_opened", "channel_topped_up", "channel_close_requested", "channel_settled",
  ]);
  const final = proof.events.at(-1)!;
  assert.ok(final.type === "channel_settled");
  assert.deepEqual([final.seller_payout_stroops, final.protocol_fee_stroops, final.treasury_deferred], ["3900", "100", true]);
  assert.equal(indexer.channel(NETWORK, CHANNELS, SECOND)?.status, "cancelled");
  assert.equal(indexer.channel(NETWORK, CHANNELS, THIRD)?.status, "timeout_refunded");
  assert.equal(indexer.channel(NETWORK, CHANNELS, THIRD)?.released_stroops, "500000");
  assert.deepEqual(indexer.accountEvents(NETWORK, DEPOSITS, BUYER, 10).events.map((e) => e.type), ["deposited", "withdrawn"]);
  assert.equal(indexer.archive(CHANNELS).progress.cursor, scan.cursor);
  assert.equal(indexer.status().sources[0]?.indexed_events, 9);
  const recent = indexer.activity(NETWORK, CHANNELS).recent_events;
  assert.deepEqual(recent.map(row => row.event_id), events.map(row => row.id).reverse());
  assert.deepEqual(recent.map(row => row.amount_stroops),
    ["500000", "4000", null, "500000", "500000", "500000", null, "25000", "500000"]);
  assert.deepEqual(recent[1], {
    event_id: index(17), type: "channel_settled", ledger: 17, ledger_closed_at_unix: NOON + 17,
    tx_hash: hash("tx17"), amount_stroops: "4000",
  });
  assert.throws(() => indexer.archive(CHANNELS).accept(page([{ ...events[0]!, txHash: hash("conflict") }])), /Conflicting/);
});

test("a missing RPC range stays incomplete until archive replay and remains complete after restart", (t) => {
  const directory = tempDir(t);
  const historical = tempDir(t);
  const options = { directory, networkPassphrase, contracts: [SOURCE], now: () => NOON + 201 };
  const saved = new LifecycleIndex({ ...options, directory: historical });
  saved.archive(CHANNELS).accept(page(events.slice(0, 7), 10, 16));
  saved.close();
  const live = new LifecycleIndex(options);
  live.archive(CHANNELS).accept(page([opened()], 10, 10));
  live.archive(CHANNELS).accept(page(events.slice(7), 17, 200));
  assert.deepEqual(live.status().sources[0]?.gaps, [{ from: 11, through: 16 }]);
  assert.equal(live.channel(NETWORK, CHANNELS, FIRST)?.history_complete, false);
  assert.equal(live.channel(NETWORK, CHANNELS, FIRST)?.released_stroops, null);
  assert.equal(live.replay(historical), 6);
  assert.equal(live.replay(historical), 0);
  assert.deepEqual(live.status().sources[0]?.gaps, []);
  assert.equal(live.channel(NETWORK, CHANNELS, FIRST)?.released_stroops, "521000");
  live.close();
  const restarted = new LifecycleIndex(options);
  t.after(() => restarted.close());
  assert.equal(restarted.status().sources[0]?.history_complete, true);
  assert.equal(restarted.archive(CHANNELS).progress.cursor, cursor(200));
  assert.equal(restarted.account(NETWORK, CHANNELS, SELLER, "seller", 20).channels.length, 3);
});

test("a partial ledger is never certified complete and malformed events cannot advance a checkpoint", (t) => {
  const dir = tempDir(t);
  const archive = new LedgerArchive(dir, NETWORK, SOURCE, () => {});
  const first = { ...page([opened()], 10, 10), limit: 1, cursor: index(10) };
  archive.accept(first);
  assert.equal(archive.accept(first), 0);
  assert.throws(() => archive.accept({ ...first, from: { cursor: first.cursor } }), /did not advance/);
  assert.equal(archive.covers(10, 10), false);
  assert.equal(archive.progress.indexedThroughUnix, 0);
  const second = { ...page([], 10, 10), from: { cursor: first.cursor } };
  archive.accept(second);
  assert.equal(archive.covers(10, 10), true);
  const before = archive.progress.cursor;
  for (const broken of [
    { ...events[1]!, contractId: DEPOSITS }, { ...events[1]!, id: index(9) },
    { ...events[1]!, inSuccessfulContractCall: false }, { ...events[1]!, txHash: "wrong" },
    settled(17, FIRST, 12), event(18, "channel_topped_up", { reserved_stroops: amount(12), added_stroops: counter(4) }),
  ]) {
    assert.throws(() => archive.accept({ ...page([broken]), from: { cursor: before! } }));
    assert.equal(archive.progress.cursor, before);
  }
  assert.throws(() => archive.accept({ ...page([]), from: { startLedger: 15 } }), /checkpoint/);
  const unknown = event(11, "channel_future_event", { amount: amount(1) });
  archive.accept({ ...page([unknown]), from: { cursor: before! } });
  assert.equal(archive.unknownCount, 1);
  assert.equal(archive.covers(10, 200), false);
  assert.equal(decodeEvent(SOURCE, unknown).type, "unknown");
});

test("damaged storage, network mismatches, dead owners and missing checkpoints fail closed", (t) => {
  const dir = tempDir(t);
  const options = { directory: dir, contracts: [SOURCE], networkPassphrase };
  assert.throws(() => new LifecycleIndex({ ...options, requireState: true }), /Missing/);
  const indexer = new LifecycleIndex(options);
  const archive = indexer.archive(CHANNELS);
  archive.accept(page(events));
  const head = archive.progress.head!;
  indexer.close();
  assert.throws(() => new LifecycleIndex({ ...options, networkPassphrase: Networks.PUBLIC }), /network/);
  writeFileSync(join(dir, CHANNELS, head + ".json"), "{}");
  assert.throws(() => new LifecycleIndex(options), /Damaged ledger archive/);
  unlinkSync(join(dir, CHANNELS, "checkpoint.json"));
  assert.throws(() => new LifecycleIndex(options), /checkpoint/);
  const state = tempDir(t);
  const first = PointsStore.openWriter(state);
  assert.throws(() => PointsStore.openWriter(state), /writer/);
  assert.throws(() => new PointsStore(state).commitPage("other", {
    events: [], cursor: "1", caughtUp: true, indexedThroughUnix: NOON, historyStartUnix: 0,
  }), /writer/);
  first.close();
  assert.throws(() => PointsStore.openWriter(state, Networks.TESTNET, true), /Missing/);
  assert.throws(() => first.assertWriter(), /no longer/);
});

test("public lookup validates network, contract, account, pagination and channel without granting writes", async (t) => {
  const indexer = new LifecycleIndex({ directory: tempDir(t), networkPassphrase, contracts: [SOURCE, CUSTODY], now: () => NOON + 201 });
  t.after(() => indexer.close());
  indexer.archive(CHANNELS).accept(page(events));
  indexer.archive(DEPOSITS).accept(page(custody));
  const server = new PointsServer(new PointsStore(tempDir(t)), { lifecycle: indexer });
  const url = await server.listen(0);
  t.after(() => server.close());
  const query = "?network=" + NETWORK + "&contract=" + CHANNELS;
  const get = async (path: string) => (await (await fetch(url + path)).json()) as any;
  const byId = "/v1/channels/" + FIRST;
  const byAccount = "/v1/accounts/" + SELLER + "/channels";
  const response = await get(byId + query);
  assert.deepEqual(response, indexer.channel(NETWORK, CHANNELS, FIRST));
  assert.equal((await get("/v1/lifecycle/status")).sources.length, 2);
  assert.equal((await get("/v1/accounts/" + BUYER + "/deposits?network=" + NETWORK + "&contract=" + DEPOSITS)).events.length, 2);
  const first = await get(byAccount + query + "&role=seller&limit=2");
  const second = await get(byAccount + query + "&role=seller&limit=2&after=" + first.next_after);
  assert.equal(first.channels.length, 2);
  assert.equal(second.channels.length, 1);
  assert.equal(second.next_after, null);
  const totals = await get("/v1/activity" + query);
  assert.equal(totals.cohorts[3].channels, 3);
  assert.equal(totals.recent_events[0].type, "channel_timeout_refunded");
  for (const bad of [
    byId, byId + query + "&network=stellar-mainnet", byId + query.replace(CHANNELS, DEPOSITS),
    byId + query.replace(CHANNELS, contract("other")), byId + query.replace(NETWORK, "stellar-mainnet"),
    "/v1/channels/xxx" + query, byAccount + query + "&role=owner", byAccount + query + "&after=bad",
    byAccount + query + "&limit=101", byAccount + query + "&role=seller&role=buyer",
  ]) assert.equal((await fetch(url + bad)).status, 400, bad);
  assert.equal((await fetch(url + "/v1/channels/" + hash("unknown") + query)).status, 404);
  assert.equal((await fetch(url + byId + query, { method: "POST" })).status, 405);
});

test("real RPC decoding, pagination, storage TTLs and fallback agree with the configured channel record", async (t) => {
  const service = new Contract(CHANNELS);
  const footprint = service.getFootprint();
  const expected = channelKey(service, FIRST).toXDR("base64");
  const wasm = Buffer.alloc(32, 42);
  const instance = xdr.ScVal.scvContractInstance(new xdr.ScContractInstance({
    executable: xdr.ContractExecutable.contractExecutableWasm(wasm), storage: null,
  }));
  let reserve = 525_000;
  let network = networkPassphrase;
  let latest = 200;
  const offsets: (string | number)[] = [];
  const rows = [events[0]!, events[1]!, events[2]!, settled()];
  const url = await serve(t, (_req, body) => {
    const { id, method, params } = JSON.parse(body);
    const answer = (result: unknown) => ({ body: { id, jsonrpc: "2.0", result } });
    if (method === "getNetwork") return answer({ passphrase: network, protocolVersion: "23" });
    if (method === "getHealth") return answer({ status: "healthy", oldestLedger: 10, latestLedger: latest, ledgerRetentionWindow: 1000 });
    if (method === "getEvents") {
      const { cursor: start, limit } = params.pagination;
      assert.deepEqual(params.filters, [{ contractIds: [CHANNELS], type: "contract" }]);
      offsets.push(start ?? params.startLedger);
      const found = rows.filter((row) => !start || position(row.id).order > position(start).order).slice(0, limit);
      return answer({
        events: found, latestLedger: latest, oldestLedger: 10, latestLedgerCloseTime: String(NOON + latest),
        oldestLedgerCloseTime: String(NOON + 10), cursor: found.length === limit ? found.at(-1)!.id : cursor(latest),
      });
    }
    assert.equal(method, "getLedgerEntries");
    const entries = params.keys.map((key: string) => {
      const ledgerKey = xdr.LedgerKey.fromXDR(key, "base64");
      if (ledgerKey.type === "contractCode") {
        assert.equal(ledgerKey.value.hash.toXDR("base64"), wasm.toString("base64"));
        const content = xdr.LedgerEntryData.contractCode(new xdr.ContractCodeEntry({
          ext: xdr.ContractCodeEntryExt.v0(), hash: wasm, code: Buffer.alloc(2),
        }));
        return { key, xdr: content.toXDR("base64"), lastModifiedLedgerSeq: 17, liveUntilLedgerSeq: 2_000 };
      }
      assert.equal(ledgerKey.type, "contractData");
      const isInstance = key === footprint.toXDR("base64");
      if (!isInstance) assert.equal(key, expected);
      const val = isInstance ? instance : data({
        channel_id: bytes(FIRST), buyer: address(BUYER), seller: address(SELLER),
        reserved_stroops: amount(reserve), highest_seq: xdr.ScVal.scvU64(2n),
        status: counter(2), opened_ledger: counter(10), expiry_ledger: counter(1_000), close_requested_ledger: counter(12),
      });
      const content = xdr.LedgerEntryData.contractData(new xdr.ContractDataEntry({
        ...ledgerKey.value, ext: xdr.ExtensionPoint.v0(), val,
      }));
      return { key, xdr: content.toXDR("base64"), lastModifiedLedgerSeq: 17, liveUntilLedgerSeq: 100_000 };
    });
    return answer({ latestLedger: latest, entries });
  });
  const unavailable = async () => { throw new Error("primary offline"); };
  const rpc = new LifecycleRpc({ rpcUrl: url, networkPassphrase, pageSize: 2 });
  const directory = tempDir(t);
  const indexer = new LifecycleIndex({
    directory, contracts: [SOURCE], networkPassphrase, now: () => NOON + 201,
    providers: [{ scan: unavailable, inspect: unavailable }, rpc],
  });
  t.after(() => indexer.close());
  await indexer.sync();
  assert.deepEqual(offsets, [10, rows[1]!.id, rows[3]!.id]);
  assert.equal(indexer.channel(NETWORK, CHANNELS, FIRST)?.reconciliation, "matched");
  const status = indexer.status().sources[0]!;
  assert.equal(status.instance_live_until, 100_000);
  assert.equal(status.code_live_until, 2_000);
  assert.deepEqual(status.alerts, ["expiry_near"]);
  reserve = 485_000;
  await indexer.sync();
  assert.equal(indexer.channel(NETWORK, CHANNELS, FIRST)?.reconciliation, "mismatch");
  assert.equal(indexer.channel(NETWORK, CHANNELS, FIRST)?.history_complete, false);
  assert.ok(indexer.status().sources[0]!.alerts.includes("state_mismatch"));
  latest = 190;
  await indexer.sync();
  assert.equal(indexer.channel(NETWORK, CHANNELS, FIRST)?.stale, true);
  assert.equal(indexer.archive(CHANNELS).progress.latest, 200);
  network = Networks.PUBLIC;
  await assert.rejects(rpc.scan(indexer.archive(CHANNELS)), /network mismatch/);
  const checkpoint = JSON.parse(readFileSync(join(directory, CHANNELS, "checkpoint.json"), "utf8"));
  assert.equal(checkpoint.checkpoint.progress.count, rows.length);
});

test("a stalled RPC cannot claim fresh state or overwrite a later recovery", async (t) => {
  let now = NOON + 201;
  let release!: (value: LedgerPage) => void;
  let waiting = true;
  const provider: LifecycleSource = {
    scan: async () => waiting ? new Promise((resolve) => { release = resolve; }) :
      page([opened(), events[1]!, events[2]!], 10, 820),
    inspect: async () => ({ ledger: 820, channels: new Map(), instance_live_until: null, code_live_until: null }),
  };
  const indexer = new LifecycleIndex({
    networkPassphrase, directory: tempDir(t), contracts: [SOURCE], now: () => now, providers: [provider],
  });
  t.after(() => indexer.close());
  await indexer.sync(30);
  now += 620;
  const outage = indexer.status().sources[0]!;
  assert.ok(outage.alerts.includes("recovery_delayed"));
  assert.equal(outage.stale, true);
  waiting = false;
  await indexer.sync();
  release(page(events));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const status = indexer.status().sources[0]!;
  assert.equal(status.latest_ledger, 820);
  assert.equal(status.indexed_events, 3);
  assert.equal(status.stale, false);
  assert.equal(status.last_recovery_seconds, 620);
  assert.equal(status.oldest_overdue_ledgers, 628);
  assert.deepEqual(status.alerts, ["unresolved_hold", "late_close", "ttl_unknown"]);
  assert.deepEqual(ledgerAlerts({ ...status, lag_ledgers: 6, missing_ranges: 1, unknown_events: 1 }),
    ["ledger_lag", "history_gap", "unknown_event", ...status.alerts]);
});

test("public channels, retries, probes, abandoned pilots and demo requests do not count as returning participants", (t) => {
  const directory = tempDir(t);
  const id = hash("local participant");
  const seller_id = Buffer.from(StrKey.decodeEd25519PublicKey(SELLER)).toString("hex");
  const write = (source: string, channels: Record<string, unknown>[]) => {
    const path = join(directory, source + ".json");
    writeFileSync(path, JSON.stringify({ version: 1, source, network: NETWORK, contract: CHANNELS, channels }), { mode: 0o600 });
    return path;
  };
  const record = (channel_id: string) => ({ channel_id, seller_id, attempts: 3, successful_requests: 2, owed_stroops: "4000" });
  const pilot = (key: string) => ({ ...record(key), opted_in: true, participant_id: id });
  const fourth = hash("fourth"), fifth = hash("fifth"), sixth = hash("sixth"), seventh = hash("seventh");
  const files = [
    write("directory_probe", [record(FIRST), { ...record(hash("unpaid")), successful_requests: 0, owed_stroops: "0" }]),
    write("testnet_demo", [record(SECOND)]),
    write("external_pilot", [
      pilot(THIRD), pilot(fourth), { ...pilot(fifth), opted_in: false },
      { ...pilot(sixth), attempts: 1, successful_requests: 0, owed_stroops: "0" },
    ]),
  ];
  const indexer = new LifecycleIndex({ networkPassphrase, directory, contracts: [SOURCE], activityFiles: files, now: () => NOON + 86_600 });
  t.after(() => indexer.close());
  const rows = [FIRST, SECOND, THIRD, fourth, fifth, seventh].flatMap((key, i) => [opened(10 + i * 2, key), settled(11 + i * 2, key)]);
  rows.push(opened(24, sixth));
  indexer.archive(CHANNELS).accept(page(rows));
  const result = indexer.activity(NETWORK, CHANNELS);
  assert.equal(result.participants_on_multiple_utc_days, 0);
  assert.equal(result.participants_with_checked_settlement, 1);
  const [probes, demos, pilots, unclassified] = result.cohorts;
  assert.equal(probes?.attempts, 6);
  assert.equal(probes?.successful_requests, 2);
  assert.equal(probes?.unmatched_records, 1);
  assert.equal(probes?.channels, 1);
  assert.equal(demos?.settled_stroops, "4000");
  assert.equal(pilots?.channels, 3);
  assert.equal(pilots?.settled_channels, 2);
  assert.equal(pilots?.sellers, 1);
  assert.equal(unclassified?.channels, 2);
  assert.equal(unclassified?.successful_requests, null);
  assert.ok(!JSON.stringify(result).includes(id));
  assert.ok(!JSON.stringify(result.recent_events).includes(THIRD));
  assert.ok(!JSON.stringify(result.recent_events).includes("external_pilot"));
  write("directory_probe", [{ ...record(FIRST), owed_stroops: null }]);
  const pending = indexer.activity(NETWORK, CHANNELS);
  assert.equal(pending.cohorts[0]?.settled_stroops, "4000", "only the ledger supplies the settlement");
  assert.equal(pending.participants_with_checked_settlement, 1);
  write("external_pilot", [{ ...pilot(THIRD), owed_stroops: null }]);
  assert.throws(() => indexer.activity(NETWORK, CHANNELS), /owed_stroops/);
  const nextDay = [opened(202, hash("day two")), settled(203, hash("day two"))].map((row) => ({
    ...row, ledgerClosedAt: new Date((NOON + 86_400 + row.ledger) * 1000).toISOString(),
  }));
  indexer.archive(CHANNELS).accept({ ...page(nextDay, 10, 203), from: { cursor: cursor(200) }, latestClosedAtUnix: NOON + 86_603 });
  write("external_pilot", [pilot(THIRD), pilot(hash("day two"))]);
  assert.equal(indexer.activity(NETWORK, CHANNELS).participants_on_multiple_utc_days, 1);
  write("external_pilot", [pilot(THIRD), { ...pilot(hash("day two")), owed_stroops: "200" }]);
  assert.equal(indexer.activity(NETWORK, CHANNELS).participants_on_multiple_utc_days, 0);
  write("external_pilot", [pilot(FIRST)]);
  assert.throws(() => indexer.activity(NETWORK, CHANNELS), /attributed twice/);
  write("external_pilot", []);
  assert.equal(indexer.activity(NETWORK, CHANNELS).participants_with_checked_settlement, 0);
});

test("a fallback with longer retention fills the missing range before advancing the cursor", async (t) => {
  const inspect = async () => ({ ledger: 200, instance_live_until: null, code_live_until: null, channels: new Map() });
  const primary: LifecycleSource = { scan: async () => page(events.slice(7), 17), inspect };
  const fallback: LifecycleSource = {
    scan: async () => ({ ...page(events.slice(1)), from: { cursor: cursor(10) } }), inspect,
  };
  const indexer = new LifecycleIndex({
    networkPassphrase, directory: tempDir(t), contracts: [SOURCE], now: () => NOON + 201, providers: [primary, fallback],
  });
  t.after(() => indexer.close());
  indexer.archive(CHANNELS).accept(page([opened()], 10, 10));
  await indexer.sync();
  assert.deepEqual(indexer.status().sources[0]?.gaps, []);
  assert.equal(indexer.channel(NETWORK, CHANNELS, FIRST)?.released_stroops, "521000");
  assert.throws(() => indexer.replay(tempDir(t)), /No matching/);
});

test("bad opt-in metadata never reaches public errors or logs and does not interrupt channel reads", async (t) => {
  const file = join(tempDir(t), "pilot.json");
  writeFileSync(file, "private metadata omitted", { mode: 0o600 });
  const indexer = new LifecycleIndex({
    networkPassphrase, directory: tempDir(t), contracts: [SOURCE], now: () => NOON + 201, activityFiles: [file],
  });
  t.after(() => indexer.close());
  indexer.archive(CHANNELS).accept(page(events));
  const logs: string[] = [];
  const server = new PointsServer(new PointsStore(tempDir(t)), { lifecycle: indexer, log: (line) => logs.push(line) });
  const url = await server.listen(0);
  t.after(() => server.close());
  const query = "?network=" + NETWORK + "&contract=" + CHANNELS;
  const response = await fetch(url + "/v1/activity" + query);
  assert.equal(response.status, 503);
  assert.doesNotMatch(await response.text(), /private metadata/);
  assert.doesNotMatch(logs.join(" "), /private metadata/);
  assert.equal((await fetch(url + "/v1/channels/" + FIRST + query)).status, 200);
});
