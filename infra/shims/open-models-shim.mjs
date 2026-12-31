#!/usr/bin/env node
/**
 * Spend-capped, loopback-only OpenAI-compatible shim for approved hosted open models.
 * Answers /v1/models and /health locally, enforces an allowlist and daily USD/request cap,
 * and persists holds and metered settlements in an append-only NDJSON journal.
 * No buyer, request, model output, receipt, or API key is logged.
 */
import { randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const MAX_BODY = 2 * 1024 * 1024;
const NUSD = 1_000_000_000n;
const AUTH_SCHEME = "Bearer";
const utc = (time) => new Date(time).toISOString();
const amount = (value) => typeof value === "string" && /^(0|[1-9]\d{0,29})$/.test(value);
const instant = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) && utc(value) === value;
const usd = (n) => String(n / NUSD) + "." + String(n % NUSD).padStart(9, "0");
const check = (condition, reason = "Invalid or incomplete shim state") => {
  if (!condition) throw new Error(reason);
};

/** Default affordable Testnet allowlist with exact upstream rates (nUSD per token). */
export const DEFAULT_MODELS = Object.freeze([
  { id: "deepseek-ai/DeepSeek-V4-Flash", context: 262_144, maxOutput: 8_192, inputNusd: 140n, outputNusd: 280n },
  { id: "deepseek-ai/DeepSeek-V4.1-Flash-1214", context: 1_048_576, maxOutput: 8_192, inputNusd: 100n, outputNusd: 600n },
  { id: "zai-org/GLM-5.3-Flash", context: 262_144, maxOutput: 8_192, inputNusd: 150n, outputNusd: 500n },
  { id: "Qwen/Qwen3.8-Flash-Next", context: 262_144, maxOutput: 8_192, inputNusd: 150n, outputNusd: 500n },
  { id: "Qwen/Qwen3-Coder-Next", context: 32_768, maxOutput: 8_192, inputNusd: 160n, outputNusd: 1_150n },
  { id: "google/gemma-4-31B-it", context: 262_144, maxOutput: 8_192, inputNusd: 120n, outputNusd: 360n },
  { id: "openai/gpt-oss-120b", context: 131_072, maxOutput: 8_192, inputNusd: 150n, outputNusd: 600n },
]);

function decimal(raw) {
  check(/^\d{1,12}(\.\d{1,9})?$/.test(raw), "Expected a decimal in USD with up to nine decimal places");
  const [units, fraction = ""] = raw.split(".");
  return BigInt(units) * NUSD + BigInt(fraction.padEnd(9, "0"));
}

function count(raw, max) {
  check(/^\d+$/.test(raw) && Number(raw) <= max, "Invalid integer limit");
  return Number(raw);
}

function validateUpstream(raw) {
  check(typeof raw === "string" && raw.length > 0 && raw.length <= 256, "SHIM_BASE_URL is required");
  const url = new URL(raw);
  check(url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash, "HTTPS URL without credentials required");
  const host = url.hostname.toLowerCase();
  check(!["localhost", "127.0.0.1", "::1", "0.0.0.0", "169.254.169.254"].includes(host) && !host.endsWith(".local"), "Private host blocked");
  return raw.replace(/\/+$/, "");
}

function loadModels(path) {
  if (!path) return DEFAULT_MODELS;
  const rows = JSON.parse(readFileSync(path, "utf8"));
  check(Array.isArray(rows) && rows.length > 0 && rows.length <= 64, "Invalid model allowlist");
  return rows.map((row) => {
    check(typeof row?.id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(row.id), "Invalid model id");
    const context = count(String(row.context), 10_000_000);
    const maxOutput = count(String(row.maxOutput ?? Math.min(8_192, context)), context);
    const inputNusd = BigInt(count(String(row.inputNusd), 1_000_000_000));
    const outputNusd = BigInt(count(String(row.outputNusd), 1_000_000_000));
    check(context > 0 && maxOutput > 0 && inputNusd > 0n && outputNusd > 0n, "Invalid model limits or rates");
    return { id: row.id, context, maxOutput, inputNusd, outputNusd };
  });
}

export function settings(env = process.env) {
  const base = validateUpstream(env.SHIM_BASE_URL || "");
  const host = env.SHIM_HOST || "127.0.0.1";
  const limit = decimal(env.SHIM_MAX_DAILY_USD ?? "0.25");
  const keyEnv = env.SHIM_API_KEY_ENV || "OPEN_MODELS_API_KEY";
  check(/^[A-Z_][A-Z0-9_]{0,63}$/.test(keyEnv), "Invalid SHIM_API_KEY_ENV");
  check(["127.0.0.1", "::1"].includes(host), "SHIM_HOST must be loopback");
  check(limit > 0n, "SHIM_MAX_DAILY_USD must be positive");
  check(["0", "1"].includes(env.SHIM_PAUSED ?? "0"), "Invalid pause flag");
  const models = loadModels(env.SHIM_MODELS_FILE);
  return {
    base,
    host,
    limit,
    models,
    byId: new Map(models.map((m) => [m.id, m])),
    key: env[keyEnv]?.trim(),
    port: count(env.SHIM_PORT ?? "8397", 65_535),
    max: count(env.SHIM_MAX_DAILY_REQUESTS ?? "1000", 1_000_000),
    paused: env.SHIM_PAUSED === "1",
    dir: env.SHIM_STATE_DIR || join(homedir(), ".starcast", "open-models-shim"),
  };
}

function acquire(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "shim.lock");
  const temp = path + "." + randomUUID();
  const token = JSON.stringify({ pid: process.pid, host: hostname(), id: randomUUID() });
  const read = () => readFileSync(path, "utf8");
  writeFileSync(temp, token, { mode: 0o600, flag: "wx", flush: true });
  try {
    try {
      linkSync(temp, path);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const prev = read();
      const { host, pid } = JSON.parse(prev);
      let dead = false;
      if (host === hostname() && Number.isSafeInteger(pid) && pid > 0) {
        try { process.kill(pid, 0); } catch (e) { dead = e.code === "ESRCH"; }
      }
      check(dead, "Another writer owns this shim journal");
      const recovery = path + ".recovery";
      linkSync(temp, recovery);
      try {
        check(read() === prev);
        unlinkSync(path);
        linkSync(temp, path);
      } finally {
        unlinkSync(recovery);
      }
    }
  } finally {
    unlinkSync(temp);
  }
  return {
    check: () => check(read() === token),
    release: () => { check(read() === token); unlinkSync(path); },
  };
}

const file = (dir) => join(dir, "costs.ndjson");
const header = '{"version":1,"source":"open-models"}\n';
const resultKinds = ["completed", "late_error", "failed", "cancelled", "refused", "meter_failed"];

function record(attempts, event) {
  const { id, at, type } = event;
  check(typeof id === "string" && /^[a-f0-9-]{36}$/.test(id) && instant(at));
  const row = attempts.get(id);
  if (type === "hold") {
    check(!row && typeof event.model === "string" && amount(event.held_nusd) && BigInt(event.held_nusd) > 0n);
    attempts.set(id, { id, at, model: event.model, held_nusd: event.held_nusd, result: null });
  } else {
    check(type === "finish" && row && !row.result && resultKinds.includes(event.outcome));
    check(event.actual_nusd === null || amount(event.actual_nusd));
    row.result = { at, outcome: event.outcome, actual_nusd: event.actual_nusd };
  }
}

export function report(dir) {
  const text = readFileSync(file(dir), "utf8");
  check(text.startsWith(header) && text.endsWith("\n"));
  const attempts = new Map();
  const entries = text.slice(header.length, -1);
  if (entries) for (const line of entries.split("\n")) record(attempts, JSON.parse(line));
  return { version: 1, source: "open-models", attempts: Array.from(attempts.values()), journal_bytes: Buffer.byteLength(text) };
}

export class OpenModelsBudget {
  #owner;
  #attempts;
  #size;
  #broken = false;

  constructor(config, now = Date.now) {
    this.config = config;
    this.now = now;
    const { dir } = config;
    this.#owner = acquire(dir);
    try {
      const marker = join(dir, "initialized");
      if (!existsSync(marker)) {
        if (!existsSync(file(dir))) writeFileSync(file(dir), header, { flag: "wx", mode: 0o600, flush: true });
        writeFileSync(marker, "1", { flag: "wx", mode: 0o600, flush: true });
        if (process.platform !== "win32") {
          const fd = openSync(dir, "r");
          try { fsyncSync(fd); } finally { closeSync(fd); }
        }
      }
      const loaded = report(dir);
      this.#size = loaded.journal_bytes;
      this.#attempts = new Map(loaded.attempts.map((row) => [row.id, row]));
    } catch (error) {
      this.close();
      throw error;
    }
  }

  #save(event) {
    const path = file(this.config.dir);
    try {
      check(!this.#broken);
      this.#owner.check();
      check(statSync(path).size === this.#size);
      record(this.#attempts, event);
      const line = JSON.stringify(event) + "\n";
      appendFileSync(path, line, { flush: true, mode: 0o600 });
      this.#size += Buffer.byteLength(line);
    } catch (e) {
      this.#broken = true;
      throw e;
    }
  }

  totals() {
    const today = utc(this.now()).slice(0, 10);
    let daily = 0, unresolved = 0, held = 0n, metered = 0n;
    for (const row of this.#attempts.values()) {
      const when = row.at.slice(0, 10);
      if (when < today) continue;
      daily++;
      const actual = row.result?.actual_nusd;
      if (actual == null) {
        unresolved++;
        held += BigInt(row.held_nusd);
      } else {
        metered += BigInt(actual);
      }
    }
    const { limit, max, paused } = this.config;
    const spent = metered + held;
    const available = limit > spent ? limit - spent : 0n;
    const ok = !this.#broken && !paused && available > 0n && daily < max;
    return {
      ok,
      utc_day: today,
      paused,
      daily_requests: daily,
      max_daily_requests: max,
      daily_metered_usd: usd(metered),
      daily_held_usd: usd(held),
      daily_total_usd: usd(spent),
      max_daily_usd: usd(limit),
      unresolved,
      available_nusd: String(ok ? available : 0n),
      total_upstream_requests: this.#attempts.size,
    };
  }

  reserve(modelId, estimate) {
    const status = this.totals();
    if (!status.ok || estimate <= 0n || estimate > BigInt(status.available_nusd)) return null;
    const id = randomUUID();
    this.#save({ type: "hold", id, at: utc(this.now()), model: modelId, held_nusd: String(estimate) });
    return id;
  }

  finish(id, outcome, actualNusd = null) {
    this.#save({
      type: "finish",
      id,
      at: utc(this.now()),
      outcome,
      actual_nusd: actualNusd === null ? null : String(actualNusd),
    });
  }

  close() { this.#owner.release(); }
}

/** Validate allowlisted model, streaming, and output bounds, and compute conservative worst-case hold. */
export function prepare(bytes, config) {
  const request = JSON.parse(bytes.toString("utf8"));
  const model = typeof request?.model === "string" ? config.byId.get(request.model) : undefined;
  check(model && Array.isArray(request.messages) && request.messages.length > 0, "Unknown model or messages");
  check(request.stream === true && (request.n ?? 1) === 1 && request.best_of === undefined, "Bounded stream required");
  const asked = [request.max_tokens, request.max_completion_tokens].filter((n) => n !== undefined);
  check(asked.every((n) => Number.isSafeInteger(n) && n > 0 && n <= model.context), "Invalid max tokens");
  const max = asked.length ? Math.min(Math.max(...asked), model.maxOutput) : model.maxOutput;
  request.max_tokens = max;
  delete request.max_completion_tokens;
  request.stream_options = { ...(request.stream_options ?? {}), include_usage: true };
  const body = JSON.stringify(request);
  const estimate = BigInt(Buffer.byteLength(body) + 4_096) * model.inputNusd + BigInt(max) * model.outputNusd;
  return { model, body, estimate };
}

function reply(res, status, object) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(object));
}

const refuse = (res, status, message) => reply(res, status, { error: { message } });

async function* events(body) {
  const decoder = new TextDecoder("utf8", { fatal: true });
  let carry = "";
  for await (const bytes of body) {
    carry += decoder.decode(bytes, { stream: true });
    check(carry.length < MAX_BODY);
    const rows = carry.split(/\r?\n/);
    carry = rows.pop();
    for (const row of rows) {
      if (!row.startsWith("data:")) continue;
      const payload = row.slice(5).trim();
      if (payload) yield payload;
    }
  }
  check(!(carry + decoder.decode()).trim());
}

async function forward(req, res, config, budget, fetchImpl, prepared, id) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(180_000)]);
  res.on("close", () => { if (!res.writableEnded) cancel.abort(); });
  let outcome = "failed", streamed = false, actualNusd = null;
  try {
    const upstream = await fetchImpl(config.base + "/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: AUTH_SCHEME + " " + config.key,
        "user-agent": "starcast-node/0.1",
      },
      body: prepared.body,
      signal,
      redirect: "error",
    });
    if (!upstream.ok || !upstream.body || !upstream.headers.get("content-type")?.startsWith("text/event-stream")) {
      outcome = upstream.status < 500 && !upstream.ok ? "refused" : "failed";
      await upstream.body?.cancel().catch(() => {});
    } else {
      let done = false, finish = false, metered = null;
      for await (const data of events(upstream.body)) {
        signal.throwIfAborted();
        check(!done);
        if (data === "[DONE]") {
          done = true;
          continue;
        }
        const chunk = JSON.parse(data);
        check(chunk && !chunk.error && Array.isArray(chunk.choices) && chunk.choices.length <= 1);
        const part = chunk.choices[0];
        if (part?.finish_reason) finish = true;
        if (chunk.usage) {
          const { prompt_tokens, completion_tokens } = chunk.usage;
          if (Number.isSafeInteger(prompt_tokens) && prompt_tokens > 0 &&
              Number.isSafeInteger(completion_tokens) && completion_tokens > 0) {
            metered = BigInt(prompt_tokens) * prepared.model.inputNusd +
              BigInt(completion_tokens) * prepared.model.outputNusd;
          }
        }
        if (!streamed) {
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" });
          streamed = true;
        }
        if (!res.write("data: " + data + "\n\n")) {
          const { once } = await import("node:events");
          await once(res, "drain", { signal });
        }
      }
      if (done && finish && metered !== null) {
        outcome = "completed";
        actualNusd = metered;
      } else {
        outcome = "meter_failed";
      }
    }
  } catch {
    outcome = streamed ? "late_error" : "failed";
  }
  if (cancel.signal.aborted) {
    outcome = "cancelled";
    actualNusd = null;
  }
  // On verified completion, settle to actual metered cost; on any failure or abort, retain the full hold.
  try { budget.finish(id, outcome, actualNusd); } catch { outcome = "failed"; }
  if (res.destroyed) return;
  if (!streamed) return refuse(res, 502, "Provider did not deliver a measured reply");
  res.end(outcome === "completed" ? "data: [DONE]\n\n" : 'data: {"error":{"message":"Provider interrupted the reply"}}\n\n');
}

export function createShim(config, fetchImpl = fetch, now = Date.now) {
  check(config.key, "Upstream API key is required");
  const budget = new OpenModelsBudget(config, now);
  let checks = 0;
  const server = createServer(async (req, res) => {
    try {
      const path = (req.url || "").split("?")[0];
      if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
        checks++;
        if (!budget.totals().ok) return refuse(res, 503, "Provider admission paused");
        return reply(res, 200, {
          object: "list",
          data: config.models.map((m) => ({ id: m.id, object: "model", max_model_len: m.context })),
        });
      }
      if (req.method === "GET" && path === "/health") {
        return reply(res, 200, {
          ...budget.totals(),
          models: config.models.map((m) => m.id),
          local_health_checks: checks,
        });
      }
      if (req.method !== "POST" || !["/v1/chat/completions", "/chat/completions"].includes(path)) {
        return refuse(res, 404, "Not found");
      }
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > MAX_BODY) return refuse(res, 413, "Request too large");
        chunks.push(chunk);
      }
      let prepared;
      try { prepared = prepare(Buffer.concat(chunks), config); } catch { return refuse(res, 400, "Invalid bounded request"); }
      if (res.destroyed) return;
      const id = budget.reserve(prepared.model.id, prepared.estimate);
      if (!id) {
        res.setHeader("retry-after", "300");
        return refuse(res, 429, "Provider admission paused or allowance exhausted");
      }
      await forward(req, res, config, budget, fetchImpl, prepared, id);
    } catch {
      if (!res.headersSent && !res.destroyed) refuse(res, 503, "Provider accounting unavailable");
      else res.destroy();
    }
  });
  server.on("close", () => budget.close());
  server.headersTimeout = 60_000;
  server.requestTimeout = 180_000;
  return server;
}

function main() {
  const config = settings();
  const [command] = process.argv.slice(2);
  if (command === "report") return console.log(JSON.stringify(report(config.dir)));
  check(command === undefined, "Unknown command");
  const server = createShim(config);
  server.listen(config.port, config.host, () => {
    console.log(`[open-models-shim] listening on http://${config.host}:${server.address().port} (${config.models.length} models, cap $${usd(config.limit)}/day)`);
  });
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch {
    console.error("[open-models-shim] Check provider settings, writer ownership, and the local journal.");
    process.exitCode = 2;
  }
}
