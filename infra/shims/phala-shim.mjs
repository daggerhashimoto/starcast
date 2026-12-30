#!/usr/bin/env node
/**
 * A standalone, loopback-only bridge. No buyer, request, model output, receipt or API key
 * is logged. The local journal keeps amounts and opaque IDs only. See docs/SELLERS.md.
 */
import { createHash, randomUUID } from "node:crypto";
import {
  appendFileSync, closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync,
  statSync, unlinkSync, writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { hostname, homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const MAX_BODY = 2 * 1024 * 1024;
const NUSD = 1_000_000_000n;
const utc = (time) => new Date(time).toISOString();
const amount = (value) => typeof value === "string" && /^(0|[1-9]\d{0,29})$/.test(value);
const instant = (value) => typeof value === "string" && Number.isFinite(Date.parse(value)) && utc(value) === value;
const usd = (n) => String(n / NUSD) + "." + String(n % NUSD).padStart(9, "0");
const digest = (v) => createHash("sha256").update(v).digest("hex");
const hex = (v) => typeof v === "string" && /^[0-9a-f]{64}$/.test(v);
const check = (condition, reason = "Invalid or incomplete shim journal") => {
  if (!condition) throw new Error(reason);
};

function decimal(raw) {
  check(/^\d{1,12}(\.\d{1,9})?$/.test(raw), "Expected a decimal in USD with up to nine decimal places");
  const [units, fraction = ""] = raw.split(".");
  return BigInt(units) * NUSD + BigInt(fraction.padEnd(9, "0"));
}

function count(raw, max) {
  check(/^\d+$/.test(raw) && Number(raw) <= max, "Invalid integer limit");
  return Number(raw);
}

export function settings(env = process.env) {
  const base = (env.PHALA_BASE_URL || "https://inference.phala.com/v1").replace(/\/+$/, "");
  const host = env.SHIM_HOST || "127.0.0.1";
  const model = env.SHIM_MODEL_ID || "qwen/qwen4-35b-a3b";
  const context = count(env.SHIM_MAX_MODEL_LEN ?? "262144", 10_000_000);
  const input = decimal(env.SHIM_INPUT_USD_PER_TOKEN ?? "0.00000006");
  const output = decimal(env.SHIM_OUTPUT_USD_PER_TOKEN ?? "0.00000036");
  const localLimit = decimal(env.SHIM_MAX_DAILY_USD ?? "0.25");
  const providerLimit = decimal(env.SHIM_PROVIDER_DAILY_USD ?? "0");
  check(/^https:\/\/(inference\.phala\.com|api\.redpill\.ai)\/v1$/.test(base), "Unsupported provider");
  check(["127.0.0.1", "::1"].includes(host), "SHIM_HOST must be loopback");
  check(input > 0n && output > 0n && context > 0 && /^[A-Za-z0-9][a-zA-Z0-9._:/@+-]{0,127}$/.test(model), "Invalid rates or model");
  check(["0", "1"].includes(env.SHIM_PAUSED ?? "0"), "Invalid pause flag");
  return {
    base, host, model, context, input, output, localLimit, providerLimit,
    key: env.PHALA_AI_API_KEY?.trim(), port: count(env.SHIM_PORT ?? "8399", 65535),
    max: count(env.SHIM_MAX_DAILY_REQUESTS ?? "250", 1_000_000),
    limit: localLimit < providerLimit ? localLimit : providerLimit,
    paused: env.SHIM_PAUSED === "1",
    dir: env.SHIM_STATE_DIR || join(homedir(), ".starcast", "phala-shim"),
  };
}

/** Publish a complete lock atomically. Only recover the PID of a confirmed dead local process. */
function acquire(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "phala.lock");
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
const header = '{"version":1,"source":"phala"}\n';
const resultKinds = ["completed", "late_error", "failed", "cancelled", "refused", "meter_failed"];
const actual = (a) => a.invoice ? BigInt(a.invoice.nusd) : null;

/** Replay is strict. A missing file, partial line, duplicate or bad amount must never restore credit. */
function record(attempts, event) {
  const { id, at, type } = event;
  check(typeof id === "string" && /^[a-f0-9-]{36}$/.test(id) && instant(at));
  const row = attempts.get(id);
  if (type === "hold") {
    check(!row && amount(event.held_nusd) && BigInt(event.held_nusd) > 0n);
    check((event.channel_id === null || hex(event.channel_id)) && ["unclassified", "local_test"].includes(event.source));
    attempts.set(id, { ...event, result: null, invoice: null });
  } else if (type === "finish") {
    check(row && !row.result && resultKinds.includes(event.outcome) && (event.reference === null || hex(event.reference)));
    row.result = { at, outcome: event.outcome, reference: event.reference };
  } else if (type === "review") {
    check(row?.invoice && !row.review && actual(row) > BigInt(row.held_nusd) && hex(event.evidence));
    row.review = { at, evidence: event.evidence };
  } else {
    check(type === "invoice" && row && !row.invoice && amount(event.nusd) && hex(event.evidence));
    row.invoice = { at, nusd: event.nusd, evidence: event.evidence };
  }
}

export function report(dir) {
  const text = readFileSync(file(dir), "utf8");
  check(text.startsWith(header) && text.endsWith("\n"));
  const attempts = new Map();
  const entries = text.slice(header.length, -1);
  if (entries) for (const line of entries.split("\n")) record(attempts, JSON.parse(line));
  return { version: 1, source: "phala", attempts: Array.from(attempts.values()), journal_bytes: Buffer.byteLength(text) };
}

export class PhalaBudget {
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
    let daily = 0, unresolved = 0, overruns = 0, blocked = 0, held = 0n, paid = 0n;
    for (const row of this.#attempts.values()) {
      const when = row.at.slice(0, 10);
      const cost = actual(row);
      if (when >= today) daily++;
      if (cost === null) {
        unresolved++;
        held += BigInt(row.held_nusd);
      } else {
        if (cost > BigInt(row.held_nusd)) {
          overruns++;
          if (!row.review || when >= today) blocked++;
        }
        if (when >= today) paid += cost;
      }
    }
    const { limit, max, paused, providerLimit, localLimit } = this.config;
    const available = limit > paid + held ? limit - paid - held : 0n;
    const ok = !this.#broken && !paused && !blocked && available > 0n && daily < max;
    return {
      ok, utc_day: today, paused, daily_requests: daily, max_daily_requests: max,
      daily_estimated_usd: usd(paid + held), max_daily_usd: usd(localLimit), provider_daily_usd: usd(providerLimit),
      daily_invoiced_usd: usd(paid), unresolved, outstanding_holds_usd: usd(held), overruns, blocking_overruns: blocked,
      available_nusd: String(ok ? available : 0n), total_upstream_requests: this.#attempts.size,
    };
  }

  reserve(estimate, channelId, localTest) {
    const status = this.totals();
    if (!status.ok || estimate > BigInt(status.available_nusd)) return null;
    const id = randomUUID();
    this.#save({
      type: "hold", id, at: utc(this.now()), held_nusd: String(estimate),
      channel_id: hex(channelId) ? channelId : null, source: localTest ? "local_test" : "unclassified",
    });
    return id;
  }

  finish(id, outcome, receipt) {
    this.#save({ type: "finish", id, at: utc(this.now()), outcome, reference: receipt ? digest(receipt) : null });
  }

  reconcile(id, micro, reference) {
    check(amount(micro) && micro.length <= 24 && typeof reference === "string" && /^[a-zA-Z0-9._-]{1,128}$/.test(reference), "Invalid invoice");
    this.#save({ type: "invoice", id, at: utc(this.now()), nusd: String(BigInt(micro) * 1000n), evidence: digest(reference) });
  }

  review(id, reference) {
    const row = this.#attempts.get(id);
    check(row?.invoice && !row.review && actual(row) > BigInt(row.held_nusd), "Expected an unreviewed overrun");
    check(typeof reference === "string" && /^[a-zA-Z0-9._-]{3,128}$/.test(reference), "Invalid review");
    this.#save({ type: "review", id, at: utc(this.now()), evidence: digest(reference) });
  }

  close() { this.#owner.release(); }
}

/** Enforce the same generation bound that we reserve. Provider-side enforcement remains essential. */
export function prepare(bytes, config) {
  const request = JSON.parse(bytes.toString("utf8"));
  check(request?.model === config.model && Array.isArray(request.messages) && request.messages.length > 0);
  check(request.stream === true && (request.n ?? 1) === 1 && request.best_of === undefined);
  check(request.messages.every((m) => typeof m?.content === "string" || m?.content === null ||
    (Array.isArray(m?.content) && m.content.every((block) => block?.type === "text"))));
  const asked = [request.max_tokens, request.max_completion_tokens].filter((n) => n !== undefined);
  check(asked.every((n) => Number.isSafeInteger(n) && n > 0 && n <= config.context));
  const max = asked.length ? Math.max(...asked) : Math.min(32768, config.context);
  if (!asked.length) request.max_tokens = max;
  const body = JSON.stringify(request);
  const estimate = BigInt(Buffer.byteLength(body) + 4096) * config.input + BigInt(max) * config.output;
  return { body, estimate };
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

async function forward(req, res, config, budget, fetchImpl, body, id) {
  const cancel = new AbortController();
  const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(300_000)]);
  res.on("close", () => { if (!res.writableEnded) cancel.abort(); });
  let receipt = null, outcome = "failed", streamed = false;
  try {
    const upstream = await fetchImpl(config.base + "/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json", accept: "text/event-stream",
        authorization: "Bearer " + config.key, "user-agent": "starcast-node/0.1",
      },
      body, signal, redirect: "error",
    });
    receipt = upstream.headers.get("x-receipt-id");
    if (!upstream.ok || !upstream.body || !upstream.headers.get("content-type")?.startsWith("text/event-stream")) {
      outcome = upstream.status < 500 && !upstream.ok ? "refused" : "failed";
      await upstream.body?.cancel().catch(() => {});
    } else {
      let done = false, finish = false, usage = false;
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
        if (part?.delta && Object.keys(part.delta).length) usage = false;
        if (part?.finish_reason) finish = true;
        if (chunk.usage) {
          const { prompt_tokens, completion_tokens } = chunk.usage;
          usage = [prompt_tokens, completion_tokens].every((v) => Number.isSafeInteger(v) && v > 0);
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
      outcome = done && finish && usage ? "completed" : "meter_failed";
    }
  } catch {
    outcome = streamed ? "late_error" : "failed";
  }
  if (cancel.signal.aborted) outcome = "cancelled";
  // Persist the terminal status before releasing [DONE]. Until an invoice is matched, retain
  // the entire reservation on success, cancellation, outage, and any upstream error alike.
  try { budget.finish(id, outcome, receipt); } catch { outcome = "failed"; }
  if (res.destroyed) return;
  if (!streamed) return refuse(res, 502, "Provider did not deliver a measured reply");
  res.end(outcome === "completed" ? "data: [DONE]\n\n" : 'data: {"error":{"message":"Provider interrupted the reply"}}\n\n');
}

export function createShim(config, fetchImpl = fetch, now = Date.now) {
  check(config.key, "PHALA_AI_API_KEY is required");
  const budget = new PhalaBudget(config, now);
  let checks = 0;
  const server = createServer(async (req, res) => {
    try {
      const path = (req.url || "").split("?")[0];
      if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
        checks++;
        if (!budget.totals().ok) return refuse(res, 503, "Provider admission paused");
        return reply(res, 200, { object: "list", data: [{ id: config.model, object: "model", max_model_len: config.context }] });
      }
      if (req.method === "GET" && path === "/health") {
        return reply(res, 200, { ...budget.totals(), model: config.model, local_health_checks: checks });
      }
      if (req.method !== "POST" || !["/v1/chat/completions", "/chat/completions"].includes(path)) return refuse(res, 404, "Not found");
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        if ((size += chunk.length) > MAX_BODY) return refuse(res, 413, "Request too large");
        chunks.push(chunk);
      }
      let prepared;
      try { prepared = prepare(Buffer.concat(chunks), config); } catch { return refuse(res, 400, "Invalid bounded request"); }
      if (res.destroyed) return;
      const id = budget.reserve(prepared.estimate, req.headers["x-starcast-channel-id"], req.headers["x-starcast-local-test"] === "1");
      if (!id) {
        res.setHeader("retry-after", "300");
        return refuse(res, 429, "Provider admission paused or allowance exhausted");
      }
      await forward(req, res, config, budget, fetchImpl, prepared.body, id);
    } catch {
      if (!res.headersSent && !res.destroyed) refuse(res, 503, "Provider accounting unavailable");
      else res.destroy();
    }
  });
  server.on("close", () => budget.close());
  server.headersTimeout = 60_000;
  server.requestTimeout = 120_000;
  return server;
}

function main() {
  const config = settings();
  const [command, ...args] = process.argv.slice(2);
  if (command === "initialize") {
    const { values } = parseArgs({ args, options: { apply: { type: "boolean" } } });
    if (values.apply) new PhalaBudget(config).close();
    return console.log(JSON.stringify({ applied: !!values.apply, initialized: existsSync(join(config.dir, "initialized")) }));
  }
  if (command === "report" && !args.length) return console.log(JSON.stringify(report(config.dir)));
  if (command === "review") {
    const { values } = parseArgs({ args, options: {
      attempt: { type: "string" }, evidence: { type: "string" }, apply: { type: "boolean" },
    } });
    const row = report(config.dir).attempts.find((entry) => entry.id === values.attempt);
    check(row?.invoice && !row.review && actual(row) > BigInt(row.held_nusd) && values.evidence);
    if (values.apply) {
      const budget = new PhalaBudget(config);
      try { budget.review(row.id, values.evidence); } finally { budget.close(); }
    }
    return console.log(JSON.stringify({ attempt: row.id, held_nusd: row.held_nusd, invoice_nusd: row.invoice.nusd, applied: !!values.apply }));
  }
  if (command === "reconcile") {
    const { values } = parseArgs({ args, options: {
      attempt: { type: "string" }, "cost-micro": { type: "string" }, evidence: { type: "string" }, apply: { type: "boolean" },
    } });
    const row = report(config.dir).attempts.find((entry) => entry.id === values.attempt);
    check(row && !row.invoice && amount(values["cost-micro"]) && values.evidence);
    if (values.apply) {
      const budget = new PhalaBudget(config);
      try { budget.reconcile(row.id, values["cost-micro"], values.evidence); } finally { budget.close(); }
    }
    return console.log(JSON.stringify({ attempt: row.id, held_nusd: row.held_nusd, cost_micro: values["cost-micro"], applied: !!values.apply }));
  }
  check(command === undefined && existsSync(join(config.dir, "initialized")) && existsSync(file(config.dir)));
  const server = createShim(config);
  server.listen(config.port, config.host, () => console.log("[phala-shim] loopback service started"));
  for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, () => server.close());
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { main(); } catch {
    console.error("[phala-shim] Check provider settings, command arguments, writer ownership and the local journal. No new request admitted.");
    process.exitCode = 2;
  }
}
