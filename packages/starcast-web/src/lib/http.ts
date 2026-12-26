/** JSON over HTTP from the directory and Points services. */

import { NetworkError } from "./errors.js";
import type { FetchLike } from "./seller_connection.js";
import { type JsonRecord, readRecord } from "./validate.js";

const TIMEOUT_MS = 15_000;

/** A service answered, but not with what was asked for. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    /** `error.code` of the answer, or `unknown`. */
    readonly code: string,
    message: string,
    readonly retryAfterSec: number | null = null,
  ) {
    super(message);
    this.name = "HttpError";
  }
}

export const browserFetch: FetchLike = (url, init) => globalThis.fetch(url, init);

/** `path` starts with a slash. Throws `NetworkError` without an answer and `HttpError` for a bad one. */
export async function requestJson(
  fetch: FetchLike,
  baseUrl: string,
  path: string,
  options: { signal?: AbortSignal; body?: unknown } = {},
): Promise<JsonRecord> {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  const { host } = new URL(baseUrl);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      ...(options.body === undefined
        ? {}
        : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(options.body) }),
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
    });
  } catch (cause) {
    options.signal?.throwIfAborted();
    // Browsers say the same for a server that is down and for one that does not allow this page.
    throw new NetworkError(`Could not reach ${host}`, { cause });
  }
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = (body as { error?: unknown } | null)?.error as { code?: unknown; message?: unknown } | undefined;
    const retryAfter = Number(response.headers.get("retry-after") ?? NaN);
    throw new HttpError(
      response.status,
      typeof error?.code === "string" ? error.code : "unknown",
      typeof error?.message === "string" ? error.message : `${host} answered with HTTP ${response.status}`,
      Number.isFinite(retryAfter) ? retryAfter : null,
    );
  }
  return readRecord(body, `The answer of ${host}`);
}
