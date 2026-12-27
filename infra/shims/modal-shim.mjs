#!/usr/bin/env node
/**
 * Zero-idle-wake HTTP shim between `starcast-node` and a scale-to-zero Modal `@app.server` vLLM endpoint.
 *
 * - Answers `GET /v1/models` and `GET /health` locally (0.1 ms, zero Modal traffic) so
 *   `starcast-node`'s 60-second heartbeat never wakes the Modal L4 GPU.
 * - Proxies `POST /v1/chat/completions` to `${MODAL_BASE_URL}/v1/chat/completions` with
 *   an `Authorization` header built from `VLLM_API_KEY`, automatic retry on Modal's `503` wake-from-zero
 *   response (up to 90s), unbuffered SSE streaming, and client-disconnect abort propagation.
 * - Rejects all other paths with 404 so probes/scanners cannot wake Modal unexpectedly.
 */

import { createServer } from "node:http";
import { Readable } from "node:stream";

const HOST = process.env.SHIM_HOST || "127.0.0.1";
const PORT = Number(process.env.SHIM_PORT || "8398");
const MODEL_ID = process.env.SHIM_MODEL_ID || "Qwen/Qwen3-8B";
const MAX_MODEL_LEN = Number(process.env.SHIM_MAX_MODEL_LEN || "16384");
const MODAL_BASE_URL = (process.env.MODAL_BASE_URL || "").replace(/\/+$/, "");
const VLLM_API_KEY = (process.env.VLLM_API_KEY || "").trim();
const AUTH_SCHEME = "Bearer";
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const WAKE_RETRY_DEADLINE_MS = Number(process.env.SHIM_WAKE_RETRY_MS || "95000");
const WAKE_RETRY_INTERVAL_MS = 1000;

// Only a plain host: `fetch` repeats a URL with a user name or password in its error, which is logged.
if (!/^https:\/\/[a-z0-9.-]+\.modal\.(run|direct)(\/v1)?$/i.test(MODAL_BASE_URL)) {
  console.error("MODAL_BASE_URL must be an https://*.modal.run or https://*.modal.direct URL");
  process.exit(2);
}
if (!VLLM_API_KEY) {
  console.error("VLLM_API_KEY must be set in the environment");
  process.exit(2);
}

const TARGET_CHAT_URL = MODAL_BASE_URL.endsWith("/v1")
  ? `${MODAL_BASE_URL}/chat/completions`
  : `${MODAL_BASE_URL}/v1/chat/completions`;

let localHealthChecks = 0;
let modalRequests = 0;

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

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function fetchWithWakeRetry(body, accept, signal, reqNum) {
  const deadline = Date.now() + WAKE_RETRY_DEADLINE_MS;
  let retries = 0;
  for (;;) {
    let upstream;
    try {
      upstream = await fetch(TARGET_CHAT_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept,
          authorization: `${AUTH_SCHEME} ${VLLM_API_KEY}`,
        },
        body,
        redirect: "error",
        signal,
      });
    } catch (err) {
      if (signal.aborted || Date.now() >= deadline) throw err;
      retries += 1;
      if (retries === 1) {
        console.log(`${new Date().toISOString()} [shim] #${reqNum} Modal connect retry (${err.message})`);
      }
      await sleep(WAKE_RETRY_INTERVAL_MS, signal);
      continue;
    }

    if (upstream.status === 503 && Date.now() < deadline) {
      await upstream.body?.cancel().catch(() => {});
      retries += 1;
      if (retries === 1) {
        console.log(`${new Date().toISOString()} [shim] #${reqNum} Modal waking from 0 (HTTP 503), retrying...`);
      }
      await sleep(WAKE_RETRY_INTERVAL_MS, signal);
      continue;
    }
    return { upstream, retries };
  }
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
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        model: MODEL_ID,
        local_health_checks: localHealthChecks,
        modal_requests: modalRequests,
      }),
    );
    return;
  }

  if (req.method !== "POST" || (path !== "/v1/chat/completions" && path !== "/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "Not found" } }));
    return;
  }

  const startedAt = Date.now();
  const reqNum = ++modalRequests;
  let body;
  try {
    body = await readBody(req, MAX_BODY_BYTES);
  } catch (err) {
    const status = err && typeof err === "object" && "status" in err ? err.status : 400;
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: err instanceof Error ? err.message : "Bad request" } }));
    return;
  }

  const ac = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) ac.abort();
  };
  res.on("close", onClose);

  console.log(`${new Date().toISOString()} [shim] #${reqNum} -> Modal infer (${body.length}B)`);
  try {
    const { upstream, retries } = await fetchWithWakeRetry(
      body,
      req.headers.accept || "text/event-stream",
      ac.signal,
      reqNum,
    );

    const ct = upstream.headers.get("content-type") || "application/json";
    res.writeHead(upstream.status, {
      "content-type": ct,
      "cache-control": "no-cache",
      "x-accel-buffering": "no",
    });

    if (!upstream.body) {
      res.end();
      console.log(
        `${new Date().toISOString()} [shim] #${reqNum} <- HTTP ${upstream.status} empty (${Date.now() - startedAt}ms, retries=${retries})`,
      );
      return;
    }

    const nodeStream = Readable.fromWeb(upstream.body);
    nodeStream.on("error", (err) => {
      if (!ac.signal.aborted) {
        console.error(`${new Date().toISOString()} [shim] #${reqNum} stream error: ${err.message}`);
      }
      if (!res.writableEnded) res.end();
    });
    res.on("finish", () => {
      console.log(
        `${new Date().toISOString()} [shim] #${reqNum} <- HTTP ${upstream.status} done (${Date.now() - startedAt}ms, retries=${retries})`,
      );
    });
    nodeStream.pipe(res);
  } catch (err) {
    if (ac.signal.aborted) {
      console.log(`${new Date().toISOString()} [shim] #${reqNum} aborted by client (${Date.now() - startedAt}ms)`);
      return;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`${new Date().toISOString()} [shim] #${reqNum} upstream error (${Date.now() - startedAt}ms): ${msg}`);
    if (!res.headersSent) {
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "Modal upstream unreachable" } }));
    } else if (!res.writableEnded) {
      res.end();
    }
  }
});

server.requestTimeout = 0;
server.headersTimeout = 60_000;
server.keepAliveTimeout = 65_000;

server.listen(PORT, HOST, () => {
  // The address of the endpoint is private, so the log only says that there is one.
  console.log(
    `${new Date().toISOString()} [shim] listening on http://${HOST}:${PORT} -> [configured] (model=${MODEL_ID})`,
  );
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close(() => process.exit(0));
  });
}
