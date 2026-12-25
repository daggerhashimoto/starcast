/** A buyer's connection to one seller, the same over a directory tunnel or straight to the seller. */

import {
  E2EE_HEADER,
  E2EE_REPLY,
  E2eeError,
  E2eeResponseDecryptor,
  type E2eeTurn,
  decryptErrorDetails,
} from "./e2ee.js";
import {
  type CloseAck,
  type PluginEvent,
  type SellerOp,
  type StreamEvent,
  type VoucherAck,
  readPluginEvent,
} from "./messages.js";
import { readReceipt } from "./receipt.js";
import { SSE_CONTENT_TYPE, decodeUtf8, readJsonStream } from "./sse.js";
import { type JsonRecord, readRecord } from "./validate.js";

export interface SellerRequest {
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

/** An `infer` or a `close`. */
export interface BuyerRequest extends SellerRequest {
  /** Reads the answer. Needed if, and only if, `headers` hold an `E2EE_HEADER`. It is not sent. */
  e2ee?: E2eeTurn;
}

export interface SellerResponse {
  status: number;
  headers: Record<string, string>;
  body: AsyncIterable<string>;
}

/** Carries one operation to a seller and its answer back. */
export interface SellerTransport {
  request(op: SellerOp, request: SellerRequest): Promise<SellerResponse>;
}

/** The seller, or the directory on the way to it, answered with an error. */
export class SellerResponseError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryable: boolean,
    readonly details: JsonRecord,
  ) {
    super(message);
    this.name = "SellerResponseError";
  }
}

/** POSTs to `<baseUrl>/<op>`. */
export class HttpSellerTransport implements SellerTransport {
  constructor(readonly baseUrl: string) {}

  async request(op: SellerOp, request: SellerRequest): Promise<SellerResponse> {
    const response = await fetch(`${this.baseUrl}/${op}`, {
      method: "POST",
      headers: request.headers,
      body: request.body,
      redirect: "error",
      signal: request.signal ?? null,
    });
    return {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: response.body ? decodeUtf8(response.body) : emptyBody(),
    };
  }
}

async function* emptyBody(): AsyncGenerator<string> {}

const MAX_JSON_REPLY_CHARS = 1024 * 1024;

async function readJsonBody(response: SellerResponse): Promise<JsonRecord> {
  let text = "";
  for await (const chunk of response.body) {
    text += chunk;
    if (text.length > MAX_JSON_REPLY_CHARS) throw new Error("The seller's reply is too long");
  }
  return readRecord(JSON.parse(text), "reply");
}

/**
 * Throws `E2eeError` if the details are encrypted, but not by the seller for this request and code.
 * Without `error.e2ee` nobody vouches for any of it: the seller may not have had the keys yet, or
 * someone on the way made the error up.
 */
async function toError(response: SellerResponse, e2ee?: E2eeTurn): Promise<SellerResponseError> {
  const fallback = `The seller answered with HTTP ${response.status}`;
  let error: JsonRecord;
  try {
    error = readRecord((await readJsonBody(response)).error, "error");
  } catch {
    return new SellerResponseError(response.status, "unknown", fallback, response.status >= 500, {});
  }
  const { code: rawCode, retryable, ...plain } = error;
  const code = typeof rawCode === "string" ? rawCode : "unknown";
  // The message in plain text says no more than the code. The exact one is among the details.
  const { message = plain.message, ...details } =
    e2ee && plain.e2ee !== undefined
      ? decryptErrorDetails(e2ee.keys.errKey, e2ee.context, code, plain.e2ee)
      : plain;
  return new SellerResponseError(
    response.status,
    code,
    typeof message === "string" ? message : fallback,
    retryable === true,
    details,
  );
}

function checkE2ee({ headers, e2ee }: BuyerRequest): void {
  if ((headers[E2EE_HEADER] !== undefined) !== (e2ee !== undefined)) {
    throw new E2eeError("An encrypted request needs both its header and the keys that read its answer");
  }
}

function readStreamEvent(value: unknown): StreamEvent {
  const raw = readRecord(value, "event");
  if (raw.type === "receipt") return { type: "receipt", receipt: readReceipt(raw.receipt) };
  if (raw.type === "error") {
    const error = readRecord(raw.error, "error");
    return {
      type: "error",
      error: {
        code: String(error.code ?? "unknown"),
        message: String(error.message ?? "The seller reported an error"),
        retryable: error.retryable === true,
      },
    };
  }
  return readPluginEvent(value) satisfies PluginEvent;
}

export class SellerConnection {
  constructor(private readonly transport: SellerTransport) {}

  /**
   * Resolves once the seller has accepted the request, which on a new channel means opened it. The
   * reply to an encrypted request must be encrypted as well, or it throws `E2eeError`.
   */
  async infer({ e2ee, ...request }: BuyerRequest): Promise<AsyncGenerator<StreamEvent>> {
    checkE2ee({ e2ee, ...request });
    const response = await this.transport.request("infer", {
      ...request,
      headers: { ...request.headers, accept: SSE_CONTENT_TYPE, "content-type": "application/json" },
    });
    if (response.status !== 200) throw await toError(response, e2ee);
    if (e2ee && response.headers[E2EE_HEADER] !== E2EE_REPLY) {
      void discard(response.body);
      throw new E2eeError("The reply to an encrypted request is not encrypted");
    }
    return readEvents(response, e2ee && new E2eeResponseDecryptor(e2ee.keys.resKey, e2ee.context));
  }

  async sendVoucher(
    body: { voucher?: unknown; topup?: unknown },
    signal?: AbortSignal,
  ): Promise<VoucherAck> {
    const request = { headers: {}, body: JSON.stringify(body), ...(signal ? { signal } : {}) };
    return (await this.#call("voucher", request)) as VoucherAck;
  }

  async close(request: BuyerRequest): Promise<CloseAck> {
    checkE2ee(request);
    return (await this.#call("close", request)) as CloseAck;
  }

  async #call(op: "voucher" | "close", { e2ee, ...request }: BuyerRequest): Promise<unknown> {
    const response = await this.transport.request(op, {
      ...request,
      headers: { ...request.headers, "content-type": "application/json" },
    });
    if (response.status !== 200) throw await toError(response, e2ee);
    return readJsonBody(response);
  }
}

async function* readEvents(
  response: SellerResponse,
  decryptor: E2eeResponseDecryptor | undefined,
): AsyncGenerator<StreamEvent> {
  const contentType = response.headers["content-type"] ?? SSE_CONTENT_TYPE;
  for await (const value of readJsonStream(response.body, contentType)) {
    yield readStreamEvent(decryptor ? decryptor.decrypt(value) : value);
  }
}

/** Ends a stream that nobody will read, so that the seller stops working on it. */
async function discard(body: AsyncIterable<string>): Promise<void> {
  try {
    // A stream only notices that it was left once somebody has begun to read it.
    for await (const _ of body) return;
  } catch {
    // It is over either way.
  }
}
