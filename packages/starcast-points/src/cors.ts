/**
 * Lets the web apps that an operator names call this server from a browser, and no others.
 *
 * The same as in `@starcast/directory`, and repeated here so that this package installs on its own.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { ValidationError } from "./json.js";

/** The same headers as for every Starcast server, though this one has nothing to post to. */
const ALLOWED_HEADERS = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "content-type, accept, x-starcast-auth, x-starcast-reserve, x-starcast-topup, x-starcast-voucher, x-starcast-e2ee",
  "access-control-expose-headers": "content-type, retry-after, x-starcast-e2ee",
  "access-control-max-age": "600",
};

/** The origins in `--cors-origins` flags, or else in the environment. Each may list several with commas. */
export function readCorsOrigins(flags: readonly string[], env: string | undefined): string[] {
  return (flags.length > 0 ? flags : [env ?? ""])
    .flatMap((list) => list.split(","))
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map(readOrigin);
}

/** An origin exactly as browsers send it, since it is compared as text. */
function readOrigin(value: string): string {
  const url = URL.canParse(value) ? new URL(value) : null;
  // A URL may have a `*` in its host, which looks like a pattern but would never match anything.
  if (!url || !/^https?:$/.test(url.protocol) || url.origin !== value || value.includes("*")) {
    throw new ValidationError(`CORS origin ${JSON.stringify(value)} must look like https://app.example.com`);
  }
  return value;
}

export class CorsPolicy {
  readonly #origins: ReadonlySet<string>;

  constructor(origins: readonly string[] = []) {
    this.#origins = new Set(origins.map(readOrigin));
  }

  /**
   * Puts the CORS headers on `response`, where they stay whatever the answer turns out to be. Returns
   * true if the request was a preflight and is answered already.
   */
  handle(request: IncomingMessage, response: ServerResponse): boolean {
    if (this.#origins.size === 0) return false;
    response.setHeader("vary", "Origin");
    const { origin } = request.headers;
    const isAllowed = origin !== undefined && this.#origins.has(origin);
    if (isAllowed) {
      response.setHeader("access-control-allow-origin", origin);
      for (const [name, value] of Object.entries(ALLOWED_HEADERS)) response.setHeader(name, value);
    }
    if (request.method !== "OPTIONS" || origin === undefined) return false;
    if (isAllowed) {
      response.writeHead(204).end();
    } else {
      const message = "This origin may not call the server from a browser";
      const error = { code: "origin_not_allowed", message, retryable: false };
      response.writeHead(403, { "content-type": "application/json", "cache-control": "no-store" });
      response.end(JSON.stringify({ error }));
    }
    return true;
  }
}
