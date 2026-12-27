import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { MAX_BODY_BYTES, type SellerResponse, type SellerTransport } from "@starcast/protocol";
import { type DirectServerOptions, createDirectServer } from "../src/direct_server.js";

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

const answer = (status: number, headers: Record<string, string>, ...chunks: string[]): SellerResponse => ({
  status,
  headers,
  body: (async function* () {
    yield* chunks;
  })(),
});

async function start(t: TestContext, options?: DirectServerOptions, replies: SellerResponse[] = []) {
  const ops: string[] = [];
  const handler: SellerTransport = {
    request: async (op) => {
      ops.push(op);
      const reply = replies.shift();
      if (!reply) throw new Error("The model is gone");
      return reply;
    },
  };
  const server = createDirectServer(handler, () => ({ ok: true }), options);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, ops };
}

const from = (origin: string, method: string, body?: string): RequestInit => ({
  method,
  headers: { origin },
  ...(body === undefined ? {} : { body }),
});

test("a preflight is answered for allowed origins only, and never reaches the seller", async (t) => {
  const { url, ops } = await start(t, { corsOrigins: [APP, "http://localhost:5173"] });
  for (const path of ["/v1/infer", "/v1/voucher", "/v1/close", "/v1/health"]) {
    const allowed = await fetch(url + path, from(APP, "OPTIONS"));
    assert.equal(allowed.status, 204, path);
    assert.equal(await allowed.text(), "");
    assertCors(allowed, path);
  }
  for (const origin of [EVIL, "null", `${APP}.evil.example`, "http://app.0ai.run"]) {
    const refused = await fetch(`${url}/v1/infer`, from(origin, "OPTIONS"));
    assert.equal(refused.status, 403, origin);
    assert.equal(((await refused.json()) as any).error.code, "origin_not_allowed");
    assertNoCors(refused, "Origin", origin);
  }
  const missing = await fetch(`${url}/v1/infer`, { method: "OPTIONS" });
  assert.equal(missing.status, 405);
  assertNoCors(missing, "Origin", "no origin");
  assert.deepEqual(ops, []);
});

test("streamed replies and all errors can be read by an allowed origin", async (t) => {
  const json = { "content-type": "application/json" };
  const { url } = await start(t, { corsOrigins: [APP] }, [
    answer(200, { "content-type": "text/event-stream", "x-starcast-e2ee": "v1" }, "data: 1\n\n", "data: 2\n\n"),
    answer(402, json, '{"error":{"code":"voucher_required"}}'),
    answer(409, json, '{"error":{"code":"encryption_key_rotated"}}'),
    answer(429, { ...json, "retry-after": "7" }, "{}"),
  ]);
  const stream = await fetch(`${url}/v1/infer`, from(APP, "POST", "{}"));
  assert.equal(stream.status, 200);
  assertCors(stream, "stream");
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  assert.equal(stream.headers.get("x-starcast-e2ee"), "v1");
  assert.equal(await stream.text(), "data: 1\n\ndata: 2\n\n");

  const cases: [string, string, string | undefined, number][] = [
    ["POST", "/v1/infer", "{}", 402],
    ["POST", "/v1/infer", "{}", 409],
    ["POST", "/v1/infer", "{}", 429],
    ["POST", "/v1/infer", "{}", 500],
    ["POST", "/v1/infer", "x".repeat(MAX_BODY_BYTES + 1), 413],
    ["GET", "/v1/infer", undefined, 405],
    ["GET", "/v1/nothing", undefined, 404],
    ["GET", "/v1/health", undefined, 200],
  ];
  for (const [method, path, body, status] of cases) {
    const what = `${method} ${path} ${status}`;
    const reply = await fetch(url + path, from(APP, method, body));
    assert.equal(reply.status, status, what);
    assertCors(reply, what);
    await reply.text();
  }
  assertNoCors(await fetch(`${url}/v1/health`, from(EVIL, "GET")), "Origin", "another origin");
  assertNoCors(await fetch(`${url}/v1/health`), "Origin", "no origin");
});

test("without origins the server behaves as if there were no CORS", async (t) => {
  for (const options of [undefined, {}, { corsOrigins: [] }]) {
    const { url } = await start(t, options, [answer(200, {}, "ok")]);
    assertNoCors(await fetch(`${url}/v1/health`, from(APP, "GET")), null, "health");
    assertNoCors(await fetch(`${url}/v1/infer`, from(APP, "POST", "{}")), null, "infer");
    const refused = await fetch(`${url}/v1/infer`, from(APP, "OPTIONS"));
    assert.equal(refused.status, 405);
    assertNoCors(refused, null, "preflight");
  }
});

test("only exact http and https origins are accepted", () => {
  const handler: SellerTransport = { request: async () => answer(200, {}) };
  const urls = [`${APP}/`, `${APP}?x`, `${APP}:443`, "ftp://a.example"];
  for (const origin of ["*", "https://*.0ai.run", "null", "app.0ai.run", "", ...urls]) {
    const start = () => createDirectServer(handler, () => ({}), { corsOrigins: [APP, origin] });
    assert.throws(start, /CORS origin/, origin);
  }
});
