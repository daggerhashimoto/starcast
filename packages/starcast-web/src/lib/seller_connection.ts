/**
 * HTTP from a browser to one seller, through the directory's tunnel or straight to the seller. It
 * reads what comes back, and decrypts it if the request was encrypted.
 */

import {
  E2EE_HEADER,
  E2EE_REPLY,
  E2eeError,
  E2eeResponseDecryptor,
  type E2eeTurn,
  decryptErrorDetails,
} from "./e2ee.js";
import { NetworkError, ReplyError, SellerResponseError, isAbort } from "./errors.js";
import type { SignedOfferingManifest } from "./manifest.js";
import { type CloseAck, type StreamEvent, type VoucherAck, readCloseAck, readStreamEvent, readVoucherAck } from "./protocol.js";
import { type JsonRecord, readRecord } from "./validate.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export type SellerOp = "infer" | "voucher" | "close";

export interface SellerRequest {
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
  /** Reads the answer. Set if, and only if, `headers` hold an `E2EE_HEADER`. It is not sent. */
  e2ee?: E2eeTurn;
}

/** Sellers send a sign of life every 15 seconds, also while they open a channel on the ledger. */
const IDLE_TIMEOUT_MS = 90_000;
/** Opening a channel takes a transaction or two before the first byte. */
const FIRST_BYTE_TIMEOUT_MS = 120_000;
const MAX_JSON_REPLY_CHARS = 1024 * 1024;
/** A line longer than this is not a stream event but an attempt to fill our memory. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;

/** Where a seller takes requests: `<this>/infer`, `<this>/voucher` and `<this>/close`. */
export function sellerBaseUrl(manifest: SignedOfferingManifest, directoryUrl: string): string {
  return manifest.endpoint_mode === "direct"
    ? `${manifest.endpoint_url}/v1`
    : `${directoryUrl}/v1/route/${manifest.seller_ed25519_pk}`;
}

export class SellerConnection {
  constructor(
    readonly baseUrl: string,
    private readonly fetch: FetchLike = (url, init) => globalThis.fetch(url, init),
  ) {}

  /**
   * Resolves once the seller has accepted the request, which on a new channel means opened it. The
   * reply to an encrypted request must be encrypted as well, or it throws `E2eeError`.
   */
  async infer(request: SellerRequest): Promise<AsyncGenerator<StreamEvent>> {
    const { e2ee } = request;
    const response = await this.#post("infer", request, { accept: "text/event-stream" });
    if (!response.ok) throw await toError(response, request);
    if (!e2ee) return readEvents(response, request.signal);
    // A browser hides this header if the server does not expose it, which looks like a downgrade and
    // has to be treated as one.
    if (response.headers.get(E2EE_HEADER) !== E2EE_REPLY) {
      await discard(response);
      throw new E2eeError("downgraded", "The reply to an encrypted request is not encrypted");
    }
    return readEvents(response, request.signal, new E2eeResponseDecryptor(e2ee.keys.resKey, e2ee.context));
  }

  async sendVoucher(body: { voucher?: unknown; topup?: unknown }, signal?: AbortSignal): Promise<VoucherAck> {
    const request = { headers: {}, body: JSON.stringify(body), ...(signal ? { signal } : {}) };
    return readVoucherAck(await this.#call("voucher", request));
  }

  async close(request: SellerRequest): Promise<CloseAck> {
    return readCloseAck(await this.#call("close", request));
  }

  async #call(op: SellerOp, request: SellerRequest): Promise<JsonRecord> {
    const response = await this.#post(op, request);
    if (!response.ok) throw await toError(response, request);
    return readJsonBody(response, request.signal);
  }

  async #post(op: SellerOp, request: SellerRequest, headers: Record<string, string> = {}): Promise<Response> {
    if ((request.headers[E2EE_HEADER] !== undefined) !== (request.e2ee !== undefined)) {
      throw new E2eeError("downgraded", "An encrypted request needs both its header and the keys for its answer");
    }
    const timeout = new AbortController();
    const timer = setTimeout(() => timeout.abort(), FIRST_BYTE_TIMEOUT_MS);
    const signals = [timeout.signal, ...(request.signal ? [request.signal] : [])];
    try {
      return await this.fetch(`${this.baseUrl}/${op}`, {
        method: "POST",
        headers: { ...request.headers, ...headers, "content-type": "application/json" },
        body: request.body,
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.any(signals),
      });
    } catch (err) {
      if (request.signal?.aborted) throw abortError(request.signal);
      if (timeout.signal.aborted) throw new NetworkError("The seller did not answer in time", { cause: err });
      throw new NetworkError("Could not reach the seller", { cause: err });
    } finally {
      clearTimeout(timer);
    }
  }
}

function abortError(signal: AbortSignal): Error {
  return isAbort(signal.reason) ? (signal.reason as Error) : new DOMException("Stopped", "AbortError");
}

/** Ends a stream that nobody will read, so that the seller stops working on it. */
async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => {});
}

/** Stops as soon as `signal` fires, also between two pieces and whatever the seller goes on sending. */
async function* readText(response: Response, signal?: AbortSignal): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  try {
    for (;;) {
      const { done, value } = await readInTime(reader, signal);
      const text = decoder.decode(value, { stream: !done });
      if (text) yield text;
      if (done) return;
    }
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    if (isAbort(err) || err instanceof ReplyError) throw err;
    throw new ReplyError("cut_off", "The connection to the seller was lost", true);
  } finally {
    // Does nothing at the end of the stream. Before it, this tells the seller that nobody is reading.
    await reader.cancel().catch(() => {});
  }
}

async function readInTime<T>(reader: ReadableStreamDefaultReader<T>, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const tooLate = new Promise<never>((_, reject) => {
    const error = new ReplyError("timeout", "The seller stopped sending", true);
    timer = setTimeout(() => reject(error), IDLE_TIMEOUT_MS);
    stop = () => reject(signal!.reason as Error);
    signal?.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([reader.read(), tooLate]);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

async function readJsonBody(response: Response, signal?: AbortSignal): Promise<JsonRecord> {
  let text = "";
  for await (const chunk of readText(response, signal)) {
    text += chunk;
    if (text.length > MAX_JSON_REPLY_CHARS) throw new ReplyError("bad_stream", "The seller's reply is too long");
  }
  return readRecord(JSON.parse(text), "reply");
}

/**
 * Throws `E2eeError` if the details are encrypted, but not by the seller for this request and code.
 * Without `error.e2ee` nobody vouches for any of it: the seller may not have had the keys yet, or
 * someone on the way made the error up.
 */
async function toError(
  response: Response,
  { e2ee, signal }: Pick<SellerRequest, "e2ee" | "signal">,
): Promise<SellerResponseError> {
  const fallback = `The seller answered with HTTP ${response.status}`;
  let error: JsonRecord;
  try {
    error = readRecord((await readJsonBody(response, signal)).error, "error");
  } catch (err) {
    if (isAbort(err)) throw err;
    return new SellerResponseError(response.status, "unknown", fallback, response.status >= 500, {});
  }
  const { code: rawCode, retryable, ...plain } = error;
  const code = typeof rawCode === "string" ? rawCode : "unknown";
  // The message in plain text says no more than the code. The exact one is among the details.
  const { message = plain.message, ...details } =
    e2ee && plain.e2ee !== undefined
      ? await decryptErrorDetails(e2ee.keys.errKey, e2ee.context, code, plain.e2ee)
      : plain;
  return new SellerResponseError(
    response.status,
    code,
    typeof message === "string" ? message : fallback,
    retryable === true,
    details,
  );
}

async function* readLines(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let buffered = "";
  for await (const chunk of chunks) {
    buffered += chunk;
    let start = 0;
    for (let end = buffered.indexOf("\n"); end !== -1; end = buffered.indexOf("\n", start)) {
      yield buffered.slice(start, end).replace(/\r$/, "");
      start = end + 1;
    }
    buffered = buffered.slice(start);
    if (buffered.length > MAX_LINE_CHARS) throw new ReplyError("bad_stream", "A line in the stream is too long");
  }
  if (buffered) yield buffered.replace(/\r$/, "");
}

/** Yields the `data` of each server-sent event. The last one counts even without a blank line. */
export async function* readSseData(chunks: AsyncIterable<string>): AsyncGenerator<string> {
  let data: string[] = [];
  let size = 0;
  for await (const line of readLines(chunks)) {
    if (line === "") {
      if (data.length > 0) yield data.join("\n");
      data = [];
      size = 0;
    } else if (line.startsWith("data:")) {
      const value = line.slice(line.startsWith("data: ") ? 6 : 5);
      size += value.length;
      if (size > MAX_LINE_CHARS) throw new ReplyError("bad_stream", "An event in the stream is too long");
      data.push(value);
    }
  }
  if (data.length > 0) yield data.join("\n");
}

async function* readEvents(
  response: Response,
  signal?: AbortSignal,
  decryptor?: E2eeResponseDecryptor,
): AsyncGenerator<StreamEvent> {
  for await (const data of readSseData(readText(response, signal))) {
    let value: unknown;
    try {
      value = JSON.parse(data);
    } catch {
      throw new ReplyError("bad_stream", "The seller sent an event that is not valid JSON");
    }
    yield readStreamEvent(decryptor ? await decryptor.decrypt(value) : value);
  }
}
