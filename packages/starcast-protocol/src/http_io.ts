/** What every HTTP server here does the same way: read a body, answer JSON, stream text. */

import type { IncomingMessage, ServerResponse } from "node:http";
import { ValidationError } from "./validate.js";

export class BodyTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`The body is above ${maxBytes} bytes`);
    this.name = "BodyTooLargeError";
  }
}

/** Refuses anything but UTF-8, since a repaired character would change the hash of the body. */
export async function readTextBody(request: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Without `destroyOnReturn` a refused upload would take the connection, and so the answer, with it.
  const upload: AsyncIterable<Buffer> = request.iterator({ destroyOnReturn: false });
  for await (const chunk of upload) {
    size += chunk.length;
    if (size > maxBytes) throw new BodyTooLargeError(maxBytes);
    chunks.push(chunk);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new ValidationError("The body must be UTF-8");
  }
}

export function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("The body must be JSON");
  }
}

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    // The rest of a refused upload is not worth reading.
    ...(status === 413 ? { connection: "close" } : {}),
  });
  response.end(JSON.stringify(body));
}

/** Sends the head at once and then each piece as it comes, no faster than the reader takes it. */
export async function streamText(
  response: ServerResponse,
  status: number,
  headers: Record<string, string>,
  chunks: AsyncIterable<string>,
): Promise<void> {
  response.writeHead(status, {
    ...headers,
    "cache-control": "no-store",
    "x-accel-buffering": "no",
    "x-content-type-options": "nosniff",
  });
  response.flushHeaders();
  for await (const chunk of chunks) {
    if (response.destroyed) return;
    if (!response.write(chunk)) await drained(response);
  }
  response.end();
}

function drained(response: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      response.off("drain", done);
      response.off("close", done);
      resolve();
    };
    response.on("drain", done);
    response.on("close", done);
  });
}
