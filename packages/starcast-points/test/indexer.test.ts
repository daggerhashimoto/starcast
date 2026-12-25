import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { StrKey, rpc } from "@stellar/stellar-sdk";
import {
  type EventPage,
  type EventSource,
  HttpDirectoryTelemetrySource,
  Indexer,
  MemoryEventSource,
  MemoryTelemetrySource,
  MemoryTransferGraphSource,
  PointsEngine,
  type PointsEngineOptions,
  PointsStore,
  SorobanEventSource,
  decodeChannelSettled,
  epochAt,
} from "../src/index.js";
import {
  AUDIT_OPTIONS,
  CHANNELS,
  EPOCH,
  type MockRpc,
  NOON,
  buyers,
  channel,
  hash,
  sample,
  serve,
  serveRpc,
  tempDir,
  transfer,
  wallet,
} from "./helpers.js";

const SELLER = wallet("seller");
const EVENTS = buyers(10).map((buyer, n) => channel(buyer, SELLER, { n }));

// --- Decoding ----------------------------------------------------------------

/** Emitted on Testnet by CASG7SBHJTHK6S33AC2MXVF23BY7DUVIYQ3UHQPU2ODZZAT7WORP7UVT. */
const REAL_EVENT = {
  type: "contract",
  ledger: 6424262,
  ledgerClosedAt: "2026-12-24T20:42:49Z",
  contractId: "CASG7SBHJTHK6S33AC2MXVF23BY7DUVIYQ3UHQPU2ODZZAT7WORP7UVT",
  id: "0027591995191095296-0000000002",
  operationIndex: 0,
  transactionIndex: 39,
  txHash: "12f409faf98041ea3e3390efd0f751a8d71bc22c8365390e0c8ad6aa7d2932e5",
  topic: ["AAAADwAAAA9jaGFubmVsX3NldHRsZWQA"],
  value:
    "AAAAEQAAAAEAAAAJAAAADwAAAAVidXllcgAAAAAAABIAAAAAAAAAAMo5dkr+W++R25lOqFwqf2ScTUJ9BTpJXOx+qhqcgY2EAAAADwAAAApjaGFubmVsX2lkAAAAAAANAAAAIIblesb5Lfy2R69d9KsSw1jOjua12bjgGPc+AFCR9plZAAAADwAAAAxwcm90b2NvbF9mZWUAAAAKAAAAAAAAAAAAAAAAAAAD7QAAAA8AAAAMcmVjZWlwdF9oYXNoAAAADQAAACCd/92yBYaa5h1TfHvwQ199WIAO1jWDSCdZzaF+p9RpeAAAAA8AAAAGc2VsbGVyAAAAAAASAAAAAAAAAACHiECvI5l1l5gjN5IM8+u92NBYV9yNG8a9r9LpZa0U0AAAAA8AAAANc2VsbGVyX3BheW91dAAAAAAAAAoAAAAAAAAAAAAAAAAAAJkbAAAADwAAAANzZXEAAAAABQAAAAAAAAACAAAADwAAAA1zcGVudF9zdHJvb3BzAAAAAAAACgAAAAAAAAAAAAAAAAAAnQgAAAAPAAAACnVzYWdlX2hhc2gAAAAAAA0AAAAgppxmgOOEueyxpF7Mg+c/1l2c8gJ+kn2U8GLv6W3VYiE=",
};

test("reads a ChannelSettled event as the deployed contract emits it", async (t) => {
  const url = await serve(t, (_request, body) => ({
    body: {
      jsonrpc: "2.0",
      id: JSON.parse(body).id,
      result: {
        events: [REAL_EVENT],
        cursor: REAL_EVENT.id,
        latestLedger: 6433255,
        oldestLedger: 6312296,
        latestLedgerCloseTime: "1798189934",
        oldestLedgerCloseTime: "1797585135",
      },
    },
  }));
  const reply = await new rpc.Server(url, { allowHttp: true }).getEvents({ filters: [], startLedger: 1 });
  assert.deepEqual(decodeChannelSettled(reply.events[0]!), {
    ledger: 6424262,
    ledgerClosedAtUnix: Date.parse("2026-12-24T20:42:49Z") / 1_000,
    txHash: REAL_EVENT.txHash,
    channelIdHex: "86e57ac6f92dfcb647af5df4ab12c358ce8ee6b5d9b8e018f73e005091f69959",
    buyer: "GDFDS5SK7ZN67EO3TFHKQXBKP5SJYTKCPUCTUSK45R7KUGU4QGGYJMWT",
    seller: "GCDYQQFPEOMXLF4YEM3ZEDHT5O65RUCYK7OI2G6GXWX5F2LFVUKNBJMD",
    seq: 2n,
    spentStroops: 40_200n,
    sellerPayoutStroops: 39_195n,
    protocolFeeStroops: 1_005n,
    usageHashHex: "a69c6680e384b9ecb1a45ecc83e73fd65d9cf2027e927d94f062efe96dd56221",
    receiptHashHex: "9dffddb205869ae61d537c7bf0435f7d58800ed63583482759cda17ea7d46978",
  });
});

// --- Soroban RPC ---------------------------------------------------------------

function mockRpc(extra: Partial<MockRpc> = {}): MockRpc {
  return { oldestLedger: 100_000, latestLedger: 145_000, latestCloseUnix: NOON + 9, events: [], calls: [], ...extra };
}

test("reads on through empty stretches of ledgers and full pages", async (t) => {
  const mock = mockRpc({
    events: EVENTS.map((event, i) => ({ ...event, ledger: i < 7 ? 130_000 : 144_990 })),
  });
  const source = new SorobanEventSource({
    rpcUrl: await serveRpc(t, mock),
    channelsContractId: CHANNELS,
    pageSize: 3,
  });
  const store = new PointsStore(tempDir(t));
  await new Indexer(store, source).syncEvents();

  assert.deepEqual(store.events(EPOCH.id), mock.events);
  assert.equal(store.cursor.indexed_through_unix, NOON + 9);
  assert.equal(store.cursor.history_start_unix, NOON + 9 - 45_000 * 5);
  const requests = mock.calls.filter((call) => call.method === "getEvents").map((call) => call.params);
  assert.equal(requests[0].startLedger, 100_000);
  assert.ok(requests.slice(1).every((params) => params.pagination.cursor && params.startLedger === undefined));
  assert.deepEqual(requests[0].filters[0].contractIds, [CHANNELS]);
  assert.ok(mock.calls.every((call) => call.userAgent === "starcast-points/1.0"));

  // The next poll goes on from there.
  mock.calls.length = 0;
  mock.latestLedger += 10;
  mock.events.push(channel(wallet("late"), SELLER, { ledger: 145_005 }));
  assert.equal(await new Indexer(store, source).syncEvents(), 1);
  assert.ok(mock.calls.every((call) => call.method === "getEvents" && call.params.pagination.cursor));
});

test("nothing is missing if the contract is younger than the RPC's memory", async (t) => {
  const mock = mockRpc({ events: [{ ...EVENTS[0]!, ledger: 140_000 }] });
  const source = new SorobanEventSource({
    rpcUrl: await serveRpc(t, mock),
    channelsContractId: CHANNELS,
    startLedger: 139_000,
  });
  const page = await source.fetchEvents(null);
  assert.equal(page.historyStartUnix, 0);
  assert.equal(page.events.length, 1);
  assert.equal(mock.calls[1]!.params.startLedger, 139_000);
});

test("after a stop longer than the RPC's memory it goes on, and says what may be missing", async (t) => {
  const mock = mockRpc({ events: [{ ...EVENTS[0]!, ledger: 140_000 }] });
  const source = new SorobanEventSource({ rpcUrl: await serveRpc(t, mock), channelsContractId: CHANNELS });
  const page = await source.fetchEvents(`${String(50_000n << 32n).padStart(19, "0")}-4294967295`);
  assert.equal(page.historyStartUnix, NOON + 9 - 45_000 * 5);

  // An RPC that lags behind the cursor is no reason to start over.
  const ahead = `${String(145_001n << 32n).padStart(19, "0")}-0000000000`;
  await assert.rejects(source.fetchEvents(ahead));
});

test("a Soroban RPC that hangs is given up on", async (t) => {
  const rpcUrl = await serve(t, () => null);
  const source = new SorobanEventSource({ rpcUrl, channelsContractId: CHANNELS, timeoutMs: 50 });
  await assert.rejects(source.fetchEvents(null));
});

test("the event source refuses plain http to other hosts, and addresses that are no contract", () => {
  const options = { rpcUrl: "https://rpc.example.com", channelsContractId: CHANNELS };
  assert.doesNotThrow(() => new SorobanEventSource(options));
  assert.throws(() => new SorobanEventSource({ ...options, rpcUrl: "http://rpc.example.com" }), /https/);
  assert.throws(() => new SorobanEventSource({ ...options, channelsContractId: SELLER }), /contract/);
});

// --- Store ---------------------------------------------------------------------

test("the same event is counted once, however often it comes", async (t) => {
  const store = new PointsStore(tempDir(t));
  const page = (events: EventPage["events"], cursor: string): EventPage => ({
    events,
    cursor,
    caughtUp: true,
    indexedThroughUnix: NOON,
    historyStartUnix: 0,
  });
  assert.equal(store.commitPage(page([...EVENTS, ...EVENTS], "1")), 10);
  assert.equal(store.commitPage(page(EVENTS, "2")), 0);
  assert.equal(store.eventCount, 10);
  // Two channels settled in one transaction are two events.
  const sibling = { ...EVENTS[0]!, channelIdHex: hash("another channel") };
  assert.equal(store.commitPage(page([sibling], "3")), 1);
});

test("a restart goes on where the last run stopped", async (t) => {
  const dir = tempDir(t);
  const source = new MemoryEventSource([...EVENTS], { pageSize: 4, indexedThroughUnix: NOON });
  await new Indexer(new PointsStore(dir), source).syncEvents();

  source.events.push(channel(wallet("late"), SELLER));
  const asked: (string | null)[] = [];
  const spy: EventSource = {
    fetchEvents: (cursor) => {
      asked.push(cursor);
      return source.fetchEvents(cursor);
    },
  };
  const restarted = new PointsStore(dir);
  assert.deepEqual(restarted.events(EPOCH.id), EVENTS);
  assert.equal(await new Indexer(restarted, spy).syncEvents(), 1);
  assert.deepEqual(asked, ["10"]);
  assert.equal(new PointsStore(dir).eventCount, 11);
});

test("a crash between the events and the cursor does no harm", async (t) => {
  const dir = tempDir(t);
  const source = new MemoryEventSource([...EVENTS], { pageSize: 5 });
  await new Indexer(new PointsStore(dir), source).syncEvents();
  // As if the last cursor had never been written, and a write had been cut short.
  writeFileSync(join(dir, "cursor.json"), JSON.stringify({ cursor: "5", indexed_through_unix: 0, history_start_unix: 0 }));
  writeFileSync(join(dir, "events", "2026-W52.json.tmp"), '[{"ledg');
  const store = new PointsStore(dir);
  assert.equal(await new Indexer(store, source).syncEvents(), 0);
  assert.equal(store.eventCount, 10);
  assert.equal(store.cursor.cursor, "10");
});

test("events that could not be written are not taken for written", async (t) => {
  const dir = tempDir(t);
  const store = new PointsStore(dir);
  const page: EventPage = { events: EVENTS, cursor: "1", caughtUp: true, indexedThroughUnix: NOON, historyStartUnix: 0 };
  // A directory in the place of the temporary file makes the write fail.
  const obstacle = join(dir, "events", "2026-W52.json.tmp");
  mkdirSync(obstacle);
  assert.throws(() => store.commitPage(page));
  assert.equal(store.eventCount, 0);
  assert.equal(store.cursor.cursor, null);
  rmdirSync(obstacle);
  assert.equal(store.commitPage(page), 10);
  assert.equal(new PointsStore(dir).eventCount, 10);
});

test("files are private, whole, and refused when damaged", async (t) => {
  const dir = join(tempDir(t), "state");
  await engineFor({ store: new PointsStore(dir) }).engine.tick();
  for (const path of [dir, join(dir, "events"), join(dir, "audits")]) {
    assert.equal(statSync(path).mode & 0o777, 0o700, path);
  }
  const auditPath = join(dir, "audits", "2026-W52.json");
  assert.equal(statSync(auditPath).mode & 0o777, 0o600);
  assert.ok(!readdirSync(join(dir, "audits")).some((name) => name.endsWith(".tmp")));

  const saved = readFileSync(auditPath, "utf8");
  writeFileSync(auditPath, saved.replace('"excluded_pairs":0', '"excluded_pairs":1'));
  assert.throws(() => new PointsStore(dir), /2026-W52\.json.*hash/);
  writeFileSync(auditPath, saved.slice(0, 100));
  assert.throws(() => new PointsStore(dir), /2026-W52\.json/);
});

// --- Directory -------------------------------------------------------------------

test("reads what the directory measured", async (t) => {
  const key = (name: string) => Buffer.from(StrKey.decodeEd25519PublicKey(wallet(name))).toString("hex");
  const listed = (name: string, extra: object = {}, tier = "community") => ({
    seller_id: key(name),
    offering: { service_id: "qwen3", verification_tier: tier },
    quality_score: 0.97,
    last_probe_at_unix: NOON,
    ...extra,
  });
  const requests: (string | undefined)[] = [];
  const url = await serve(t, (request) => {
    requests.push(request.url, request.headers["user-agent"]);
    return {
      body: {
        generated_at_unix: NOON,
        offerings: [
          listed("plain"),
          listed("tee", {}, "tee_e2ee"),
          listed("detailed", { pass_rate: 0.9, uptime_ratio: 0.5, fingerprint_failed: true }),
          listed("never probed", { quality_score: null, last_probe_at_unix: null }),
        ],
      },
    };
  });
  const samples = await new HttpDirectoryTelemetrySource(url).fetchSamples();
  const measured = { qualityScore: 0.97, passRate: 0.97 };
  assert.deepEqual(samples, [
    sample(wallet("plain"), measured),
    sample(wallet("tee"), { ...measured, verificationTier: "tee_e2ee" }),
    sample(wallet("detailed"), { ...measured, passRate: 0.9, uptimeRatio: 0.5, fingerprintFailed: true }),
  ]);
  assert.deepEqual(requests, ["/v1/offerings?limit=1000", "starcast-points/1.0"]);
});

test("a measurement counts once, in the epoch it was made in, and survives a restart", async (t) => {
  const dir = tempDir(t);
  const telemetry = new MemoryTelemetrySource([sample(SELLER), sample(SELLER, { timestampUnix: EPOCH.startUnix - 1 })]);
  const indexer = new Indexer(new PointsStore(dir), new MemoryEventSource(), telemetry);
  await indexer.collectTelemetry();
  await indexer.collectTelemetry();
  telemetry.samples = [sample(SELLER, { timestampUnix: NOON + 900 })];
  await indexer.collectTelemetry();
  const store = new PointsStore(dir);
  assert.equal(store.qualitySamples("2026-W52").length, 2);
  assert.equal(store.qualitySamples("2026-W51").length, 1);
});

// --- Engine ------------------------------------------------------------------------

function engineFor(options: Pick<PointsEngineOptions, "store"> & Partial<PointsEngineOptions>) {
  const clock = { now: NOON };
  const events = new MemoryEventSource([...EVENTS], { indexedThroughUnix: NOON });
  const transfers = new MemoryTransferGraphSource();
  const logs: string[] = [];
  const engine = new PointsEngine({
    events,
    transfers,
    audit: AUDIT_OPTIONS,
    now: () => clock.now,
    log: (message) => logs.push(message),
    ...options,
  });
  return { engine, clock, events, transfers, logs };
}

test("a running epoch has provisional scores, renewed at an interval", async (t) => {
  const store = new PointsStore(tempDir(t));
  const { engine, clock, events } = engineFor({ store, auditIntervalSec: 900 });
  await engine.tick();
  assert.equal(store.epoch("2026-W52")!.status, "active");
  assert.equal(store.epoch("2026-W52")!.summary.seller_points, 100_000);

  events.events.push(channel(wallet("late"), SELLER));
  clock.now += 899;
  await engine.tick();
  assert.equal(store.epoch("2026-W52")!.summary.channels, 10);
  clock.now += 1;
  await engine.tick();
  assert.equal(store.epoch("2026-W52")!.summary.channels, 11);
});

test("an epoch is finalized once it is over, indexed to its end, and settled for an hour", async (t) => {
  const dir = tempDir(t);
  const store = new PointsStore(dir);
  const { engine, clock, events, transfers, logs } = engineFor({ store });
  const status = () => store.epoch("2026-W52")!.status;

  clock.now = EPOCH.endUnix + 3_600;
  events.indexedThroughUnix = EPOCH.endUnix + 3_600;
  await engine.tick();
  assert.equal(status(), "active");

  clock.now += 1;
  events.indexedThroughUnix = EPOCH.endUnix;
  await engine.tick();
  assert.equal(status(), "active");

  events.indexedThroughUnix = EPOCH.endUnix + 1;
  await engine.tick();
  assert.equal(status(), "finalized");
  const final = store.epoch("2026-W52")!;
  assert.match(logs.at(-1)!, new RegExp(final.audit_hash));

  // Nothing that turns up later changes it, not even after a restart.
  transfers.transfers.push(transfer(SELLER, buyers(1)[0]!));
  events.events.push(channel(wallet("late"), SELLER));
  clock.now += 100_000;
  const restarted = new PointsStore(dir);
  await engineFor({ store: restarted, events, transfers, now: () => clock.now }).engine.tick();
  assert.deepEqual(restarted.epoch("2026-W52"), final);
  assert.throws(() => restarted.saveEpoch(final, restarted.audit("2026-W52")!), /finalized/);
  // The next week has begun.
  assert.equal(restarted.epochs()[0]!.epoch_id, epochAt(clock.now).id);
});

test("an epoch that began before the index did is marked", async (t) => {
  const complete = async (historyStartUnix: number) => {
    const store = new PointsStore(tempDir(t));
    await engineFor({ store, events: new MemoryEventSource([...EVENTS], { historyStartUnix }) }).engine.tick();
    return store.epoch("2026-W52")!.history_complete;
  };
  assert.equal(await complete(0), true);
  assert.equal(await complete(EPOCH.startUnix), true);
  assert.equal(await complete(EPOCH.startUnix + 1), false);
});

test("an epoch is not finalized while its transfers cannot be read", async (t) => {
  const store = new PointsStore(tempDir(t));
  let isUp = false;
  let calls = 0;
  const { engine, clock, events, logs } = engineFor({
    store,
    transfers: {
      async getRecentUsdcTransfers() {
        calls += 1;
        if (!isUp) throw new Error("Horizon is down");
        return { transfers: [], unreadable: [] };
      },
    },
  });
  clock.now = EPOCH.endUnix + 4_000;
  events.indexedThroughUnix = clock.now;
  await engine.tick();
  assert.equal(store.epoch("2026-W52"), undefined);
  assert.ok(logs.some((message) => message === "Auditing 2026-W52 failed: Horizon is down"));

  // It waits a little before it asks again.
  isUp = true;
  const before = calls;
  await engine.tick();
  assert.equal(calls, before);
  clock.now += 60;
  await engine.tick();
  assert.equal(store.epoch("2026-W52")!.status, "finalized");
});

test("a directory that is down stops neither the index nor the audit", async (t) => {
  const store = new PointsStore(tempDir(t));
  const { engine, logs } = engineFor({
    store,
    telemetry: { fetchSamples: () => Promise.reject(new Error("no answer")) },
  });
  await engine.tick();
  assert.equal(store.eventCount, 10);
  assert.equal(store.epoch("2026-W52")!.summary.seller_points, 100_000);
  assert.deepEqual(logs, ["Reading the directory failed: no answer"]);
});

test("the directory is not asked every round", async (t) => {
  let asked = 0;
  const telemetry = { fetchSamples: async () => (asked++, []) };
  const { engine, clock } = engineFor({ store: new PointsStore(tempDir(t)), telemetry });
  await engine.tick();
  clock.now += 299;
  await engine.tick();
  assert.equal(asked, 1);
  clock.now += 1;
  await engine.tick();
  assert.equal(asked, 2);
});

test("the service forfeits a seller for what the directory measured", async (t) => {
  const store = new PointsStore(tempDir(t));
  const telemetry = new MemoryTelemetrySource([sample(SELLER, { passRate: 0.5, qualityScore: 0.5 })]);
  await engineFor({ store, telemetry }).engine.tick();
  const [seller] = store.epoch("2026-W52")!.sellers;
  assert.deepEqual([seller!.points, seller!.forfeit_reasons], [0, ["quality_below_minimum"]]);
});
