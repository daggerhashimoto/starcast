import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MemoryEventSource,
  MemoryTransferGraphSource,
  NOTICE,
  PointsEngine,
  PointsServer,
  type PointsServerOptions,
  PointsStore,
  type SyncStatus,
  canonicalHashHex,
  epochAt,
} from "../src/index.js";
import {
  AUDIT_OPTIONS,
  CHANNELS,
  DEPOSITS,
  EPOCH,
  USD,
  buyers,
  channel,
  contract,
  serve,
  serveRpc,
  tempDir,
  transfer,
  wallet,
} from "./helpers.js";

const [HONEST, WASHER, MALLORY] = [wallet("honest seller"), wallet("wash seller"), wallet("mallory")];
const NEXT_WEEK = EPOCH.endUnix + 4_000;

/** One finalized week with an honest and a wash-trading seller, and one channel in the week after. */
async function startServer(t: TestContext, options: PointsServerOptions = {}) {
  const events = new MemoryEventSource(
    [
      ...buyers(10).map((buyer) => channel(buyer, HONEST)),
      channel(MALLORY, WASHER),
      channel(MALLORY, HONEST, { spentStroops: 100n, protocolFeeStroops: 2n }),
      channel(buyers(1)[0]!, HONEST, { n: 1, ledgerClosedAtUnix: NEXT_WEEK - 100 }),
    ],
    { indexedThroughUnix: NEXT_WEEK },
  );
  const store = new PointsStore(tempDir(t));
  await new PointsEngine({
    store,
    events,
    transfers: new MemoryTransferGraphSource([transfer(WASHER, MALLORY, { amountStroops: 40n * USD })]),
    audit: AUDIT_OPTIONS,
    now: () => NEXT_WEEK,
  }).tick();
  const server = new PointsServer(store, { now: () => NEXT_WEEK, ...options });
  const url = await server.listen(0);
  t.after(() => server.close());
  const get = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(url + path, init);
    return { status: response.status, headers: response.headers, body: (await response.json()) as any };
  };
  return { store, url, get };
}

test("GET /v1/health", async (t) => {
  const { get } = await startServer(t);
  assert.deepEqual((await get("/v1/health")).body, {
    ok: true,
    stale: false,
    last_sync_error: null,
    indexer_cursor: "13",
    indexed_through_unix: NEXT_WEEK,
    indexed_events: 13,
    finalized_epochs: 1,
    blocked_epochs: [],
  });
});

test("the service says when its index is old", async (t) => {
  const clock = { now: NEXT_WEEK };
  const sync: SyncStatus = { hasTried: true, lastSyncError: null, consecutiveSyncErrors: 0, failedAudits: [] };
  const { get } = await startServer(t, { now: () => clock.now, status: () => sync, maxStaleSec: 300 });
  const health = async () => {
    const { status, body } = await get("/v1/health");
    // Still an answer, with all that there is to know.
    assert.equal(status, 200);
    assert.equal(body.indexed_through_unix, NEXT_WEEK);
    return [body.ok, body.stale, body.last_sync_error];
  };
  assert.deepEqual(await health(), [true, false, null]);
  clock.now += 300;
  assert.deepEqual(await health(), [true, false, null]);
  clock.now += 1;
  assert.deepEqual(await health(), [false, true, null]);

  // One failed try is no news, but a few in a row are, however new the index still is.
  clock.now = NEXT_WEEK;
  sync.lastSyncError = "Request to https://rpc.example.com/v1/secret-key?x=1 failed";
  sync.consecutiveSyncErrors = 1;
  const shown = "Request to <url> failed";
  assert.deepEqual(await health(), [true, false, shown]);
  sync.consecutiveSyncErrors = 3;
  assert.deepEqual(await health(), [false, true, shown]);
});

test("GET /v1/ready answers 503 while the index is stale, and GET /v1/health always 200", async (t) => {
  const clock = { now: NEXT_WEEK };
  const sync: SyncStatus = { hasTried: true, lastSyncError: null, consecutiveSyncErrors: 0, failedAudits: [] };
  const origin = "https://app.example.com";
  const { get } = await startServer(t, {
    ...{ now: () => clock.now, status: () => sync, maxStaleSec: 300, corsOrigins: [origin] },
  });
  const both = async () => {
    const [ready, health] = [await get("/v1/ready", { headers: { origin } }), await get("/v1/health")];
    assert.equal(health.status, 200);
    assert.deepEqual(ready.body, health.body);
    assert.equal(ready.headers.get("access-control-allow-origin"), origin);
    assert.match(ready.headers.get("content-type")!, /json/);
    return [ready.status, ready.body.stale];
  };
  assert.deepEqual(await both(), [200, false]);
  clock.now += 301;
  assert.deepEqual(await both(), [503, true]);
  clock.now = NEXT_WEEK;
  sync.consecutiveSyncErrors = 3;
  assert.deepEqual(await both(), [503, true]);
  sync.consecutiveSyncErrors = 0;
  assert.deepEqual(await both(), [200, false]);
  assert.equal((await get("/v1/ready", { method: "POST" })).status, 405);
});

test("a service that has just started gets time to catch up, but not forever", async (t) => {
  const clock = { now: NEXT_WEEK + 86_400 };
  const sync: SyncStatus = { hasTried: false, lastSyncError: null, consecutiveSyncErrors: 0, failedAudits: [] };
  const { get } = await startServer(t, { now: () => clock.now, status: () => sync });
  const isOk = async () => (await get("/v1/health")).body.ok;
  assert.equal(await isOk(), true);
  clock.now += 601;
  assert.equal(await isOk(), false);
  clock.now -= 601;
  sync.hasTried = true;
  assert.equal(await isOk(), false);
});

test("the engine counts how often the events could not be read", async (t) => {
  let isUp = false;
  const events = new MemoryEventSource();
  const engine = new PointsEngine({
    store: new PointsStore(tempDir(t)),
    events: {
      contractId: CHANNELS,
      fetchEvents: (cursor) => (isUp ? events.fetchEvents(cursor) : Promise.reject(new Error("no answer"))),
    },
    transfers: new MemoryTransferGraphSource(),
    audit: AUDIT_OPTIONS,
    now: () => NEXT_WEEK,
  });
  assert.deepEqual(engine.status, { hasTried: false, lastSyncError: null, consecutiveSyncErrors: 0, failedAudits: [] });
  await engine.tick();
  await engine.tick();
  assert.deepEqual(engine.status, { hasTried: true, lastSyncError: "no answer", consecutiveSyncErrors: 2, failedAudits: [] });
  isUp = true;
  await engine.tick();
  assert.deepEqual(engine.status, { hasTried: true, lastSyncError: null, consecutiveSyncErrors: 0, failedAudits: [] });
});

test("GET /v1/epochs lists finished and running epochs, newest first", async (t) => {
  const { get, store } = await startServer(t);
  const { body } = await get("/v1/epochs");
  assert.equal(body.notice, NOTICE);
  assert.deepEqual(
    body.epochs.map((epoch: any) => [epoch.epoch_id, epoch.status]),
    [["2026-W53", "active"], ["2026-W52", "finalized"]],
  );
  const finished = body.epochs[1];
  assert.equal(finished.audit_hash, store.audit("2026-W52")!.auditHashHex);
  assert.equal(finished.start_unix, EPOCH.startUnix);
  assert.equal(finished.summary.channels, 12);
  assert.equal(finished.summary.excluded_channels, 2);
  assert.equal(finished.summary.seller_points, 100_000);
  assert.equal(finished.sellers, undefined);
});

test("GET /v1/epochs/:epochId/leaderboard ranks accounts with points", async (t) => {
  const { get } = await startServer(t);
  const sellers = (await get("/v1/epochs/2026-W52/leaderboard?role=seller")).body;
  assert.equal(sellers.notice, NOTICE);
  assert.equal(sellers.status, "finalized");
  assert.equal(sellers.history_complete, true);
  assert.match(sellers.audit_hash, /^[0-9a-f]{64}$/);
  assert.equal(sellers.total, 1);
  assert.deepEqual(
    sellers.entries.map(({ rank, address, points }: any) => ({ rank, address, points })),
    [{ rank: 1, address: HONEST, points: 100_000 }],
  );
  assert.deepEqual((await get("/v1/epochs/2026-W52/leaderboard")).body, sellers);

  const top = (await get("/v1/epochs/2026-W52/leaderboard?role=buyer&limit=3")).body;
  assert.equal(top.total, 10);
  assert.deepEqual(top.entries.map((entry: any) => entry.address), buyers(10).sort().slice(0, 3));
  assert.deepEqual(top.entries.map((entry: any) => entry.rank), [1, 2, 3]);
});

test("GET /v1/epochs/:epochId/audit can be verified by anyone", async (t) => {
  const { get } = await startServer(t);
  const { body } = await get("/v1/epochs/2026-W52/audit");
  assert.equal(body.notice, NOTICE);
  assert.equal(canonicalHashHex(body.report), body.audit_hash);
  assert.deepEqual(
    body.report.forfeited_sellers.map((entry: any) => [entry.seller, entry.reason]),
    [[WASHER, "circular_wash_loop"]],
  );
});

test("GET /v1/accounts/:address/points", async (t) => {
  const { get } = await startServer(t);
  const honest = (await get(`/v1/accounts/${HONEST}/points`)).body;
  assert.equal(honest.notice, NOTICE);
  assert.deepEqual(honest.cumulative, { seller_points: 100_000, buyer_points: 0 });
  // One buyer: 10_000 x 15% x 0.2.
  assert.deepEqual(honest.provisional, { seller_points: 300, buyer_points: 0 });
  assert.deepEqual(honest.epochs.map((epoch: any) => epoch.epoch_id), ["2026-W53", "2026-W52"]);
  assert.deepEqual(honest.epochs.map((epoch: any) => epoch.history_complete), [true, true]);
  assert.deepEqual(honest.epochs[1].flags, [
    { role: "seller", reason: "micro_channel_spam", effect: "excluded", counterparty: MALLORY, channels: 1 },
  ]);

  const washer = (await get(`/v1/accounts/${WASHER}/points`)).body;
  assert.deepEqual(washer.cumulative, { seller_points: 0, buyer_points: 0 });
  assert.equal(washer.epochs[0].seller.forfeited, true);
  assert.deepEqual(washer.epochs[0].flags, [
    { role: "seller", reason: "circular_wash_loop", effect: "forfeited", counterparty: null, channels: null },
    { role: "seller", reason: "circular_wash_loop", effect: "excluded", counterparty: MALLORY, channels: 1 },
  ]);

  const mallory = (await get(`/v1/accounts/${MALLORY}/points`)).body;
  assert.deepEqual(mallory.cumulative, { seller_points: 0, buyer_points: 0 });
  assert.deepEqual(mallory.epochs[0].flags.map((flag: any) => `${flag.role} ${flag.reason}`).sort(), [
    "buyer circular_wash_loop",
    "buyer micro_channel_spam",
  ]);

  const stranger = await get(`/v1/accounts/${wallet("stranger")}/points`);
  assert.equal(stranger.status, 200);
  assert.deepEqual(stranger.body.epochs, []);
  assert.deepEqual(stranger.body.cumulative, { seller_points: 0, buyer_points: 0 });
});

test("bad requests get a 400, unknown things a 404, and writes a 405", async (t) => {
  const { get } = await startServer(t);
  const board = "/v1/epochs/2026-W52/leaderboard";
  const cases: [string, number, string][] = [
    [`${board}?role=admin`, 400, "invalid_request"],
    [`${board}?role=`, 400, "invalid_request"],
    ...["0", "-1", "1001", "1.5", "ten", "", "1e2", "0x10"].map(
      (limit): [string, number, string] => [`${board}?limit=${limit}`, 400, "invalid_request"],
    ),
    ["/v1/epochs/2026-W54/leaderboard", 400, "invalid_request"],
    ["/v1/epochs/latest/audit", 400, "invalid_request"],
    ["/v1/epochs/..%2F..%2Fcursor/audit", 400, "invalid_request"],
    ["/v1/epochs/%/audit", 400, "invalid_request"],
    ["/v1/accounts/alice/points", 400, "invalid_request"],
    [`/v1/accounts/${HONEST.slice(0, -1)}A/points`, 400, "invalid_request"],
    ["/v1/epochs/2025-W01/leaderboard", 404, "epoch_not_found"],
    ["/v1/epochs/2025-W01/audit", 404, "epoch_not_found"],
    ["/v1/epochs/2026-W52", 404, "not_found"],
    [`/v1/accounts/${HONEST}`, 404, "not_found"],
    ["/", 404, "not_found"],
    ["//", 404, "not_found"],
    ["/v2/health", 404, "not_found"],
  ];
  for (const [path, status, code] of cases) {
    const reply = await get(path);
    assert.deepEqual([reply.status, reply.body.error.code], [status, code], path);
    assert.equal(reply.headers.get("content-type"), "application/json");
  }
  for (const method of ["POST", "PUT", "DELETE"]) {
    const reply = await get("/v1/epochs", { method });
    assert.equal(reply.status, 405);
    assert.equal(reply.headers.get("allow"), "GET");
  }
});

test("a broken connection does not stop the server", async (t) => {
  const { url, get } = await startServer(t);
  const port = Number(new URL(url).port);
  const garbage = connect(port, "127.0.0.1");
  garbage.write("this is not HTTP\r\n\r\n");
  const [reply] = await once(garbage, "data");
  assert.match(String(reply), /^HTTP\/1\.1 400 /);
  garbage.destroy();

  const rude = connect(port, "127.0.0.1");
  await once(rude, "connect");
  rude.write("GET /v1/epochs HTTP/1.1\r\nHost: x\r\n\r\n");
  rude.resetAndDestroy();
  assert.equal((await get("/v1/health")).status, 200);
});

// --- Command line ----------------------------------------------------------------

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function runCli(t: TestContext, args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => child.kill("SIGKILL"));
  const output = { text: "" };
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output.text += chunk));
  return { child, output };
}

test("starcast-points indexes, audits and serves, and stops on SIGTERM", async (t) => {
  const now = Math.floor(Date.now() / 1_000);
  const seller = wallet("seller");
  const [exchange, alice, bob] = [wallet("exchange"), wallet("alice"), wallet("bob")];
  const [oldChannels, oldDeposits] = [contract("starcast-channels v2.0"), contract("starcast-deposits v2.0")];
  const rpcUrl = await serveRpc(t, {
    oldestLedger: 1,
    latestLedger: 9_000,
    latestCloseUnix: now,
    events: [channel(alice, seller, { ledger: 5_000, ledgerClosedAtUnix: now })],
    others: { [oldChannels]: [channel(bob, seller, { ledger: 4_000, ledgerClosedAtUnix: now })] },
    calls: [],
  });
  const usdc = { asset_code: "USDC", asset_issuer: wallet("issuer"), amount: "5.0000000" };
  const horizonUrl = await serve(t, (request) => {
    const account = request.url!.split("/")[2]!;
    const records = [exchange, oldDeposits].map((from, i) => ({
      ...{ from, to: account, ...usdc, type: "payment", transaction_hash: "ab", id: String(i), paging_token: String(i) },
      created_at: new Date(now * 1_000).toISOString(),
    }));
    return { body: { _embedded: { records } } };
  });
  const directoryUrl = await serve(t, () => ({ body: { offerings: [] } }));
  const dir = tempDir(t);
  const allowlist = join(dir, "exchanges.txt");
  writeFileSync(allowlist, `# Exchanges\n\n${exchange}  # hot wallet\n`);

  const { child, output } = runCli(t, [
    ...["--channels-contract", oldChannels, "--start-ledger", "3000", "--deposits-contract", oldDeposits],
    ...["--channels-contract", CHANNELS, "--start-ledger", "4500", "--deposits-contract", DEPOSITS, "--port", "0"],
    ...["--rpc-url", rpcUrl, "--horizon-url", horizonUrl, "--directory-url", directoryUrl],
    ...["--usdc-asset", `USDC:${wallet("issuer")}`, "--exchange-allowlist", allowlist],
    ...["--data-dir", join(dir, "state"), "--poll-interval-sec", "1"],
  ]);
  const until = async <T>(check: () => T | undefined | false | Promise<T | undefined | false>): Promise<T> => {
    for (let i = 0; i < 200; i++) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Gave up waiting. Output:\n${output.text}`);
  };
  const url = await until(() => /Listening on (\S+)/.exec(output.text)?.[1]);
  const board = await until(async () => {
    const response = await fetch(`${url}/v1/epochs/${epochAt(now).id}/leaderboard?role=buyer`);
    return response.ok && ((await response.json()) as any);
  });
  // The exchange and the old deposits contract paid both sides, and both are known.
  assert.deepEqual(
    board.entries.map((entry: any) => [entry.address, entry.points]),
    [alice, bob].sort().map((address) => [address, 10_000]),
  );
  assert.equal(board.history_complete, true);
  const health = (await (await fetch(`${url}/v1/health`)).json()) as any;
  assert.deepEqual([health.ok, health.stale, health.last_sync_error], [true, false, null]);

  child.kill("SIGTERM");
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.doesNotMatch(output.text, /failed/);
});

test("starcast-points exits with an error when its rounds stop", async (t) => {
  const url = await serve(t, () => null);
  const { child, output } = runCli(t, [
    ...["--channels-contract", CHANNELS, "--deposits-contract", DEPOSITS, "--port", "0", "--data-dir", tempDir(t)],
    ...["--rpc-url", url, "--horizon-url", url, "--stall-exit-sec", "1"],
  ]);
  assert.deepEqual(await once(child, "exit"), [1, null]);
  assert.match(output.text, /FATAL: no round has ended for 1 s/);
});

test("starcast-points gives up on a round and starts another", async (t) => {
  let calls = 0;
  const url = await serve(t, () => {
    calls += 1;
    return null;
  });
  const { child, output } = runCli(t, [
    ...["--channels-contract", CHANNELS, "--deposits-contract", DEPOSITS, "--port", "0", "--data-dir", tempDir(t)],
    ...["--rpc-url", url, "--horizon-url", url, "--round-timeout-sec", "1", "--poll-interval-sec", "1"],
  ]);
  while (calls < 2) await new Promise((resolve) => setTimeout(resolve, 50));
  child.kill("SIGTERM");
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.match(output.text, /The round: timeout after 1 s/);
  assert.doesNotMatch(output.text, /FATAL/);
});

test("starcast-points does not start on the data of another network or contract", async (t) => {
  const now = Math.floor(Date.now() / 1_000);
  const rpcUrl = await serveRpc(t, { oldestLedger: 1, latestLedger: 9_000, latestCloseUnix: now, events: [], calls: [] });
  const page = { events: [channel(wallet("alice"), HONEST, { ledgerClosedAtUnix: now - 1_000 })], cursor: "1", caughtUp: true };
  const used = tempDir(t);
  const wrongNetwork = tempDir(t);
  // Concurrent CLI starts must not contend for the same exclusive state owner in a diagnostic test.
  for (const dir of [used, wrongNetwork]) {
    new PointsStore(dir).commitPage(contract("other"), { ...page, indexedThroughUnix: now - 900, historyStartUnix: 0 });
  }
  const legacy = tempDir(t);
  new PointsStore(legacy).commitPage("any", { ...page, indexedThroughUnix: now - 900, historyStartUnix: 0 });
  const cursor = { cursor: "1", indexed_through_unix: now - 900, history_start_unix: 0 };
  writeFileSync(join(legacy, "cursor.json"), JSON.stringify(cursor));

  const contracts = ["--channels-contract", CHANNELS, "--deposits-contract", DEPOSITS];
  const services = ["--rpc-url", rpcUrl, "--horizon-url", "http://127.0.0.1:1", "--port", "0"];
  const mainnet = ["--network-passphrase", "Public Global Stellar Network ; September 2015"];
  const runs = [
    [["--data-dir", used], /holds settlements of the channels contract C/],
    [["--data-dir", wrongNetwork, ...mainnet, "--usdc-asset", `USDC:${wallet("issuer")}`], /for the network "Test SDF Network/],
    [["--data-dir", legacy], /did not make/],
  ] as const;
  await Promise.all(
    runs.map(async ([args, message]) => {
      const { child, output } = runCli(t, [...contracts, ...services, ...args]);
      assert.deepEqual(await once(child, "close"), [1, null], output.text);
      assert.match(output.text, message);
    }),
  );
});

test("starcast-points explains bad options", async (t) => {
  const contracts = ["--channels-contract", CHANNELS, "--deposits-contract", DEPOSITS];
  const mainnet = ["--network-passphrase", "Public Global Stellar Network ; September 2015"];
  const urls = ["--rpc-url", "https://rpc.example.com", "--horizon-url", "https://horizon.example.com"];
  const cases = [
    [[], /--channels-contract/],
    [["--channels-contract", CHANNELS], /--deposits-contract/],
    [[...contracts, "--port", "70000"], /--port/],
    [[...contracts, "--poll-interval-sec", "0"], /--poll-interval-sec/],
    [[...contracts, "--rpc-url", "http://example.com"], /https/],
    [[...contracts, "--usdc-asset", "USDC"], /--usdc-asset/],
    [[...contracts, "--exchange-allowlist", "/does/not/exist"], /does\/not\/exist/],
    [[...contracts, "--channels-contract", CHANNELS], /twice/],
    [[...contracts, "--channels-contract", contract("other"), "--start-ledger", "5"], /one --start-ledger for each/],
    [[...contracts, "--min-link-share-bps", "10001"], /--min-link-share-bps/],
    // Testnet's defaults would be wrong there.
    [[...contracts, ...mainnet], /--rpc-url is required/],
    [[...contracts, ...mainnet, ...urls], /--usdc-asset is required/],
  ] as const;
  await Promise.all(
    cases.map(async ([args, message]) => {
      const { child, output } = runCli(t, ["--data-dir", tempDir(t), ...args]);
      assert.deepEqual(await once(child, "close"), [1, null], output.text);
      assert.match(output.text, message);
    }),
  );
});
