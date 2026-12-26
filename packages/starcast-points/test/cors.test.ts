import assert from "node:assert/strict";
import { type TestContext, test } from "node:test";
import { PointsServer, PointsStore, readCorsOrigins } from "../src/index.js";
import { tempDir, wallet } from "./helpers.js";

const APP = "https://app.0ai.run";
const EVIL = "https://evil.example";

const CORS_HEADERS = {
  "access-control-allow-origin": APP,
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, accept, x-starcast-auth, x-starcast-reserve, x-starcast-topup, x-starcast-voucher, x-starcast-e2ee",
  "access-control-expose-headers": "content-type, retry-after, x-starcast-e2ee",
  "access-control-max-age": "600",
  vary: "Origin",
};

function assertCors(response: Response, what: string): void {
  const found = Object.keys(CORS_HEADERS).map((name) => [name, response.headers.get(name)]);
  assert.deepEqual(Object.fromEntries(found), CORS_HEADERS, what);
}

function assertNoCors(response: Response, vary: string | null, what: string): void {
  const names = [...response.headers.keys()].filter((name) => name.startsWith("access-control-"));
  assert.deepEqual(names, [], what);
  assert.equal(response.headers.get("vary"), vary, what);
}

async function start(t: TestContext, corsOrigins?: string[]): Promise<string> {
  const server = new PointsServer(new PointsStore(tempDir(t)), corsOrigins ? { corsOrigins } : {});
  const url = await server.listen(0);
  t.after(() => server.close());
  return url;
}

const from = (origin: string, method = "GET"): RequestInit => ({ method, headers: { origin } });

test("a preflight is answered for allowed origins only", async (t) => {
  const url = await start(t, [APP, "http://localhost:5173"]);
  const allowed = await fetch(`${url}/v1/epochs`, from(APP, "OPTIONS"));
  assert.equal(allowed.status, 204);
  assert.equal(await allowed.text(), "");
  assertCors(allowed, "preflight");
  const local = await fetch(`${url}/v1/epochs`, from("http://localhost:5173", "OPTIONS"));
  assert.equal(local.headers.get("access-control-allow-origin"), "http://localhost:5173");

  for (const origin of [EVIL, "null", `${APP}.evil.example`, "http://app.0ai.run"]) {
    const refused = await fetch(`${url}/v1/epochs`, from(origin, "OPTIONS"));
    assert.equal(refused.status, 403, origin);
    assert.equal(((await refused.json()) as any).error.code, "origin_not_allowed");
    assertNoCors(refused, "Origin", origin);
  }
  const missing = await fetch(`${url}/v1/epochs`, { method: "OPTIONS" });
  assert.equal(missing.status, 405);
  assertNoCors(missing, "Origin", "no origin");
});

test("every answer to an allowed origin can be read, errors too", async (t) => {
  const url = await start(t, [APP]);
  const cases: [string, string, number][] = [
    ["GET", "/v1/health", 200],
    ["GET", "/v1/epochs", 200],
    ["GET", `/v1/accounts/${wallet("alice")}/points`, 200],
    ["GET", "/v1/accounts/alice/points", 400],
    ["GET", "/v1/epochs/2026-W52/leaderboard", 404],
    ["GET", "/v1/nothing", 404],
    ["POST", "/v1/health", 405],
  ];
  for (const [method, path, status] of cases) {
    const what = `${method} ${path}`;
    const allowed = await fetch(url + path, from(APP, method));
    assert.equal(allowed.status, status, what);
    assertCors(allowed, what);
    const other = await fetch(url + path, from(EVIL, method));
    assert.equal(other.status, status, what);
    assertNoCors(other, "Origin", what);
    assertNoCors(await fetch(url + path, { method }), "Origin", what);
  }
});

test("without origins the server behaves as if there were no CORS", async (t) => {
  const url = await start(t);
  assertNoCors(await fetch(`${url}/v1/health`, from(APP)), null, "health");
  const refused = await fetch(`${url}/v1/health`, from(APP, "OPTIONS"));
  assert.equal(refused.status, 405);
  assertNoCors(refused, null, "preflight");
});

test("only exact http and https origins are accepted", (t) => {
  const store = new PointsStore(tempDir(t));
  const urls = [`${APP}/`, `${APP}/x`, `${APP}?x`, `${APP}:443`, "ftp://a.example"];
  for (const origin of ["*", "https://*.0ai.run", "null", "app.0ai.run", "", ...urls]) {
    assert.throws(() => new PointsServer(store, { corsOrigins: [APP, origin] }), /CORS origin/, origin);
  }
  assert.deepEqual(readCorsOrigins([`${APP}, http://localhost:5173`, "https://0ai.run"], "https://env.example"), [
    APP,
    "http://localhost:5173",
    "https://0ai.run",
  ]);
  assert.deepEqual(readCorsOrigins([], `${APP},`), [APP]);
  assert.deepEqual(readCorsOrigins([], undefined), []);
});
