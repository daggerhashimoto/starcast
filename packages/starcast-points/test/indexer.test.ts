import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, rmdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Networks, StrKey, rpc } from "@stellar/stellar-sdk";
import {
  DataDirError,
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
  summarizeQuality,
} from "../src/index.js";
import {
  AUDIT_OPTIONS,
  CHANNELS,
  DEPOSITS,
  EPOCH,
  type MockRpc,
  NOON,
  TREASURY,
  buyers,
  channel,
  contract,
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
  assert.equal(store.commitPage("memory", page([...EVENTS, ...EVENTS], "1")), 10);
  assert.equal(store.commitPage("memory", page(EVENTS, "2")), 0);
  assert.equal(store.eventCount, 10);
  // Two channels settled in one transaction are two events.
  const sibling = { ...EVENTS[0]!, channelIdHex: hash("another channel") };
  assert.equal(store.commitPage("memory", page([sibling], "3")), 1);
});

test("a restart goes on where the last run stopped", async (t) => {
  const dir = tempDir(t);
  const source = new MemoryEventSource([...EVENTS], { pageSize: 4, indexedThroughUnix: NOON });
  await new Indexer(new PointsStore(dir), source).syncEvents();

  source.events.push(channel(wallet("late"), SELLER));
  const asked: (string | null)[] = [];
  const spy: EventSource = {
    contractId: source.contractId,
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
  // A directory in place of the destination prevents atomic publication even after staging succeeds.
  const obstacle = join(dir, "events", "2026-W52.json");
  mkdirSync(obstacle);
  assert.throws(() => store.commitPage("memory", page));
  assert.equal(store.eventCount, 0);
  assert.equal(store.cursor.cursor, null);
  rmdirSync(obstacle);
  assert.equal(store.commitPage("memory", page), 10);
  assert.equal(new PointsStore(dir).eventCount, 10);
});

// --- Networks and contracts -------------------------------------------------------

const OLD_CHANNELS = contract("starcast-channels v2.0");

test("a data directory stays with its network and its contracts", async (t) => {
  const dir = tempDir(t);
  const from = (contractId: string) => new MemoryEventSource([...EVENTS], { contractId });
  await new Indexer(new PointsStore(dir, Networks.TESTNET), from(OLD_CHANNELS)).syncEvents();
  const saved = JSON.parse(readFileSync(join(dir, "cursor.json"), "utf8"));
  assert.equal(saved.network_passphrase, Networks.TESTNET);
  assert.deepEqual(Object.keys(saved.cursors), [OLD_CHANNELS]);

  assert.throws(() => new PointsStore(dir, Networks.PUBLIC), (err: Error) => {
    assert.ok(err instanceof DataDirError);
    return /Test SDF Network.*not "Public Global/.test(err.message);
  });
  // Without the old one, its settlements of the running epoch would only be half there.
  assert.throws(() => new Indexer(new PointsStore(dir), from(CHANNELS)), new RegExp(`DataDirError.*${OLD_CHANNELS}`));
  assert.throws(() => new Indexer(new PointsStore(dir), [from(OLD_CHANNELS), from(OLD_CHANNELS)]), /twice/);
  assert.throws(() => new Indexer(new PointsStore(dir), []), /channels contract/);
  assert.doesNotThrow(() => new Indexer(new PointsStore(dir), [from(OLD_CHANNELS), from(CHANNELS)]));
});

test("a new contract is read from its beginning, next to the old one", async (t) => {
  const dir = tempDir(t);
  const at = (from: number, count: number, who: string) =>
    Array.from({ length: count }, (_, n) => channel(wallet(`${who} ${n}`), SELLER, { ledger: from + n }));
  const mock = mockRpc({ latestLedger: 140_000, others: { [OLD_CHANNELS]: at(110_000, 3, "early") } });
  const rpcUrl = await serveRpc(t, mock);
  const source = (channelsContractId: string, startLedger: number) =>
    new SorobanEventSource({ rpcUrl, channelsContractId, startLedger });
  const old = source(OLD_CHANNELS, 101_000);
  await new Indexer(new PointsStore(dir), old).syncEvents();

  // Before the switch the new contract had settled four channels already, and then both go on.
  mock.latestLedger = 145_000;
  mock.events = [...at(130_000, 4, "new"), ...at(141_000, 1, "newest")];
  mock.others![OLD_CHANNELS]!.push(...at(142_000, 2, "late"));
  const store = new PointsStore(dir);
  assert.equal(await new Indexer(store, [old, source(CHANNELS, 125_000)]).syncEvents(), 7);
  assert.equal(store.eventCount, 10);
  assert.equal(store.cursor.history_start_unix, 0);
  assert.notEqual(store.contractCursor(CHANNELS).cursor, null);

  // After a restart each goes on from its own place.
  mock.calls.length = 0;
  const restarted = new PointsStore(dir);
  assert.equal(await new Indexer(restarted, [old, source(CHANNELS, 125_000)]).syncEvents(), 0);
  assert.deepEqual(
    mock.calls.map(({ params }) => [params.filters[0].contractIds[0], params.pagination.cursor]),
    [OLD_CHANNELS, CHANNELS].map((id) => [id, store.contractCursor(id).cursor]),
  );
});

test("the index is only as far, and as complete, as that of the contract furthest behind", async (t) => {
  const store = new PointsStore(tempDir(t));
  const first = new MemoryEventSource([], { contractId: OLD_CHANNELS, indexedThroughUnix: NOON + 50 });
  const second = new MemoryEventSource([...EVENTS], {
    ...{ contractId: CHANNELS, indexedThroughUnix: NOON, historyStartUnix: NOON - 100 },
  });
  let isUp = false;
  const flaky: EventSource = {
    contractId: OLD_CHANNELS,
    fetchEvents: (cursor) => (isUp ? first.fetchEvents(cursor) : Promise.reject(new Error("no answer"))),
  };
  const indexer = new Indexer(store, [flaky, second]);
  await assert.rejects(indexer.syncEvents(), /no answer/);
  // The other one was read all the same.
  assert.equal(store.eventCount, 10);
  assert.deepEqual(store.cursor, { cursor: null, indexed_through_unix: 0, history_start_unix: null });
  isUp = true;
  await indexer.syncEvents();
  assert.deepEqual(store.cursor, { cursor: "10", indexed_through_unix: NOON, history_start_unix: NOON - 100 });
});

/** As the version before contracts were written down left it: six events, and a cursor for one contract. */
async function legacyDir(t: TestContext, cursor: object = {}): Promise<string> {
  const dir = tempDir(t);
  await new Indexer(new PointsStore(dir), new MemoryEventSource(EVENTS.slice(0, 6))).syncEvents();
  const old = { cursor: "6", indexed_through_unix: NOON + 60, history_start_unix: 0, ...cursor };
  writeFileSync(join(dir, "cursor.json"), JSON.stringify(old));
  return dir;
}

test("an old cursor.json is replaced if the events are those of the contract", async (t) => {
  const dir = await legacyDir(t);
  // The RPC only goes back to a moment before the events, but the old index went back all the way.
  const source = new MemoryEventSource([...EVENTS], {
    ...{ contractId: CHANNELS, pageSize: 4, indexedThroughUnix: NOON + 90, historyStartUnix: NOON - 100 },
  });
  const store = new PointsStore(dir);
  assert.equal(await new Indexer(store, source).syncEvents(), 4);
  assert.deepEqual(store.cursor, { cursor: "10", indexed_through_unix: NOON + 90, history_start_unix: 0 });
  assert.deepEqual(new PointsStore(dir).contractCursor(CHANNELS), store.cursor);
  assert.throws(() => new PointsStore(dir, Networks.PUBLIC), DataDirError);
});

test("an old cursor.json does not vouch for what a contract did before the RPC's memory", async (t) => {
  const seen = { contractId: CHANNELS, indexedThroughUnix: NOON + 90 };
  // Nothing was read between the old index and what the RPC remembers.
  const gap = new PointsStore(await legacyDir(t, { indexed_through_unix: NOON - 200 }));
  await new Indexer(gap, new MemoryEventSource([...EVENTS], { ...seen, historyStartUnix: NOON - 100 })).syncEvents();
  assert.equal(gap.cursor.history_start_unix, NOON - 100);
  // The events are too old to tell whose they are.
  const unknown = new PointsStore(await legacyDir(t));
  await new Indexer(unknown, new MemoryEventSource([], { ...seen, historyStartUnix: NOON + 10 })).syncEvents();
  assert.equal(unknown.cursor.history_start_unix, NOON + 10);
});

test("an old data directory of another contract is refused, and left as it was", async (t) => {
  const dir = await legacyDir(t);
  const before = readFileSync(join(dir, "cursor.json"), "utf8");
  const events = EVENTS.slice(6);
  const other = new MemoryEventSource(events, { contractId: CHANNELS, indexedThroughUnix: NOON + 90 });
  const { engine } = engineFor({ store: new PointsStore(dir), events: other });
  // The engine goes on after other errors, but not after this one.
  await assert.rejects(engine.tick(), (err) => err instanceof DataDirError && /did not make/.test(err.message));
  assert.equal(readFileSync(join(dir, "cursor.json"), "utf8"), before);
  assert.equal(new PointsStore(dir).eventCount, 6);

  // An RPC that is behind the old index has not seen those events yet, which proves nothing.
  const behind = new MemoryEventSource([], { contractId: CHANNELS, indexedThroughUnix: NOON - 1 });
  await new Indexer(new PointsStore(await legacyDir(t)), behind).syncEvents();

  // Together with the contract that they came from, nothing is missing.
  const old = new MemoryEventSource(EVENTS.slice(0, 6), { contractId: OLD_CHANNELS, indexedThroughUnix: NOON + 90 });
  const store = new PointsStore(dir);
  assert.equal(await new Indexer(store, [old, other]).syncEvents(), 4);
  assert.equal(store.eventCount, 10);
});

test("several deposits contracts pay the same people without linking them", async (t) => {
  const [oldDeposits, newDeposits] = [contract("deposits v2.0"), DEPOSITS];
  const payouts = [oldDeposits, newDeposits].flatMap((from) => [SELLER, ...buyers(10)].map((to) => transfer(from, to)));
  const points = async (depositsContracts: string[]) => {
    const store = new PointsStore(tempDir(t));
    const transfers = new MemoryTransferGraphSource(payouts);
    await engineFor({ store, transfers, audit: { ...AUDIT_OPTIONS, depositsContracts } }).engine.tick();
    const { report } = store.audit("2026-W52")!;
    return [store.epoch("2026-W52")!.summary.seller_points, report.excluded_pairs.length, report.rules.protocol_addresses];
  };
  assert.deepEqual(await points([oldDeposits, newDeposits]), [100_000, 0, [oldDeposits, newDeposits, TREASURY].sort()]);
  assert.deepEqual((await points([newDeposits])).slice(0, 2), [0, 10]);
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

const sellerId = (name: string) => Buffer.from(StrKey.decodeEd25519PublicKey(wallet(name))).toString("hex");

/** An entry of `GET /v1/telemetry/quality`, of a seller that passes everything unless told otherwise. */
const telemetryOf = (name: string, extra: object = {}) => ({
  seller_id: sellerId(name),
  seller_address: wallet(name),
  service_id: "qwen3",
  verification_tier: "community",
  status: "listed",
  quality_score: 1,
  probes_total: 20,
  probes_passed: 20,
  pass_rate: 1,
  uptime_ratio: 1,
  fingerprint_failed: false,
  last_failure: null,
  last_probe_at_unix: NOON,
  ...extra,
});

/** An entry of `GET /v1/offerings`. */
const listed = (name: string, extra: object = {}, tier = "community") => ({
  seller_id: sellerId(name),
  offering: { service_id: "qwen3", verification_tier: tier },
  quality_score: 0.97,
  last_probe_at_unix: NOON,
  ...extra,
});

const SUSPENDED = {
  ...{ status: "suspended", quality_score: 0.3, probes_passed: 6, pass_rate: 0.3, uptime_ratio: 0.3 },
  last_failure: "unreachable",
};

test("reads what the directory measured of sellers of every status", async (t) => {
  const requests: (string | undefined)[] = [];
  const url = await serve(t, (request) => {
    requests.push(request.url, request.headers["user-agent"]);
    const offerings = [
      telemetryOf("good"),
      telemetryOf("gone", SUSPENDED),
      telemetryOf("new", { status: "pending", probes_total: 1, probes_passed: 0, pass_rate: 0, quality_score: 0 }),
      telemetryOf("fake", { verification_tier: "tee_e2ee", probes_passed: 19, pass_rate: 0.95, fingerprint_failed: true }),
    ];
    return { body: { generated_at_unix: NOON, probing: true, offerings } };
  });
  const measured = { probesTotal: 20, probesPassed: 20, uptimeRatio: 1 };
  assert.deepEqual(await new HttpDirectoryTelemetrySource(url).fetchSamples(), [
    sample(wallet("good"), measured),
    sample(wallet("gone"), {
      ...measured,
      ...{ status: "suspended", probesPassed: 6, passRate: 0.3, qualityScore: 0.3, uptimeRatio: 0.3 },
    }),
    sample(wallet("new"), { ...measured, status: "pending", probesTotal: 1, probesPassed: 0, passRate: 0, qualityScore: 0 }),
    sample(wallet("fake"), {
      ...measured,
      ...{ verificationTier: "tee_e2ee", probesPassed: 19, passRate: 0.95, fingerprintFailed: true },
    }),
  ]);
  assert.deepEqual(requests, ["/v1/telemetry/quality", "starcast-points/1.0"]);
});

test("telemetry that is not what was agreed on is refused as a whole", async (t) => {
  for (const [bad, message] of [
    [{ seller_address: wallet("somebody else") }, /seller_address/],
    [{ status: "banned" }, /status/],
    [{ probes_total: -1 }, /probes_total/],
    [{ probes_passed: 21 }, /probes_passed/],
    [{ pass_rate: 1.01 }, /pass_rate/],
    [{ fingerprint_failed: "no" }, /fingerprint_failed/],
    [{ seller_id: "ab" }, /seller_id/],
  ] as const) {
    const url = await serve(t, () => ({ body: { offerings: [telemetryOf("good"), telemetryOf("bad", bad)] } }));
    await assert.rejects(new HttpDirectoryTelemetrySource(url).fetchSamples(), message);
  }
});

test("a seller that was not probed yet does not keep the others from being read", async (t) => {
  const unprobed = { status: "pending", probes_total: 0, probes_passed: 0, last_probe_at_unix: null };
  const nothing = { quality_score: null, pass_rate: null, uptime_ratio: null };
  const offerings = [telemetryOf("new", { ...unprobed, ...nothing }), telemetryOf("good")];
  const url = await serve(t, () => ({ body: { offerings } }));
  const samples = await new HttpDirectoryTelemetrySource(url).fetchSamples();
  assert.deepEqual(samples.map(({ seller }) => seller), [wallet("good")]);
});

test("falls back to the list for buyers only where there is no telemetry", async (t) => {
  const directory = async (status: number) => {
    const requests: string[] = [];
    const url = await serve(t, (request) => {
      requests.push(request.url!);
      if (request.url === "/v1/telemetry/quality") return { status };
      const offerings = [
        listed("plain"),
        listed("tee", {}, "tee_e2ee"),
        listed("detailed", { pass_rate: 0.9, uptime_ratio: 0.5, fingerprint_failed: true }),
        listed("never probed", { quality_score: null, last_probe_at_unix: null }),
      ];
      return { body: { generated_at_unix: NOON, offerings } };
    });
    return { requests, source: new HttpDirectoryTelemetrySource(url) };
  };
  const old = await directory(404);
  const measured = { qualityScore: 0.97, passRate: 0.97 };
  assert.deepEqual(await old.source.fetchSamples(), [
    sample(wallet("plain"), measured),
    sample(wallet("tee"), { ...measured, verificationTier: "tee_e2ee" }),
    sample(wallet("detailed"), { ...measured, passRate: 0.9, uptimeRatio: 0.5, fingerprintFailed: true }),
  ]);
  assert.deepEqual(old.requests, ["/v1/telemetry/quality", "/v1/offerings?limit=1000"]);

  // The list leaves out who fails, so trouble with the telemetry is no reason to believe it.
  for (const status of [500, 503, 403, 429]) {
    const broken = await directory(status);
    await assert.rejects(broken.source.fetchSamples(), new RegExp(`HTTP ${status}`));
    assert.deepEqual(broken.requests, ["/v1/telemetry/quality"]);
  }
});

test("a seller that fails, and one with the wrong model, forfeit the epoch while suspended", async (t) => {
  const url = await serve(t, () => ({
    body: {
      offerings: [
        telemetryOf("seller"),
        telemetryOf("failing", SUSPENDED),
        telemetryOf("fake", { status: "suspended", probes_passed: 19, pass_rate: 0.95, fingerprint_failed: true }),
      ],
    },
  }));
  const store = new PointsStore(tempDir(t));
  const names = ["seller", "failing", "fake"];
  const events = new MemoryEventSource(names.flatMap((name) => buyers(10).map((buyer) => channel(buyer, wallet(name)))));
  await engineFor({ store, events, telemetry: new HttpDirectoryTelemetrySource(url) }).engine.tick();
  const score = (name: string) => store.epoch("2026-W52")!.sellers.find(({ address }) => address === wallet(name))!;
  assert.equal(score("seller").forfeited, false);
  // 0.8 + 0.4 x 1.0 x 1.0, as the directory measured the uptime too.
  assert.equal(score("seller").points, 120_000);
  for (const [name, reason] of [["failing", "quality_below_minimum"], ["fake", "fingerprint_failed"]] as const) {
    assert.deepEqual(score(name).forfeit_reasons, [reason]);
    assert.equal(score(name).points, 0);
    assert.equal(score(name).quality_multiplier_ppm, 0);
  }
});

test("a seller that drops off the list for buyers counts as failing from then on", async (t) => {
  const directory = { now: NOON, offerings: [listed("seller"), listed("other")] as object[] };
  const url = await serve(t, (request) =>
    request.url === "/v1/telemetry/quality"
      ? { status: 404 }
      : { body: { generated_at_unix: directory.now, offerings: directory.offerings } },
  );
  const dir = tempDir(t);
  const collect = async () => {
    // A new store each time, as this must not depend on what is in memory.
    const store = new PointsStore(dir);
    await new Indexer(store, new MemoryEventSource(), new HttpDirectoryTelemetrySource(url)).collectTelemetry();
    return store.qualitySamples("2026-W52").filter(({ seller }) => seller === SELLER);
  };
  assert.equal((await collect()).length, 1);

  // Nobody at all says that the directory is in trouble, and not its sellers.
  directory.offerings = [];
  assert.equal((await collect()).length, 1);
  // Listed again, but not probed yet, is not gone either.
  directory.offerings = [listed("other"), listed("seller", { quality_score: null, last_probe_at_unix: null })];
  assert.equal((await collect()).length, 1);

  directory.offerings = [listed("other")];
  for (let polls = 0; polls < 12; polls++, directory.now += 300) await collect();
  const samples = await collect();
  // An hour of polls is as much as two or three failed probes.
  assert.equal(samples.length, 1 + 3);
  assert.deepEqual(samples.at(-1), {
    ...sample(SELLER, { timestampUnix: directory.now, status: "missing", passRate: 0, qualityScore: 0 }),
    serviceId: null,
  });
  assert.equal(summarizeQuality(samples).get(SELLER)!.passRatePpm, 242_500);

  // In the next epoch it has not been measured yet, so there is nothing that it could be missing from.
  directory.now = EPOCH.endUnix + 10;
  await collect();
  assert.equal(new PointsStore(dir).qualitySamples("2026-W53").length, 0);
});

test("quality samples from before the counts were kept can still be read", async (t) => {
  const dir = tempDir(t);
  new PointsStore(dir);
  const { serviceId: _, status: __, probesTotal: ___, probesPassed: ____, ...old } = sample(SELLER);
  const stored = {
    ...{ seller: old.seller, timestamp_unix: old.timestampUnix, quality_score: 1, pass_rate: 1, uptime_ratio: null },
    ...{ fingerprint_failed: false, verification_tier: "community" },
  };
  writeFileSync(join(dir, "quality", "2026-W52.json"), JSON.stringify([stored]));
  assert.deepEqual(new PointsStore(dir).qualitySamples("2026-W52"), [
    { ...old, serviceId: null, status: null, probesTotal: null, probesPassed: null },
  ]);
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
      getNetworkHealth: () => new MemoryTransferGraphSource().getNetworkHealth(),
      async getRecentUsdcTransfers() {
        calls += 1;
        if (!isUp) throw new Error("Horizon is down");
        return { transfers: [], unreadable: [], tooBusy: [] };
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
