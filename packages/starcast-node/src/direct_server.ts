/** Serves buyers without a directory in between, for sellers with an address of their own. */

import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import {
  AUTH_HEADER,
  BodyTooLargeError,
  E2EE_HEADER,
  MAX_BODY_BYTES,
  RESERVE_HEADER,
  SELLER_OPS,
  type SellerOp,
  type SellerTransport,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
  ValidationError,
  readTextBody,
  sendJson,
  streamText,
} from "@starcast/protocol";

export interface DirectServerOptions {
  /** Web apps that may call this server from a browser, such as `https://app.example.com`. */
  corsOrigins?: readonly string[];
}

const CORS_REQUEST_HEADERS = [
  "content-type",
  "accept",
  AUTH_HEADER,
  RESERVE_HEADER,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
  E2EE_HEADER,
];

const CORS_HEADERS = {
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": CORS_REQUEST_HEADERS.join(", "),
  "access-control-expose-headers": `content-type, retry-after, ${E2EE_HEADER}`,
  "access-control-max-age": "600",
};

export function createDirectServer(
  handler: SellerTransport,
  health: () => unknown,
  { corsOrigins = [] }: DirectServerOptions = {},
): Server {
  const origins = new Set(corsOrigins.map(readOrigin));
  return createServer((request, response) => {
    const answer = async (): Promise<void> => {
      if (origins.size > 0 && handleCors(origins, request, response)) return;
      const path = (request.url ?? "/").split("?", 1)[0]!;
      if (request.method === "GET" && path === "/v1/health") return sendJson(response, 200, health());
      const op = SELLER_OPS.find((name) => path === `/v1/${name}`) as SellerOp | undefined;
      if (!op) return sendError(response, 404, "not_found", "No such route");
      if (request.method !== "POST") return sendError(response, 405, "method_not_allowed", "Use POST");

      const body = await readTextBody(request, MAX_BODY_BYTES);
      const headers = Object.fromEntries(
        Object.entries(request.headers).flatMap(([name, v]) => (typeof v === "string" ? [[name, v]] : [])),
      );
      const buyerLeft = new AbortController();
      response.once("close", () => buyerLeft.abort());
      const reply = await handler.request(op, { headers, body, signal: buyerLeft.signal });
      await streamText(response, reply.status, reply.headers, reply.body);
    };
    answer().catch((err: unknown) => {
      if (response.headersSent) response.destroy();
      else if (err instanceof BodyTooLargeError) sendError(response, 413, "body_too_large", err.message);
      else if (err instanceof ValidationError) sendError(response, 400, "invalid_request", err.message);
      else sendError(response, 500, "internal_error", "The seller hit an internal error");
    });
  });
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

/**
 * Puts the CORS headers on `response`, where they stay whatever the answer turns out to be. Returns
 * true if the request was a preflight and is answered already.
 */
function handleCors(origins: ReadonlySet<string>, request: IncomingMessage, response: ServerResponse): boolean {
  response.setHeader("vary", "Origin");
  const { origin } = request.headers;
  const isAllowed = origin !== undefined && origins.has(origin);
  if (isAllowed) {
    response.setHeader("access-control-allow-origin", origin);
    for (const [name, value] of Object.entries(CORS_HEADERS)) response.setHeader(name, value);
  }
  if (request.method !== "OPTIONS" || origin === undefined) return false;
  if (isAllowed) response.writeHead(204).end();
  else sendError(response, 403, "origin_not_allowed", "This origin may not call the server from a browser");
  return true;
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { error: { code, message, retryable: status >= 500 } });
}
