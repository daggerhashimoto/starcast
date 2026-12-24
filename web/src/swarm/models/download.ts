/** Downloads a part of a file, and goes on where it stopped when the connection breaks. */

/** A request is given up when nothing at all has come in for this long, in milliseconds. */
const SILENCE = 15_000;
/** Milliseconds before the first new try. Every other pause is twice as long as the one before. */
const PAUSE = 500;
/** If this much or less is left of an answer that is not needed, it is read all the same. */
const REST = 1 << 20;
/** So much is skipped if a place sends a file from its beginning, no matter what we asked for. */
const SKIP = 20_000_000;

/** What to do when a connection breaks. */
export interface Wait {
  /** It tries again and again until nothing has come for this long, in milliseconds. */
  patience: number;
  signal?: AbortSignal;
  onwait: () => void;
}

/** A place that may have the model cannot be reached, or does not answer properly. */
export class Unreachable extends Error {
  constructor(address: string, status: number) {
    const { host } = new URL(address);
    const offline = globalThis.navigator?.onLine === false;
    const why = status ? `${host} is too busy (${status}).` : `There is no connection to ${host}.`;
    super(offline ? "This device is offline." : why);
    this.name = "Unreachable";
  }
}

/** A place does not have what is wanted. Asking it again would not help. */
export class Missing extends Error {
  constructor(what: string) {
    super(`Nobody has ${what}.`);
    this.name = "Missing";
  }
}

/**
 * Where a host has sent us for a file. Hugging Face does so for every request, but the address is good
 * for an hour and for all parts of the file.
 */
const moved = new Map<string, string>();

/** Reads the bytes `start` to `end - 1` of a file that has `size` bytes. */
export async function* download(
  url: string,
  start: number,
  end: number,
  size: number,
  { patience, signal, onwait }: Wait,
): AsyncGenerator<Uint8Array> {
  let last = performance.now();
  for (let tries = 0; start < end; tries += 1) {
    const address = moved.get(url) ?? url;
    const isAll = start === 0 && end === size;
    let busy = 0;
    let answer: Answer | undefined;
    try {
      answer = await ask(address, isAll ? {} : { Range: `bytes=${start}-${end - 1}` }, signal);
      const { response, read } = answer;
      if (isBusy(response.status)) busy = response.status;
      else if (response.ok || address === url) {
        let skip = startOf(response, url, start);
        if (response.url !== url) moved.set(url, response.url);
        const before = start;
        for (let bytes; start < end && (bytes = await read()); ) {
          const piece = bytes.subarray(skip, skip + end - start);
          skip = Math.max(0, skip - bytes.length);
          if (piece.length === 0) continue;
          start += piece.length;
          tries = 0;
          yield piece;
          last = performance.now();
        }
        if (start === before) throw new Missing(`byte ${start} of ${url}`);
      }
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Missing) throw error;
    } finally {
      await answer?.end();
    }
    if (start === end) return;
    if (address !== url) {
      // It has probably expired. Asking for a new one needs no pause.
      if (moved.get(url) === address) moved.delete(url);
      continue;
    }
    if (performance.now() - last > patience) throw new Unreachable(url, busy);
    onwait();
    await pause(Math.min(PAUSE * 2 ** tries, patience / 4), signal);
  }
}

const isBusy = (status: number) => status === 408 || status === 429 || status >= 500;

/** Looks at an answer and returns how many bytes to skip in it. */
function startOf({ ok, status, headers, body }: Response, url: string, start: number): number {
  // Many sites answer with their start page instead of saying that there is no such file.
  const isPage = headers.get("content-type")?.includes("text/html");
  if (!ok || !body || isPage) throw new Missing(url);
  if (status === 206) {
    const range = headers.get("content-range");
    if (range && !range.startsWith(`bytes ${start}-`)) throw new Missing(`byte ${start} of ${url}`);
    return 0;
  }
  if (start > SKIP) throw new Missing(`byte ${start} of ${url}`);
  return start;
}

interface Answer {
  response: Response;
  /** The next bytes, or nothing at the end. */
  read(): Promise<Uint8Array | undefined>;
  /** Has to be called in any case. */
  end(): Promise<void>;
}

/** When something last came in, for whatever request. They may have to queue for each other. */
let heard = 0;

async function ask(address: string, headers: HeadersInit, signal?: AbortSignal): Promise<Answer> {
  const attempt = new AbortController();
  const inTime = async <T>(work: Promise<T>): Promise<T> => {
    const begin = performance.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      const left = Math.max(begin, heard) + SILENCE - performance.now();
      if (left > 0) timer = setTimeout(check, left);
      else attempt.abort();
    };
    check();
    try {
      const result = await work;
      heard = performance.now();
      return result;
    } finally {
      clearTimeout(timer);
    }
  };
  // What is worth keeping goes into our own cache.
  const init: RequestInit = { headers, signal: either(attempt.signal, signal), cache: "no-store" };
  const response = await inTime(fetch(address, init));
  const reader = response.body?.getReader();
  let isOver = !reader;
  const read = async () => {
    const next = await inTime(reader!.read());
    isOver = next.done;
    return next.value;
  };
  const end = async () => {
    // Browsers list a request as failed if its answer is not read to the end.
    try {
      for (let left = REST; left > 0 && !isOver; ) left -= (await read())?.length ?? 0;
    } catch {
      // It has failed, then.
    }
    if (!isOver) attempt.abort();
  };
  return { response, read, end };
}

/** Waits, but no longer than until the browser says that it is online again. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const over = new AbortController();
    const go = () => {
      clearTimeout(timer);
      over.abort();
      resolve();
    };
    const timer = setTimeout(go, ms);
    signal?.addEventListener("abort", go, { signal: over.signal });
    globalThis.addEventListener?.("online", go, { signal: over.signal });
  });
}

export const either = (one: AbortSignal, other?: AbortSignal) => (other ? AbortSignal.any([one, other]) : one);
