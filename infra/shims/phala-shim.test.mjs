import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createShim, PhalaBudget, prepare, report, settings } from "./phala-shim.mjs";

const directories = new Set();
after(() => { for (const dir of directories) rmSync(dir, { force: true, recursive: true }); });

function testConfig(_t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "starcast-phala-"));
  directories.add(dir);
  return settings({
    SHIM_STATE_DIR: dir, SHIM_MODEL_ID: "TestRevision", SHIM_PORT: "0", SHIM_PROVIDER_DAILY_USD: "0.20",
    PHALA_AI_API_KEY: randomUUID(), ...options,
  });
}

const prompt = randomUUID();
const req = {
  stream: true, model: "TestRevision", messages: [{ role: "user", content: prompt }], max_tokens: 20,
};
const channel = "9".repeat(64);
const chunks = 'data: {"choices":[{"delta":{"content":"test-output"},"finish_reason":"stop"}]}\n\n';
const usage = 'data: {"choices":[],"usage":{"prompt_tokens":9,"completion_tokens":1}}\n\n';
const stop = "data: [DONE]\n\n";
const sse = (payload) => new Response(payload, { headers: { "content-type": "text/event-stream", "x-receipt-id": prompt } });

async function local(t, config, respond) {
  const server = createShim(config, respond);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const close = async () => {
    if (!server.listening) return;
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  };
  t.after(close);
  const url = "http://127.0.0.1:" + server.address().port;
  return {
    get: (path) => fetch(url + path),
    post: (signal, headers = {}) => fetch(url + "/v1/chat/completions", {
      method: "POST", body: JSON.stringify(req), signal, headers,
    }),
    close,
  };
}

test("the service requires initialized persistent state even outside a supervisor", (t) => {
  const { dir } = testConfig(t);
  const script = fileURLToPath(new URL("phala-shim.mjs", import.meta.url));
  const run = (...args) => spawnSync(process.execPath, [script, ...args], {
    env: { SHIM_STATE_DIR: dir }, encoding: "utf8", timeout: 5_000,
  });
  assert.equal(run().status, 2);
  assert.deepEqual(JSON.parse(run("initialize").stdout), { applied: false, initialized: false });
  assert.deepEqual(JSON.parse(run("initialize", "--apply").stdout), { applied: true, initialized: true });
  assert.deepEqual(JSON.parse(run("report").stdout).attempts, []);
  unlinkSync(join(dir, "costs.ndjson"));
  assert.equal(run().status, 2);
  assert.equal(run("initialize", "--apply").status, 2);
});

test("strict settings and conservative request bounds", (t) => {
  for (const override of [
    { SHIM_HOST: "0.0.0.0" }, { SHIM_MAX_DAILY_USD: "0,2" }, { SHIM_MAX_DAILY_REQUESTS: "NaN" },
    { SHIM_OUTPUT_USD_PER_TOKEN: "0" }, { SHIM_INPUT_USD_PER_TOKEN: "0.0000000001" },
    { SHIM_PROVIDER_DAILY_USD: "-1" }, { SHIM_PAUSED: "yes" }, { PHALA_BASE_URL: "http://localhost" },
  ]) assert.throws(() => settings(override));
  const config = testConfig(t);
  assert.equal(config.limit, 200_000_000n);
  const decode = (fields) => prepare(Buffer.from(JSON.stringify({ ...req, ...fields })), config);
  for (const bad of [
    { max_tokens: 1.5 }, { max_tokens: 0 }, { n: 2 }, { messages: [] }, { model: "unpriced" },
    { stream: false }, { messages: [{ content: [{ type: "image_url" }] }] },
  ]) assert.throws(() => decode(bad));
  assert.equal(JSON.parse(decode({ max_tokens: undefined }).body).max_tokens, 32768);
  const { body, estimate } = decode({ max_completion_tokens: 30 });
  assert.equal(estimate, BigInt(Buffer.byteLength(body) + 4096) * 60n + 30n * 360n);
});

test("one writer, restart, a UTC boundary and provider overrun do not erase exposure", (t) => {
  const conf = testConfig(t);
  let time = Date.parse("2026-03-02T23:59:59Z");
  const budget = () => new PhalaBudget(conf, () => time);
  const first = budget();
  assert.throws(budget, /Another writer/);
  const id = first.reserve(120_000_000n, channel, false);
  const secondId = first.reserve(80_000_000n, null, true);
  assert.ok(id && secondId);
  first.finish(secondId, "cancelled");
  assert.equal(first.reserve(1n), null);
  first.close();
  time += 30_000;
  const returned = budget();
  assert.equal(returned.totals().daily_requests, 0);
  assert.equal(returned.totals().unresolved, 2);
  assert.equal(returned.reserve(1n), null);
  returned.reconcile(id, "341", "approved-invoice-one");
  assert.equal(returned.totals().available_nusd, "120000000");
  returned.reconcile(secondId, "80001", "approved-invoice-two");
  assert.equal(returned.totals().overruns, 1);
  returned.close();
  const blocked = budget();
  assert.equal(blocked.reserve(1n), null);
  assert.throws(() => blocked.review(id, "wrong-attempt"));
  blocked.review(secondId, "incident-reviewed");
  assert.throws(() => blocked.review(secondId, "second-review"));
  assert.equal(blocked.totals().blocking_overruns, 0);
  const today = blocked.reserve(1n);
  blocked.reconcile(today, "50", "approved-invoice-three");
  blocked.review(today, "incident-reviewed-today");
  assert.equal(blocked.reserve(1n), null);
  assert.equal(blocked.totals().daily_invoiced_usd, "0.000050000");
  blocked.close();
  time += 86_400_000;
  const reviewed = budget();
  assert.equal(reviewed.totals().overruns, 2);
  assert.equal(reviewed.totals().blocking_overruns, 0);
  assert.ok(reviewed.reserve(1n));
  assert.throws(() => reviewed.reconcile(id, "0", "already-used"));
  reviewed.close();
});

test("a damaged journal cannot be silently recreated", (t) => {
  const config = testConfig(t);
  new PhalaBudget(config).close();
  const path = join(config.dir, "costs.ndjson");
  appendFileSync(path, '{"partial"');
  assert.throws(() => new PhalaBudget(config));
  unlinkSync(path);
  assert.throws(() => new PhalaBudget(config));
});

test("no dispatch without external limit or during owner pause", async (t) => {
  for (const overrides of [{ SHIM_PROVIDER_DAILY_USD: undefined }, { SHIM_PAUSED: "1" }]) {
    let calls = 0;
    const app = await local(t, testConfig(t, overrides), async () => { calls++; throw new Error(); });
    assert.equal((await (await app.get("/health")).json()).ok, false);
    assert.equal((await app.get("/v1/models")).status, 503);
    assert.equal((await app.post()).status, 429);
    assert.equal(calls, 0);
  }
});

test("reserve before dispatch, keep anonymous local channel IDs local, cap concurrent streams and restarts", async (t) => {
  const config = testConfig(t, { SHIM_MAX_DAILY_REQUESTS: "1" });
  let calls = 0;
  const provider = async (_url, options) => {
    calls++;
    assert.equal(report(config.dir).attempts.length, 1);
    assert.equal(options.redirect, "error");
    assert.ok(!JSON.stringify(options).includes(channel));
    return sse(chunks + usage + stop);
  };
  const app = await local(t, config, provider);
  assert.equal((await app.get("/v1/models")).status, 200);
  assert.equal(calls, 0);
  const replies = await Promise.all([1, 2].map(() => app.post(undefined, { "x-starcast-channel-id": channel })));
  assert.deepEqual(replies.map((r) => r.status).sort(), [200, 429]);
  assert.equal(await replies.find((r) => r.ok).text(), chunks + usage + stop);
  const [row] = report(config.dir).attempts;
  assert.equal(row.channel_id, channel);
  assert.equal(row.source, "unclassified");
  assert.equal(row.result.outcome, "completed");
  assert.equal(row.invoice, null);
  const journal = readFileSync(join(config.dir, "costs.ndjson"), "utf8");
  for (const field of [prompt, config.key, "test-output"]) assert.ok(!journal.includes(field));
  await app.close();
  const reboot = await local(t, config, provider);
  assert.equal((await reboot.post()).status, 429);
  assert.equal(calls, 1);
});

test("late errors, refusals and missing terminal usage never release a hold or send a successful terminal event", async (t) => {
  const config = testConfig(t);
  const replies = [sse(chunks + usage + stop + 'data: {"error":"hidden"}\n\n'), sse(chunks + stop), new Response(prompt, { status: 429 })];
  const app = await local(t, config, async () => replies.shift());
  for (let i = 0; i < 3; i++) {
    const text = await (await app.post()).text();
    assert.match(text, /error/);
    assert.doesNotMatch(text, /DONE|hidden/);
    assert.ok(!text.includes(prompt));
  }
  assert.deepEqual(report(config.dir).attempts.map((a) => a.result.outcome), ["late_error", "meter_failed", "refused"]);
  assert.equal((await (await app.get("/health")).json()).unresolved, 3);
});

test("buyer cancellation reaches the provider and the hold survives it", async (t) => {
  const config = testConfig(t);
  const app = await local(t, config, async (_url, { signal }) => sse(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(chunks));
      signal.addEventListener("abort", () => controller.error(new Error("cancelled")), { once: true });
    },
  })));
  const stop = new AbortController();
  const res = await app.post(stop.signal);
  await res.body.getReader().read();
  stop.abort();
  for (let i = 0; i < 100 && !report(config.dir).attempts[0].result; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(report(config.dir).attempts[0].result?.outcome, "cancelled");
  assert.equal((await (await app.get("/health")).json()).unresolved, 1);
});
