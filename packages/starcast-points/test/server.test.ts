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
  PointsStore,
  canonicalHashHex,
  epochAt,
} from "../src/index.js";
import {
  AUDIT_OPTIONS,
  CHANNELS,
  DEPOSITS,
  EPOCH,
  buyers,
  channel,
  serve,
  serveRpc,
  tempDir,
  transfer,
  wallet,
} from "./helpers.js";

const [HONEST, WASHER, MALLORY] = [wallet("honest seller"), wallet("wash seller"), wallet("mallory")];
const NEXT_WEEK = EPOCH.endUnix + 4_000;

/** One finalized week with an honest and a wash-trading seller, and one channel in the week after. */
async function startServer(t: TestContext) {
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
    transfers: new MemoryTransferGraphSource([transfer(WASHER, MALLORY)]),
    audit: AUDIT_OPTIONS,
    now: () => NEXT_WEEK,
  }).tick();
  const server = new PointsServer(store);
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
    indexer_cursor: "13",
    indexed_through_unix: NEXT_WEEK,
    indexed_events: 13,
    finalized_epochs: 1,
  });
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
  const [exchange, alice] = [wallet("exchange"), wallet("alice")];
  const rpcUrl = await serveRpc(t, {
    oldestLedger: 1,
    latestLedger: 9_000,
    latestCloseUnix: now,
    events: [channel(alice, seller, { ledger: 5_000, ledgerClosedAtUnix: now })],
    calls: [],
  });
  const usdc = { asset_code: "USDC", asset_issuer: wallet("issuer"), amount: "5.0000000" };
  const horizonUrl = await serve(t, (request) => {
    const account = request.url!.split("/")[2]!;
    const paid = { from: exchange, to: account, ...usdc, type: "payment" };
    const record = { ...paid, created_at: new Date(now * 1_000).toISOString(), transaction_hash: "ab", paging_token: "1" };
    return { body: { _embedded: { records: [record] } } };
  });
  const directoryUrl = await serve(t, () => ({ body: { offerings: [] } }));
  const dir = tempDir(t);
  const allowlist = join(dir, "exchanges.txt");
  writeFileSync(allowlist, `# Exchanges\n\n${exchange}  # hot wallet\n`);

  const { child, output } = runCli(t, [
    ...["--channels-contract", CHANNELS, "--deposits-contract", DEPOSITS, "--port", "0"],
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
  // The exchange paid both sides, and is on the allowlist.
  assert.deepEqual(board.entries.map((entry: any) => [entry.address, entry.points]), [[alice, 10_000]]);

  child.kill("SIGTERM");
  assert.deepEqual(await once(child, "exit"), [0, null]);
  assert.doesNotMatch(output.text, /failed/);
});

test("starcast-points explains bad options", async (t) => {
  const contracts = ["--channels-contract", CHANNELS, "--deposits-contract", DEPOSITS];
  for (const [args, message] of [
    [[], /--channels-contract/],
    [["--channels-contract", CHANNELS], /--deposits-contract/],
    [[...contracts, "--port", "70000"], /--port/],
    [[...contracts, "--poll-interval-sec", "0"], /--poll-interval-sec/],
    [[...contracts, "--rpc-url", "http://example.com"], /https/],
    [[...contracts, "--usdc-asset", "USDC"], /--usdc-asset/],
    [[...contracts, "--exchange-allowlist", "/does/not/exist"], /does\/not\/exist/],
  ] as const) {
    const { child, output } = runCli(t, ["--data-dir", tempDir(t), ...args]);
    assert.deepEqual(await once(child, "close"), [1, null], output.text);
    assert.match(output.text, message);
  }
});
