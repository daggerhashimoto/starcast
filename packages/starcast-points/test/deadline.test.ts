import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import {
  type DirectoryTelemetrySource,
  DeadlineError,
  type EventPage,
  type EventSource,
  HttpDirectoryTelemetrySource,
  MemoryEventSource,
  MemoryTelemetrySource,
  MemoryTransferGraphSource,
  PointsEngine,
  type PointsEngineOptions,
  PointsStore,
  SorobanEventSource,
  StallWatchdog,
  type TransferGraphSource,
  epochAt,
  fetchJson,
  stallLimitSec,
  within,
} from "../src/index.js";
import { AUDIT_OPTIONS, CHANNELS, EPOCH, NOON, buyers, channel, horizonSource, sample, serve, tempDir, wallet } from "./helpers.js";

const SELLER = wallet("seller");
const EVENTS = buyers(10).map((buyer, n) => channel(buyer, SELLER, { n }));

/** What a call looks like that takes no notice of its signal and never comes back. */
const never = <T>() => new Promise<T>(() => {});
const isDeadline = (what: RegExp) => (err: unknown) => err instanceof DeadlineError && what.test(err.message);
const timers = () => process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

// --- within ------------------------------------------------------------------

test("within hands on what comes in time, and leaves no timer behind", async () => {
  const before = timers();
  const outer = new AbortController();
  const options = { ms: 60_000, what: "It", signal: outer.signal };
  assert.equal(await within(async () => 7, options), 7);
  await assert.rejects(within(() => Promise.reject(new Error("no")), options), /^Error: no$/);
  await assert.rejects(
    within(() => {
      throw new Error("at once");
    }, options),
    /at once/,
  );
  assert.equal(timers(), before);
});

test("within gives up on what ignores its signal", async () => {
  const before = timers();
  let given: AbortSignal | undefined;
  const start = (signal: AbortSignal) => {
    given = signal;
    return never();
  };
  await assert.rejects(within(start, { ms: 20, what: "Horizon" }), isDeadline(/^Horizon: timeout after 0\.02 s$/));
  assert.ok(isDeadline(/Horizon/)(given!.reason));
  assert.equal(timers(), before);
});

test("within ends with the signal around it", async () => {
  const outer = new AbortController();
  const waiting = within(never, { ms: 60_000, what: "It", signal: outer.signal });
  outer.abort(new Error("the round is over"));
  await assert.rejects(waiting, /the round is over/);
  let started = false;
  const late = within(async () => (started = true), { ms: 60_000, what: "It", signal: outer.signal });
  await assert.rejects(late, /the round is over/);
  assert.equal(started, false);
});

// --- Requests ----------------------------------------------------------------

test("a request is given up on wherever it hangs, even if fetch ignores its signal", async (t) => {
  const real = globalThis.fetch;
  t.after(() => (globalThis.fetch = real));
  const reply = (fields: object) => ({ ok: true, status: 200, headers: new Headers(), ...fields }) as unknown as Response;
  const stubs: Record<string, typeof fetch> = {
    "no reply": () => never(),
    "no end of the body": async () => reply({ json: () => never() }),
    "an error whose body cannot be let go": async () => reply({ ok: false, status: 503, body: { cancel: () => never() } }),
  };
  for (const [name, stub] of Object.entries(stubs)) {
    globalThis.fetch = stub;
    await assert.rejects(fetchJson("https://horizon.example.com/x?key=1", 20), isDeadline(/^Request to horizon\.example\.com: timeout/), name);
  }
});

test("a body that stops halfway is given up on", async (t) => {
  const server = createServer((_request, response) => void response.writeHead(200).write('{"a":'));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  await assert.rejects(fetchJson(url, 100), isDeadline(/timeout/));
});

test("the RPC, Horizon and the directory are each held to our deadline, not only to that of a library", async (t) => {
  const url = await serve(t, () => null);
  const rpcSource = new SorobanEventSource({ rpcUrl: url, channelsContractId: CHANNELS, timeoutMs: 50 });
  await assert.rejects(rpcSource.fetchEvents(null), isDeadline(/^Soroban RPC getHealth/));
  await assert.rejects(rpcSource.fetchEvents("4294967296-0"), isDeadline(/^Soroban RPC getHealth/));
  await assert.rejects(horizonSource(url, { timeoutMs: 50 }).getNetworkHealth(), isDeadline(/^Request to 127/));
  await assert.rejects(new HttpDirectoryTelemetrySource(url, 50).fetchSamples(), isDeadline(/^Request to 127/));
});

test("Horizon is not asked again once the round is over", async (t) => {
  const outer = new AbortController();
  let requests = 0;
  const url = await serve(t, () => {
    requests += 1;
    // During the wait before the second try, which would last a minute.
    setTimeout(() => outer.abort(new Error("the round is over")), 50);
    return { status: 503 };
  });
  const source = horizonSource(url, { attempts: 4, retryDelayMs: 60_000 });
  const startedAt = Date.now();
  await assert.rejects(source.getNetworkHealth(outer.signal));
  assert.ok(Date.now() - startedAt < 5_000);
  assert.equal(requests, 1);
});

// --- Rounds ------------------------------------------------------------------

/** An engine an hour and a bit after the epoch, whose sources hang for as long as `hangs` names them. */
function engineThatHangs(t: TestContext, options: Partial<PointsEngineOptions> = {}) {
  const clock = { now: EPOCH.endUnix + 4_000 };
  const hangs = new Set<"rpc" | "horizon" | "directory">();
  const late: ((page: EventPage) => void)[] = [];
  const rpc = new MemoryEventSource(EVENTS, { contractId: CHANNELS, indexedThroughUnix: clock.now });
  const horizon: TransferGraphSource = new MemoryTransferGraphSource();
  const directory = new MemoryTelemetrySource([sample(SELLER, { timestampUnix: NOON })]);
  const events: EventSource = {
    contractId: CHANNELS,
    fetchEvents: (cursor) =>
      hangs.has("rpc") ? new Promise((resolve) => late.push(resolve)) : rpc.fetchEvents(cursor),
  };
  const transfers: TransferGraphSource = {
    getNetworkHealth: () => (hangs.has("horizon") ? never() : horizon.getNetworkHealth()),
    getRecentUsdcTransfers: (...args) => (hangs.has("horizon") ? never() : horizon.getRecentUsdcTransfers(...args)),
  };
  const telemetry: DirectoryTelemetrySource = {
    fetchSamples: () => (hangs.has("directory") ? never() : directory.fetchSamples()),
  };
  const store = new PointsStore(tempDir(t));
  const logs: string[] = [];
  const engine = new PointsEngine({
    ...{ store, events, transfers, telemetry, audit: AUDIT_OPTIONS, now: () => clock.now },
    log: (message) => logs.push(message),
    ...options,
  });
  return { clock, engine, hangs, late, logs, rpc, store };
}

test("a round goes on past a source that never answers, and a later round makes up for it", async (t) => {
  const { clock, engine, hangs, logs, store } = engineThatHangs(t, { callTimeoutMs: 20, roundTimeoutMs: 300 });
  for (const name of ["rpc", "horizon", "directory"] as const) hangs.add(name);
  await engine.tick();
  await engine.tick();
  assert.equal(engine.status.consecutiveSyncErrors, 2);
  assert.match(engine.status.lastSyncError!, /^Soroban RPC: timeout/);
  assert.ok(logs.some((line) => /^Reading the directory failed: The directory: timeout/.test(line)));

  hangs.delete("rpc");
  hangs.delete("directory");
  clock.now += 60;
  await engine.tick();
  assert.equal(engine.status.lastSyncError, null);
  assert.equal(store.eventCount, EVENTS.length);
  assert.equal(store.qualitySamples(EPOCH.id).length, 1);
  assert.ok(logs.some((line) => /^Asking Horizon how far it is failed: Horizon: timeout/.test(line)));
  // Reading the transfers is a job for as long as the round, so that is what ended here.
  assert.ok(logs.some((line) => /^The round: timeout after 0\.3 s/.test(line)));
  // The running epoch failed in the rounds before, and this one had no time left for it.
  assert.deepEqual([...engine.status.failedAudits].sort(), [EPOCH.id, epochAt(clock.now).id]);

  hangs.clear();
  clock.now += 60;
  await engine.tick();
  assert.equal(store.epoch(EPOCH.id)?.status, "finalized");
  assert.deepEqual(engine.status.failedAudits, []);
});

test("a round that takes too long is given up on, and nothing of it is written later", async (t) => {
  const { engine, hangs, late, logs, rpc, store } = engineThatHangs(t, { callTimeoutMs: 60_000, roundTimeoutMs: 50 });
  hangs.add("rpc");
  await engine.tick();
  assert.deepEqual(logs, [
    "The round: timeout after 0.05 s. The next one goes on from here",
    "Reading events failed: The round: timeout after 0.05 s",
  ]);
  // Known by the time the next round starts, and by the health check.
  assert.equal(engine.status.hasTried, true);
  assert.equal(engine.status.consecutiveSyncErrors, 1);
  assert.equal(store.qualitySamples(EPOCH.id).length, 0);

  // The answer comes after all, to a round that is over.
  late[0]!(await rpc.fetchEvents(null));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(store.eventCount, 0);

  hangs.clear();
  await engine.tick();
  assert.equal(store.eventCount, EVENTS.length);
  assert.equal(engine.status.consecutiveSyncErrors, 0);
});

// --- Watchdog ----------------------------------------------------------------

function watched(limitSec: number) {
  const clock = { ms: 5_000 };
  const exits: number[] = [];
  const logs: string[] = [];
  const watchdog = new StallWatchdog({
    ...{ limitSec, now: () => clock.ms },
    exit: (code) => exits.push(code),
    log: (message) => logs.push(message),
  });
  return { clock, exits, logs, watchdog };
}

test("the watchdog fires when no round ends for longer than the limit", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const { clock, exits, logs, watchdog } = watched(300);
  const pass = (sec: number) => {
    for (let i = 0; i < sec; i++) {
      clock.ms += 1_000;
      t.mock.timers.tick(1_000);
    }
  };
  watchdog.start();
  // Rounds that end, well or not, keep it quiet for as long as it takes.
  for (let round = 0; round < 10; round++) {
    pass(290);
    watchdog.roundDone();
  }
  pass(300);
  assert.deepEqual(exits, []);
  pass(30);
  assert.deepEqual(exits, [1]);
  assert.match(logs[0]!, /^FATAL: no round has ended for 3\d\d s \(limit 300 s\)/);
  // Once is enough, should the exit take a moment.
  pass(600);
  assert.equal(exits.length, 1);
});

test("the watchdog also fires if the very first round never ends, and not once stopped", (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const [stuck, stopped] = [watched(300), watched(300)];
  for (const { watchdog, clock } of [stuck, stopped]) {
    watchdog.start();
    clock.ms += 301_000;
  }
  stopped.watchdog.stop();
  t.mock.timers.tick(30_000);
  assert.deepEqual(stuck.exits, [1]);
  assert.deepEqual(stopped.exits, []);
});

test("with real rounds, the watchdog fires for one that hangs and not for ones that fail", async (t) => {
  const { engine, hangs } = engineThatHangs(t, { callTimeoutMs: 10, roundTimeoutMs: 20 });
  const { clock, exits, watchdog } = watched(300);
  watchdog.start();
  t.after(() => watchdog.stop());
  hangs.add("rpc");
  for (let round = 0; round < 3; round++) {
    clock.ms += 299_000;
    await engine.tick();
    watchdog.roundDone();
    watchdog.check();
  }
  assert.deepEqual(exits, []);
  // As if the deadline of the round had failed too, so that it never ends.
  clock.ms += 301_000;
  watchdog.check();
  assert.deepEqual(exits, [1]);
});

test("the limit leaves room for the pause between rounds and for their deadline", () => {
  assert.equal(stallLimitSec({ maxStaleSec: 600, pollSec: 10, roundTimeoutSec: 180 }), 1_200);
  assert.equal(stallLimitSec({ maxStaleSec: 60, pollSec: 10, roundTimeoutSec: 30 }), 300);
  assert.equal(stallLimitSec({ maxStaleSec: 60, pollSec: 3_600, roundTimeoutSec: 180 }), 3_960);
});
