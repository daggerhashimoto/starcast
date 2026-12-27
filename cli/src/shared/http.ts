/** What the local proxy needs to serve HTTP. */

import crypto from "node:crypto";
import type { IncomingMessage } from "node:http";
import { isStrictLoopbackHost } from "./config.js";

export interface ProxyHttpOptions {
  host?: string;
  port?: number;
  /** Require `Authorization: Bearer <apiKey>` on every request. */
  apiKey?: string;
  /** Web origins explicitly allowed to call the proxy. */
  allowedOrigins?: string[];
}

/** Max JSON request body size (8 MiB gives comfortable headroom up to 256K context + tool schemas). */
const MAX_REQUEST_BODY_BYTES = 8 * 1024 * 1024;
/** Drain up to 64 MiB with zero buffering so HTTP/1.1 clients like undici/fetch read HTTP 413 cleanly. */
const HARD_CUT_BODY_BYTES = 64 * 1024 * 1024;
export class PayloadTooLargeError extends Error {
  readonly hardCut: boolean;
  constructor(maxBytes: number, hardCut = false) {
    super(`Request body exceeds ${Math.round(maxBytes / (1024 * 1024))} MiB limit.`);
    this.name = "PayloadTooLargeError";
    this.hardCut = hardCut;
  }
}

export function isLoopbackUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      isStrictLoopbackHost(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function bearerMatches(header: string | undefined, apiKey: string): boolean {
  const digest = (v: string) => crypto.createHash("sha256").update(v).digest();
  return crypto.timingSafeEqual(digest(header ?? ""), digest(`Bearer ${apiKey}`));
}

export async function readJsonBody(
  req: IncomingMessage,
  maxBytes = MAX_REQUEST_BODY_BYTES,
): Promise<unknown> {
  const hardCutBytes = Math.max(maxBytes * 2, HARD_CUT_BODY_BYTES);
  const contentLength = Number(req.headers["content-length"]);
  const declaredTooLarge = Number.isFinite(contentLength) && contentLength > maxBytes;
  if (Number.isFinite(contentLength) && contentLength > hardCutBytes) {
    req.pause();
    throw new PayloadTooLargeError(maxBytes, true);
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = declaredTooLarge;
    let settled = false;
    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > hardCutBytes) {
        settled = true;
        chunks.length = 0;
        req.pause();
        reject(new PayloadTooLargeError(maxBytes, true));
        return;
      }
      if (total > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("aborted", () => {
      if (settled) return;
      settled = true;
      reject(new Error("Request aborted before body completed."));
    });
    req.on("end", () => {
      if (settled) return;
      settled = true;
      if (tooLarge) {
        reject(new PayloadTooLargeError(maxBytes, false));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err instanceof Error ? err.message : String(err)}`));
      }
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}
