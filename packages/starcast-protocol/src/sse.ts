/** Readers for the two streaming body formats: server-sent events and newline-delimited JSON. */

export const SSE_CONTENT_TYPE = "text/event-stream";
export const NDJSON_CONTENT_TYPE = "application/x-ndjson";

/** A line longer than this is not a stream event but an attempt to fill our memory. */
const MAX_LINE_CHARS = 8 * 1024 * 1024;

export async function* decodeUtf8(chunks: AsyncIterable<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder("utf-8");
  for await (const chunk of chunks) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) yield text;
  }
  const rest = decoder.decode();
  if (rest) yield rest;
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
    if (buffered.length > MAX_LINE_CHARS) throw new Error("A line in the stream is too long");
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
      if (size > MAX_LINE_CHARS) throw new Error("An event in the stream is too long");
      data.push(value);
    }
  }
  if (data.length > 0) yield data.join("\n");
}

/** Yields each JSON value of an event stream, whichever of the two formats it came in. */
export async function* readJsonStream(
  chunks: AsyncIterable<string>,
  contentType: string,
  /** Text that ends the stream, such as OpenAI's `[DONE]`. */
  endMarker?: string,
): AsyncGenerator<unknown> {
  const texts = contentType.startsWith(SSE_CONTENT_TYPE) ? readSseData(chunks) : readLines(chunks);
  for await (const text of texts) {
    if (text === endMarker) return;
    if (text.trim() !== "") yield JSON.parse(text);
  }
}

export function formatStreamEvent(event: { type: string }, contentType: string): string {
  const json = JSON.stringify(event);
  return contentType === SSE_CONTENT_TYPE ? `event: ${event.type}\ndata: ${json}\n\n` : `${json}\n`;
}
