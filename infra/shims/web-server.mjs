#!/usr/bin/env node
/** Hardened static SPA HTTP server for Starcast v2 Web (`app.0ai.run`). */

import { createReadStream } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, posix, resolve, sep } from "node:path";
import { pipeline } from "node:stream";

const HOST = process.env.WEB_HOST || "127.0.0.1";
const PORT = Number(process.env.WEB_PORT || "8392");
const ROOT_DIR = await realpath(process.env.WEB_ROOT || "/opt/starcast-directory/app/web-dist");
const INDEX_FILE = resolve(ROOT_DIR, "index.html");

// The same as in `packages/starcast-web/index.html`, and `frame-ancestors`, which only a header can set.
const CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://directory.0ai.run https://points.0ai.run https://starcast-gateway.0ai.run https://soroban-testnet.stellar.org https://horizon-testnet.stellar.org https://friendbot.stellar.org",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const SECURITY_HEADERS = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": CSP,
});

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".wasm": "application/wasm",
  ".txt": "text/plain; charset=utf-8",
});

function sendText(res, status, body, extraHeaders = {}) {
  const buf = Buffer.from(body, "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": String(buf.length),
    "Cache-Control": "no-store",
    ...extraHeaders,
  });
  res.end(buf);
}

async function serveFile(req, res, filePath, cacheControl) {
  const st = await lstat(filePath);
  if (!st.isFile()) return false;
  const real = await realpath(filePath);
  if (real !== ROOT_DIR && !real.startsWith(ROOT_DIR + sep)) return false;

  const etag = `"${st.size.toString(16)}-${Math.trunc(st.mtimeMs).toString(16)}"`;
  const contentType = MIME_TYPES[extname(real).toLowerCase()] || "application/octet-stream";
  const headers = {
    ...SECURITY_HEADERS,
    "Content-Type": contentType,
    "Cache-Control": cacheControl,
    ETag: etag,
  };

  if (req.headers["if-none-match"] === etag) {
    res.writeHead(304, headers);
    res.end();
    return true;
  }

  headers["Content-Length"] = String(st.size);
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return true;
  }

  // Closes the file when the client goes away, and the connection when the file cannot be read. The
  // status is sent by then, so there is nothing else to tell the client.
  pipeline(createReadStream(real), res, () => {});
  return true;
}

const server = createServer(async (req, res) => {
  try {
    const method = req.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      sendText(res, 405, "Method Not Allowed", { Allow: "GET, HEAD" });
      return;
    }

    const rawUrl = req.url || "/";
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    let decoded;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      sendText(res, 400, "Bad Request");
      return;
    }
    if (decoded.includes("\0") || decoded.includes("\\") || decoded.split("/").includes("..")) {
      sendText(res, 400, "Bad Request");
      return;
    }

    const normalized = posix.normalize(decoded);
    if (!normalized.startsWith("/") || normalized.split("/").includes("..")) {
      sendText(res, 400, "Bad Request");
      return;
    }

    if (normalized === "/" || normalized === "/index.html") {
      const ok = await serveFile(req, res, INDEX_FILE, "no-cache");
      if (!ok) sendText(res, 404, "Not Found");
      return;
    }

    const rel = normalized.slice(1);
    const candidate = resolve(ROOT_DIR, rel);
    if (!candidate.startsWith(ROOT_DIR + sep)) {
      sendText(res, 403, "Forbidden");
      return;
    }

    const isHashedAsset = normalized.startsWith("/assets/");
    try {
      const served = await serveFile(
        req,
        res,
        candidate,
        isHashedAsset ? "public, max-age=31536000, immutable" : "no-cache",
      );
      if (served) return;
    } catch (err) {
      if (err && err.code !== "ENOENT" && err.code !== "ENOTDIR") throw err;
    }

    // Do not serve SPA HTML for missing asset files or explicit file extensions.
    if (isHashedAsset || extname(normalized) !== "") {
      sendText(res, 404, "Not Found");
      return;
    }

    const ok = await serveFile(req, res, INDEX_FILE, "no-cache");
    if (!ok) sendText(res, 404, "Not Found");
  } catch (err) {
    console.error("starcast-web error:", err instanceof Error ? err.message : String(err));
    if (!res.headersSent) sendText(res, 500, "Internal Server Error");
    else res.destroy();
  }
});

server.headersTimeout = 10_000;
server.requestTimeout = 15_000;
server.keepAliveTimeout = 5_000;

server.listen(PORT, HOST, () => {
  console.log(`${new Date().toISOString()} starcast-web listening on http://${HOST}:${server.address().port} serving ${ROOT_DIR}`);
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.once(sig, () => {
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5_000).unref();
  });
}
