#!/usr/bin/env node
/**
 * Spend-capped, zero-logging HTTP shim between `starcast-node-phala` and Phala Private AI
 * (`https://inference.phala.com/v1`).
 *
 * - Answers `GET /v1/models` and `GET /health` locally (0.1 ms, zero upstream traffic).
 * - Enforces a hard UTC daily request cap + estimated USD spend cap so free Testnet buyers
 *   cannot drain the operator's real Phala balance.
 * - Forwards ONLY `POST /v1/chat/completions` to `${PHALA_BASE_URL}/chat/completions` with
 *   an `Authorization` header built from `PHALA_AI_API_KEY`, unbuffered SSE streaming, and abort propagation.
 * - Never logs prompts, replies, or API keys.
 */

import { createServer } from "node:http";
import { Readable } from "node:stream";

const HOST = process.env.SHIM_HOST || "127.0.0.1";
const PORT = Number(process.env.SHIM_PORT || "8399");
const MODEL_ID = process.env.SHIM_MODEL_ID || "qwen/qwen4-35b-a3b";
const MAX_MODEL_LEN = Number(process.env.SHIM_MAX_MODEL_LEN || "262144");
const PHALA_BASE_URL = (process.env.PHALA_BASE_URL || "https://inference.phala.com/v1").replace(/\/+$/, "");
const PHALA_AI_API_KEY = (process.env.PHALA_AI_API_KEY || "").trim();
const AUTH_SCHEME = "Bearer";
const MAX_BODY_BYTES = 2 * 1024 * 1024;
/** Counted for a request that names no usable limit of its own. */
const UNSTATED_MAX_TOKENS = 32768;
const MAX_DAILY_REQUESTS = readLimit("SHIM_MAX_DAILY_REQUESTS", 250);
const MAX_DAILY_USD = readLimit("SHIM_MAX_DAILY_USD", 0.25);
const INPUT_USD_PER_TOKEN = readLimit("SHIM_INPUT_USD_PER_TOKEN", 0.00000006);
const OUTPUT_USD_PER_TOKEN = readLimit("SHIM_OUTPUT_USD_PER_TOKEN", 0.00000036);

if (!/^https:\/\/(inference\.phala\.com|api\.redpill\.ai)\/v1$/i.test(PHALA_BASE_URL)) {
  console.error("PHALA_BASE_URL must be https://inference.phala.com/v1 or https://api.redpill.ai/v1");
  process.exit(2);
}
if (!PHALA_AI_API_KEY) {
  console.error("PHALA_AI_API_KEY must be set in the environment");
  process.exit(2);
}

const TARGET_CHAT_URL = `${PHALA_BASE_URL}/chat/completions`;

let dayKey = utcDay();
let dailyRequests = 0;
let dailyEstimatedUsd = 0;
let localHealthChecks = 0;
let totalUpstreamRequests = 0;

/** Every comparison with NaN is false, so a typo such as `0,25` would lift the cap. It ends the shim instead. */
function readLimit(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim() === "" ? NaN : Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    console.error(`${name} must be a number of 0 or more, with a point for decimals`);
    process.exit(2);
  }
  return value;
}

function utcDay() {
  return new Date().toISOString().slice(0, 10);
}

function rollDayIfNeeded() {
  const today = utcDay();
  if (today !== dayKey) {
    dayKey = today;
    dailyRequests = 0;
    dailyEstimatedUsd = 0;
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > limit) {
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/** The request is forwarded as it is, so all that it asks for is counted, and the higher of two limits. */
function estimateMaxTurnUsd(bodyBuf) {
  let maxTokens = UNSTATED_MAX_TOKENS;
  try {
    const parsed = JSON.parse(bodyBuf.toString("utf8"));
    const asked = [parsed.max_tokens, parsed.max_completion_tokens]
      .filter((limit) => limit !== undefined && limit !== null)
      .map((limit) => (Number(limit) > 0 ? Number(limit) : UNSTATED_MAX_TOKENS));
    if (asked.length > 0) maxTokens = Math.max(...asked);
  } catch {
    // Not JSON: counted like a request without a limit.
  }
  const estInputTokens = Math.ceil(bodyBuf.length / 3);
  return estInputTokens * INPUT_USD_PER_TOKEN + maxTokens * OUTPUT_USD_PER_TOKEN;
}

const server = createServer(async (req, res) => {
  const path = (req.url || "").split("?")[0];

  if (req.method === "GET" && (path === "/v1/models" || path === "/models")) {
    localHealthChecks += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        object: "list",
        data: [{ id: MODEL_ID, object: "model", max_model_len: MAX_MODEL_LEN }],
      }),
    );
    return;
  }

  if (req.method === "GET" && path === "/health") {
    rollDayIfNeeded();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        model: MODEL_ID,
        upstream: PHALA_BASE_URL,
        utc_day: dayKey,
        daily_requests: dailyRequests,
        max_daily_requests: MAX_DAILY_REQUESTS,
        daily_estimated_usd: Number(dailyEstimatedUsd.toFixed(6)),
        max_daily_usd: MAX_DAILY_USD,
        local_health_checks: localHealthChecks,
        total_upstream_requests: totalUpstreamRequests,
      }),
    );
    return;
  }

  if (req.method !== "POST" || (path !== "/v1/chat/completions" && path !== "/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found" } }));
    return;
  }

  let body;
  try {
    body = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const status = err && typeof err === "object" && "status" in err ? err.status : 400;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : "Bad request" } }));
    return;
  }

  rollDayIfNeeded();
  const estTurnUsd = estimateMaxTurnUsd(body);
  if (dailyRequests >= MAX_DAILY_REQUESTS || dailyEstimatedUsd + estTurnUsd > MAX_DAILY_USD) {
    console.log(
      `${new Date().toISOString()} [phala-shim] 429 daily cap reached (reqs=${dailyRequests}/${MAX_DAILY_REQUESTS}, estUsd=$${dailyEstimatedUsd.toFixed(4)}/$${MAX_DAILY_USD})`,
    );
    res.writeHead(429, { "content-type": "application/json", "retry-after": "300" });
    res.end(JSON.stringify({ error: { message: "Daily Testnet inference cap reached" } }));
    return;
  }

  dailyRequests += 1;
  dailyEstimatedUsd += estTurnUsd;
  const reqNum = ++totalUpstreamRequests;
  const startedAt = Date.now();

  const ac = new AbortController();
  res.on("close", () => {
    if (!res.writableEnded) ac.abort();
  });

  try {
    const upstream = await fetch(TARGET_CHAT_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: req.headers.accept || "text/event-stream",
        authorization: `${AUTH_SCHEME} ${PHALA_AI_API_KEY}`,
        "user-agent": "starcast-node/0.1",
      },
      body,
      redirect: "error",
      signal: ac.signal,
    });

    const ct = upstream.headers.get("content-type") || "application/json";
    const receiptId = upstream.headers.get("x-receipt-id") || "-";
    res.writeHead(upstream.status, {
      "content-type": ct,
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    });

    if (!upstream.body) {
      res.end();
      console.log(
        `${new Date().toISOString()} [phala-shim] #${reqNum} <- HTTP ${upstream.status} empty (${Date.now() - startedAt}ms, receipt=${receiptId})`,
      );
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", (err) => {
      if (!ac.signal.aborted) {
        console.error(`${new Date().toISOString()} [phala-shim] #${reqNum} stream error: ${err.message}`);
      }
      if (!res.writableEnded) res.end();
    });
    res.on("finish", () => {
      console.log(
        `${new Date().toISOString()} [phala-shim] #${reqNum} <- HTTP ${upstream.status} done (${Date.now() - startedAt}ms, receipt=${receiptId}, day_reqs=${dailyRequests})`,
      );
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (ac.signal.aborted) {
      console.log(`${new Date().toISOString()} [phala-shim] #${reqNum} aborted by client (${Date.now() - startedAt}ms)`);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${new Date().toISOString()} [phala-shim] #${reqNum} upstream error (${Date.now() - startedAt}ms): ${msg}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Phala TEE upstream unreachable" } }));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  console.log(
    `${new Date().toISOString()} [phala-shim] listening on http://${HOST}:${PORT} -> ${new URL(PHALA_BASE_URL).host} (model=${MODEL_ID}, cap=${MAX_DAILY_REQUESTS} reqs/$${MAX_DAILY_USD}/day)`,
  );
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
