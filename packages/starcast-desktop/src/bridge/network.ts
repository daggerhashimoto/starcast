/**
 * The page's way to the internet. Every `https:` request of the page's session ends up here instead of
 * on the network, and is sent on only to the hosts that Starcast needs.
 *
 * The page cannot do this itself: the services answer only to `http(s)` origins, never to `app:`. Sent
 * from the main process, a request has no origin at all, which they allow.
 */

import type { Session } from "electron";
import { APP_ORIGIN, APP_SCHEME, NETWORK_HOSTS } from "../shared/origin.js";

export type ForwardFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ForwarderOptions {
  hosts: readonly string[];
  fetch: ForwardFetch;
  /** Fires when the page gives a request up, at any time. */
  givenUp?: (request: Request) => AbortSignal;
}

/** Anything else that a page sends says something about the user, or does not belong in a request. */
const REQUEST_HEADERS = [
  "accept",
  "content-type",
  "x-client-name",
  "x-client-version",
  "x-starcast-auth",
  "x-starcast-e2ee",
  "x-starcast-reserve",
  "x-starcast-topup",
  "x-starcast-voucher",
];
const RESPONSE_HEADERS = ["content-type", "retry-after", "x-starcast-e2ee"];
/** What a page may read is the same as on the website. A hidden `x-starcast-e2ee` would look like a downgrade. */
const CORS = {
  "access-control-allow-origin": APP_ORIGIN,
  "access-control-expose-headers": RESPONSE_HEADERS.join(", "),
};
/** Far above any chat. A page that sends more is broken or hostile. */
const MAX_BODY_BYTES = 32 * 1024 * 1024;

/** `initiatorOrigin` is Electron's own word for who asks. The page has no say in it, unlike `referrer`. */
type PageRequest = Request & { initiatorOrigin?: string | null };

/**
 * Sends the page's requests on, through a session of its own that has no cookies, no cache and no
 * handlers. Call it before the page loads, and only once: a session has one listener for each event.
 */
export function installNetwork(page: Session, outside: Session): void {
  const requests = new PageRequests();
  page.webRequest.onBeforeRequest(({ id, method, url }, answer) => {
    const { protocol } = new URL(url);
    if (protocol === "https:") requests.started(id, method, url);
    answer({ cancel: ![`${APP_SCHEME}:`, "https:", "blob:", "data:", "devtools:"].includes(protocol) });
  });
  page.webRequest.onErrorOccurred(({ id }) => requests.ended(id, true));
  page.webRequest.onCompleted(({ id }) => requests.ended(id, false));
  const forward = createForwarder({
    hosts: NETWORK_HOSTS,
    fetch: (url, init) => outside.fetch(url, init),
    givenUp: (request) => requests.claim(request.method, request.url),
  });
  page.protocol.handle("https", forward);
}

/**
 * Tells which requests the page gave up. Electron does not abort `request.signal` of a protocol handler,
 * so a chat stopped before its first byte, when the seller may still be opening a channel, would run on.
 * `webRequest` does know, but under a number that the handler never sees. Both hear of requests in the
 * same order, so the oldest unclaimed one with the same method and address is the handler's.
 */
export class PageRequests {
  readonly #open = new Map<number, { key: string; abort: AbortController; isClaimed: boolean }>();

  started(id: number, method: string, url: string): void {
    this.#open.set(id, { key: `${method} ${url}`, abort: new AbortController(), isClaimed: false });
  }

  claim(method: string, url: string): AbortSignal {
    for (const request of this.#open.values()) {
      if (request.isClaimed || request.key !== `${method} ${url}`) continue;
      request.isClaimed = true;
      return request.abort.signal;
    }
    return new AbortController().signal;
  }

  ended(id: number, isGivenUp: boolean): void {
    if (isGivenUp) this.#open.get(id)?.abort.abort();
    this.#open.delete(id);
  }
}

export function createForwarder({ hosts, fetch, givenUp }: ForwarderOptions): (request: Request) => Promise<Response> {
  return async (request: PageRequest) => {
    const url = new URL(request.url);
    const pageSignal = givenUp?.(request) ?? request.signal;
    if (request.initiatorOrigin !== APP_ORIGIN) return refuse("Only the app's own page may use the network");
    if (url.protocol !== "https:" || !hosts.includes(url.host) || url.username || url.password) {
      return refuse("This host is not one of Starcast's");
    }
    if (request.method === "OPTIONS") return preflight();
    if (request.method !== "GET" && request.method !== "POST") return refuse("Only GET and POST are sent on");

    const upstream = new AbortController();
    const stop = () => upstream.abort();
    if (pageSignal.aborted) stop();
    pageSignal.addEventListener("abort", stop, { once: true });
    try {
      const body = request.method === "POST" ? await readBody(request) : undefined;
      if (body === null) return refuse("The request is too long", 413);
      const response = await fetch(url.href, {
        method: request.method,
        headers: pick(request.headers, REQUEST_HEADERS),
        ...(body ? { body } : {}),
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: upstream.signal,
      });
      return new Response(response.body && cancelling(response.body, stop), {
        status: response.status,
        headers: { ...pick(response.headers, RESPONSE_HEADERS), ...CORS },
      });
    } catch {
      // The page sees the same as for any host that cannot be reached.
      return Response.error();
    }
  };
}

/** Passes the pieces on as they come. A page that stops reading ends the request to the host as well. */
function cancelling(body: ReadableStream<Uint8Array>, stop: () => void): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel: async () => {
      stop();
      await reader.cancel().catch(() => {});
    },
  });
}

async function readBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function pick(headers: Headers, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = headers.get(name);
      return value === null ? [] : [[name, value]];
    }),
  );
}

function refuse(reason: string, status = 403): Response {
  return new Response(reason, { status, headers: { "content-type": "text/plain" } });
}

function preflight(): Response {
  return new Response(null, {
    status: 204,
    headers: {
      ...CORS,
      "access-control-allow-methods": "GET, POST",
      "access-control-allow-headers": REQUEST_HEADERS.join(", "),
    },
  });
}
