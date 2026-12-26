/** Lets the web apps that an operator names call this server from a browser, and no others. */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  AUTH_HEADER,
  E2EE_HEADER,
  RESERVE_HEADER,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
  ValidationError,
  sendJson,
} from "@starcast/protocol";

const REQUEST_HEADERS = [
  "content-type",
  "accept",
  AUTH_HEADER,
  RESERVE_HEADER,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
  E2EE_HEADER,
];

const ALLOWED_HEADERS = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": REQUEST_HEADERS.join(", "),
  "access-control-expose-headers": `content-type, retry-after, ${E2EE_HEADER}`,
  "access-control-max-age": "600",
};

export const ORIGIN_NOT_ALLOWED = {
  code: "origin_not_allowed",
  message: "This origin may not call the server from a browser",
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
   * False for a web page that was not named. Browsers send some requests of any page without asking
   * first, and only keep the answer from it, so what must not happen has to be refused here.
   */
  allows({ headers: { origin } }: IncomingMessage): boolean {
    return origin === undefined || this.#origins.has(origin);
  }

  /**
   * Puts the CORS headers on `response`, where they stay whatever the answer turns out to be. Returns
   * true if the request was a preflight and is answered already.
   */
  handle(request: IncomingMessage, response: ServerResponse): boolean {
    if (this.#origins.size === 0) return false;
    response.setHeader("vary", "Origin");
    const { origin } = request.headers;
    const isAllowed = origin !== undefined && this.allows(request);
    if (isAllowed) {
      response.setHeader("access-control-allow-origin", origin);
      for (const [name, value] of Object.entries(ALLOWED_HEADERS)) response.setHeader(name, value);
    }
    if (request.method !== "OPTIONS" || origin === undefined) return false;
    if (isAllowed) {
      response.writeHead(204).end();
    } else {
      sendJson(response, 403, { error: { ...ORIGIN_NOT_ALLOWED, retryable: false } });
    }
    return true;
  }
}
