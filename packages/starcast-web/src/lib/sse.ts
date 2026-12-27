/** Reads a reply while it is on its way, as text and as server-sent events. */

import { ReplyError, isAbort } from "./errors.js";

/** Who is to blame in an error. */
type Sender = "seller" | "relay";

/** Both send a sign of life every 15 seconds, also while a channel is opened on the ledger. */
const IDLE_TIMEOUT_MS = 90_000;
/** A line longer than this is not a stream event but an attempt to fill our memory. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;

export function abortError(signal: AbortSignal): Error {
  return isAbort(signal.reason) ? (signal.reason as Error) : new DOMException("Stopped", "AbortError");
}

/** Stops as soon as `signal` fires, also between two pieces and whatever the server goes on sending. */
export async function* readText(response: Response, sender: Sender, signal?: AbortSignal): AsyncGenerator<string> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8");
  try {
    for (;;) {
      const { done, value } = await readInTime(reader, sender, signal);
      const text = decoder.decode(value, { stream: !done });
      if (text) yield text;
      if (done) return;
    }
  } catch (err) {
    if (signal?.aborted) throw abortError(signal);
    if (isAbort(err) || err instanceof ReplyError) throw err;
    throw new ReplyError("cut_off", `The connection to the ${sender} was lost`, true);
  } finally {
    // Does nothing at the end of the stream. Before it, this tells the server that nobody is reading.
    await reader.cancel().catch(() => {});
  }
}

async function readInTime<T>(reader: ReadableStreamDefaultReader<T>, sender: Sender, signal?: AbortSignal) {
  signal?.throwIfAborted();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop = () => {};
  const tooLate = new Promise<never>((_, reject) => {
    const error = new ReplyError("timeout", `The ${sender} stopped sending`, true);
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

/** Yields each server-sent event that has data. The last one counts even without a blank line. */
export async function* readSse(chunks: AsyncIterable<string>): AsyncGenerator<{ event: string; data: string }> {
  let event = "";
  let data: string[] = [];
  let size = 0;
  for await (const line of readLines(chunks)) {
    if (line === "") {
      if (data.length > 0) yield { event, data: data.join("\n") };
      event = "";
      data = [];
      size = 0;
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      const value = line.slice(line.startsWith("data: ") ? 6 : 5);
      size += value.length;
      if (size > MAX_LINE_CHARS) throw new ReplyError("bad_stream", "An event in the stream is too long");
      data.push(value);
    }
  }
  if (data.length > 0) yield { event, data: data.join("\n") };
}
