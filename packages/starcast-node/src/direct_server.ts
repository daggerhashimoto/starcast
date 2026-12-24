/** Serves buyers without a directory in between, for sellers with an address of their own. */

import { type Server, type ServerResponse, createServer } from "node:http";
import {
  BodyTooLargeError,
  MAX_BODY_BYTES,
  SELLER_OPS,
  type SellerOp,
  type SellerTransport,
  ValidationError,
  readTextBody,
  sendJson,
  streamText,
} from "@starcast/protocol";

export function createDirectServer(handler: SellerTransport, health: () => unknown): Server {
  return createServer((request, response) => {
    const answer = async (): Promise<void> => {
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

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { error: { code, message, retryable: status >= 500 } });
}
