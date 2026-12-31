/** Offline tests for the spend-capped open-models loopback shim. No live network or credentials. */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createShim, DEFAULT_MODELS, report, settings } from "./open-models-shim.mjs";

function sseResponse(lines) {
  const body = new ReadableStream({
    start(controller) {
      for (const line of lines) controller.enqueue(new TextEncoder().encode(`data: ${line}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function start(t, envOverrides, fetchImpl, now = Date.now) {
  const dir = mkdtempSync(join(tmpdir(), "starcast-open-models-shim-"));
  const config = settings({
    SHIM_BASE_URL: "https://api.example.com/v1",
    SHIM_API_KEY_ENV: "OPEN_MODELS_API_KEY",
    OPEN_MODELS_API_KEY: "test-synthetic-key-not-real",
    SHIM_HOST: "127.0.0.1",
    SHIM_PORT: "0",
    SHIM_MAX_DAILY_USD: "0.25",
    SHIM_STATE_DIR: dir,
    ...envOverrides,
  });
  const server = createShim(config, fetchImpl, now);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, dir, config };
}

test("answers /v1/models locally, refuses non-allowlisted models, and settles metered SSE usage", async (t) => {
  let upstreamCalls = 0;
  const { url, dir } = await start(t, {}, async (_target, init) => {
    upstreamCalls++;
    assert.equal(init.redirect, "error");
    return sseResponse([
      JSON.stringify({ choices: [{ delta: { content: "Hi" }, finish_reason: null }] }),
      JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
      "[DONE]",
    ]);
  });

  const list = await (await fetch(url + "/v1/models")).json();
  assert.equal(list.data.length, DEFAULT_MODELS.length);
  assert.equal(upstreamCalls, 0);

  // Mainnet-only expensive model is refused before touching upstream.
  const refused = await fetch(url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "zai-org/GLM-5.4", stream: true, messages: [{ role: "user", content: "hi" }] }),
  });
  assert.equal(refused.status, 400);
  assert.equal(upstreamCalls, 0);

  // Allowlisted model streams and settles to exact metered cost (10*140 + 5*280 = 2800 nUSD).
  const ok = await fetch(url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-ai/DeepSeek-V4-Flash",
      stream: true,
      max_tokens: 64,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(ok.status, 200);
  const text = await ok.text();
  assert.match(text, /\[DONE\]/);
  assert.equal(upstreamCalls, 1);

  const saved = report(dir);
  assert.equal(saved.attempts.length, 1);
  assert.equal(saved.attempts[0].result.outcome, "completed");
  assert.equal(saved.attempts[0].result.actual_nusd, "2800");
});

test("retains full conservative hold on failed upstream calls and blocks when daily USD cap is exhausted", async (t) => {
  const { url } = await start(t, { SHIM_MAX_DAILY_USD: "0.001" }, async () =>
    new Response(JSON.stringify({ error: { message: "upstream busy" } }), { status: 503 }),
  );
  const first = await fetch(url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-ai/DeepSeek-V4-Flash",
      stream: true,
      max_tokens: 1000,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(first.status, 502);

  const second = await fetch(url + "/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-ai/DeepSeek-V4-Flash",
      stream: true,
      max_tokens: 1000,
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(second.status, 429);
  const body = await second.text();
  assert.doesNotMatch(body, /test-synthetic-key-not-real/);
});
