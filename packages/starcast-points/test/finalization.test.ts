/** What has to be true before an epoch is closed for good. */

import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { Networks } from "@stellar/stellar-sdk";
import {
  MemoryEventSource,
  type MemoryEventSourceOptions,
  MemoryTelemetrySource,
  PointsEngine,
  type PointsEngineOptions,
  PointsServer,
  PointsStore,
} from "../src/index.js";
import {
  AUDIT_OPTIONS,
  EPOCH,
  type MockHorizon,
  USD,
  buyers,
  channel,
  horizonSource,
  sample,
  serveHorizon,
  tempDir,
  transfer,
  wallet,
} from "./helpers.js";

const SELLER = wallet("seller");
const BUYERS = buyers(10);
const EVENTS = BUYERS.map((buyer) => channel(buyer, SELLER));
const LATER = EPOCH.endUnix + 4_000;

/** A service that looks at the epoch after its end, with a Horizon of its own. */
async function setUp(
  t: TestContext,
  { horizon = {}, history = {}, dir = tempDir(t), networkPassphrase, ...options }: Partial<PointsEngineOptions> & {
    horizon?: Partial<MockHorizon>;
    history?: MemoryEventSourceOptions;
    dir?: string;
    networkPassphrase?: string;
  } = {},
) {
  const mock: MockHorizon = { transfers: [], calls: [], ...horizon };
  const clock = { now: LATER };
  const logs: string[] = [];
  const store = new PointsStore(dir, networkPassphrase);
  const engine = new PointsEngine({
    store,
    events: new MemoryEventSource([...EVENTS], { indexedThroughUnix: LATER, ...history }),
    transfers: horizonSource(await serveHorizon(t, mock), { maxPagesPerAccount: 3 }),
    audit: AUDIT_OPTIONS,
    now: () => clock.now,
    log: (message) => logs.push(message),
    ...options,
  });
  const state = () => {
    const record = store.epoch(EPOCH.id);
    return record && [record.status, record.finalization_blocked_reason];
  };
  const audits = () => mock.calls!.filter((path) => path.includes(`${SELLER}/payments`)).length;
  return { engine, store, mock, clock, logs, state, audits, dir };
}

test("an epoch with everything in place is finalized", async (t) => {
  const { engine, store, state, mock } = await setUp(t);
  await engine.tick();
  assert.deepEqual(state(), ["finalized", null]);
  assert.equal(store.epoch(EPOCH.id)!.summary.seller_points, 100_000);
  // Horizon was asked how far it is before its transfers were read.
  assert.equal(mock.calls![0], "/");
});

test("a Horizon of another network finalizes nothing, whatever the operator allows", async (t) => {
  const horizon = { networkPassphrase: Networks.PUBLIC };
  const { engine, state, mock, clock } = await setUp(t, { horizon, allowIncompleteFinalization: true });
  await engine.tick();
  assert.deepEqual(state(), ["provisional", "horizon_wrong_network"]);
  await assert.rejects(engine.forceFinalizeEpoch(EPOCH.id), /horizon_wrong_network/);
  mock.networkPassphrase = Networks.TESTNET;
  clock.now += 900;
  await engine.tick();
  assert.deepEqual(state(), ["finalized", null]);

  // On Mainnet it is the other way round.
  const mainnet = await setUp(t, { horizon, networkPassphrase: Networks.PUBLIC });
  await mainnet.engine.tick();
  assert.deepEqual(mainnet.state(), ["finalized", null]);
});

test("an epoch waits for a Horizon that is behind", async (t) => {
  const { engine, store, state, mock, clock, audits } = await setUp(t, {
    horizon: { latestCloseUnix: EPOCH.endUnix - 1 },
  });
  await engine.tick();
  assert.deepEqual(state(), ["provisional", "horizon_behind"]);
  await assert.rejects(engine.forceFinalizeEpoch(EPOCH.id), /horizon_behind/);

  // Each try reads all transfers again, so they are some time apart.
  const before = audits();
  clock.now += 899;
  await engine.tick();
  assert.equal(audits(), before);

  // What it had missed counts once it has caught up.
  mock.latestCloseUnix = EPOCH.endUnix;
  mock.transfers.push(transfer(BUYERS[0]!, SELLER));
  clock.now += 1;
  await engine.tick();
  assert.deepEqual(state(), ["finalized", null]);
  assert.equal(store.epoch(EPOCH.id)!.summary.excluded_pairs, 1);
});

test("an epoch waits for a Horizon that does not say how far it is", async (t) => {
  const { engine, state, logs } = await setUp(t, {
    transfers: {
      getNetworkHealth: () => Promise.reject(new Error("no answer")),
      getRecentUsdcTransfers: async () => ({ transfers: [], unreadable: [], tooBusy: [] }),
    },
  });
  await engine.tick();
  assert.deepEqual(state(), ["provisional", "horizon_unavailable"]);
  assert.ok(logs.some((message) => message.includes("no answer")));
});

test("a Horizon that has never seen the buyers and sellers finalizes nothing", async (t) => {
  const { engine, store, state, mock, clock, logs } = await setUp(t);
  // First while the epoch is running, when all is well.
  clock.now = EPOCH.endUnix;
  await engine.tick();
  assert.deepEqual(state(), ["active", null]);
  const { audit_hash } = store.epoch(EPOCH.id)!;

  mock.unknown = [SELLER, ...BUYERS];
  clock.now = LATER;
  await engine.tick();
  assert.deepEqual(state(), ["provisional", "audit_failed"]);
  assert.ok(logs.some((message) => /Auditing 2026-W52 failed: Horizon has never seen G/.test(message)));
  await assert.rejects(engine.forceFinalizeEpoch(EPOCH.id), /never seen/);
  // The last scores stay, with the audit that belongs to them.
  assert.equal(store.epoch(EPOCH.id)!.audit_hash, audit_hash);
  assert.equal(store.audit(EPOCH.id)!.auditHashHex, audit_hash);

  mock.unknown = [];
  clock.now += 60;
  await engine.tick();
  assert.deepEqual(state(), ["finalized", null]);
});

test("an epoch whose audit has never gone well is still named by the health check", async (t) => {
  const { engine, store, mock, clock } = await setUp(t, {
    horizon: { unknown: [SELLER, ...BUYERS] },
    history: { historyStartUnix: EPOCH.startUnix + 1 },
  });
  const server = new PointsServer(store, { now: () => LATER, status: () => engine.status });
  const url = await server.listen(0);
  t.after(() => server.close());
  const blocked = async () => ((await (await fetch(`${url}/v1/health`)).json()) as any).blocked_epochs;
  await engine.tick();
  // There are no scores that a reason could stand next to.
  assert.equal(store.epoch(EPOCH.id), undefined);
  const id = EPOCH.id;
  assert.deepEqual(await blocked(), [{ epoch_id: id, finalization_blocked_reason: "audit_failed" }]);

  mock.unknown = [];
  clock.now += 60;
  await engine.tick();
  assert.deepEqual(await blocked(), [{ epoch_id: id, finalization_blocked_reason: "history_incomplete" }]);
  // A failure in between is forgotten once an operator has closed the epoch.
  await engine.forceFinalizeEpoch(id);
  assert.deepEqual(await blocked(), []);
});

test("gaps in the settlements wait for an operator, without being audited over and over", async (t) => {
  const history = { historyStartUnix: EPOCH.startUnix + 1 };
  const { engine, store, state, clock, audits, dir } = await setUp(t, { history });
  await engine.tick();
  assert.deepEqual(state(), ["provisional", "history_incomplete"]);
  assert.equal(store.epoch(EPOCH.id)!.history_complete, false);
  const before = audits();
  for (let day = 0; day < 3; day++) {
    clock.now += 86_400;
    await engine.tick();
  }
  assert.equal(audits(), before);

  const record = await engine.forceFinalizeEpoch(EPOCH.id);
  assert.deepEqual(state(), ["finalized", null]);
  // It still says that something may be missing.
  assert.equal(record.history_complete, false);
  assert.deepEqual(await engine.forceFinalizeEpoch(EPOCH.id), record);
  assert.deepEqual(new PointsStore(dir).epoch(EPOCH.id), record);
});

test("a directory that measured nobody all week holds the epoch back", async (t) => {
  const telemetry = new MemoryTelemetrySource();
  const { engine, state } = await setUp(t, { telemetry });
  await engine.tick();
  assert.deepEqual(state(), ["provisional", "no_quality_samples"]);

  // One sample is enough, and without a directory there is nothing to wait for.
  const measured = await setUp(t, { telemetry: new MemoryTelemetrySource([sample(SELLER)]) });
  await measured.engine.tick();
  assert.deepEqual(measured.state(), ["finalized", null]);
});

test("--allow-incomplete-finalization closes what was held back before a restart", async (t) => {
  const blocked = { telemetry: new MemoryTelemetrySource(), history: { historyStartUnix: EPOCH.endUnix } };
  const first = await setUp(t, blocked);
  await first.engine.tick();
  assert.deepEqual(first.state(), ["provisional", "history_incomplete"]);
  const second = await setUp(t, { ...blocked, dir: first.dir, allowIncompleteFinalization: true });
  await second.engine.tick();
  assert.deepEqual(second.state(), ["finalized", null]);
});

test("an epoch that is not over cannot be forced", async (t) => {
  const { engine, clock } = await setUp(t);
  clock.now = EPOCH.endUnix;
  await assert.rejects(engine.forceFinalizeEpoch(EPOCH.id), /not over/);
  await assert.rejects(engine.forceFinalizeEpoch("2026-W54"), /ISO week/);
});

test("the API says which epoch is held back, and why", async (t) => {
  const { engine, store } = await setUp(t, { history: { historyStartUnix: EPOCH.startUnix + 1 } });
  await engine.tick();
  const server = new PointsServer(store, { now: () => LATER });
  const url = await server.listen(0);
  t.after(() => server.close());
  const get = async (path: string) => (await (await fetch(url + path)).json()) as any;
  const held = { epoch_id: EPOCH.id, finalization_blocked_reason: "history_incomplete" };
  assert.deepEqual((await get("/v1/health")).blocked_epochs, [held]);
  const listed = (await get("/v1/epochs")).epochs.find((epoch: any) => epoch.epoch_id === EPOCH.id);
  assert.equal(listed.status, "provisional");
  assert.equal(listed.finalization_blocked_reason, "history_incomplete");
  const board = await get(`/v1/epochs/${EPOCH.id}/leaderboard`);
  assert.deepEqual([board.status, board.history_complete], ["provisional", false]);
  // Its points can still change.
  const account = await get(`/v1/accounts/${SELLER}/points`);
  assert.equal(account.cumulative.seller_points, 0);
  assert.equal(account.provisional.seller_points, 100_000);
  assert.equal(account.epochs[0].history_complete, false);
});

test("busy wallets do not keep an epoch from being finalized", async (t) => {
  const market = wallet("market maker");
  const neighbour = await setUp(t, {
    horizon: { busy: [market], transfers: [transfer(market, BUYERS[0]!, { amountStroops: 100n * USD })] },
  });
  await neighbour.engine.tick();
  assert.deepEqual(neighbour.state(), ["finalized", null]);
  assert.deepEqual(neighbour.store.audit(EPOCH.id)!.report.too_busy_addresses, [market]);
  assert.equal(neighbour.store.epoch(EPOCH.id)!.summary.seller_points, 100_000);

  const flooded = BUYERS[0]!;
  const participant = await setUp(t, { horizon: { busy: [flooded] } });
  await participant.engine.tick();
  assert.deepEqual(participant.state(), ["finalized", null]);
  const { report } = participant.store.audit(EPOCH.id)!;
  assert.deepEqual(report.excluded_pairs.map(({ buyer, reason }) => [buyer, reason]), [[flooded, "transfer_history_too_busy"]]);
  const { sellers, buyers: scores } = participant.store.epoch(EPOCH.id)!;
  assert.equal(sellers[0]!.distinct_buyers, 9);
  assert.deepEqual(scores.filter(({ points }) => points === 0).map(({ address }) => address), [flooded]);
});

test("samples that arrive after an epoch is final do not change what its audit is about", async (t) => {
  const { engine, store } = await setUp(t, { telemetry: new MemoryTelemetrySource([sample(SELLER)]) });
  await engine.tick();
  store.addQualitySamples([sample(SELLER, { passRate: 0 })]);
  assert.equal(store.qualitySamples(EPOCH.id).length, 1);
});
