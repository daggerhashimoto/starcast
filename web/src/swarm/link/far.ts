/** The end of a bridge that is in a worker. See `bridge.ts`. */
import { Port } from "../port.ts";
import { type Hearing, Wire } from "./wire.ts";

/** By which way messages go. The page says so once somebody on the other side listens. */
export type Way =
  /** The worker sends by this channel, or the other side does. No message may have more than `longest` bytes. */
  | { channel: RTCDataChannel; isOut: boolean; longest: number }
  /** The worker has to send everything to the page. */
  | { channel: null };

/** How often the page hears that the other side is alive, in ms. */
const BEAT = 1_000;

/** Sends bytes to the other end. They move there instead of being copied, so they must not share a buffer. */
export function post(port: MessagePort, bytes: Uint8Array): void {
  const own = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
  port.postMessage(own, [own.buffer as ArrayBuffer]);
}

/** It also talks to a `LocalPort`, if that one speaks first. */
export class FarPort extends Port {
  readonly #page: MessagePort;
  /** What it sends by. Null as long as nobody listens on the other side. */
  #way: Wire | "page" | null = null;
  /** What it wanted to send before. */
  #early: Uint8Array[] = [];
  /** When the page last heard that the other side is alive. */
  #told = -Infinity;
  readonly #hearing: Hearing = {
    alive: () => {
      const now = performance.now();
      if (now - this.#told < BEAT) return;
      this.#told = now;
      this.#page.postMessage("pong");
    },
    message: (bytes) => this.deliver(bytes),
    word: (word) => this.#page.postMessage(word),
    broken: () => this.#page.postMessage("bye"),
  };

  constructor(page: MessagePort) {
    super();
    this.#page = page;
    page.onmessage = ({ data }: MessageEvent<Uint8Array | Way>) => {
      if (!(data instanceof Uint8Array)) return this.#take(data);
      if (data.length === 0) return this.close();
      // Whoever speaks also listens, and a bridge would have given it a channel by now.
      if (this.#way === null) this.#take({ channel: null });
      this.deliver(data);
    };
  }

  /** The bytes belong to the port from now on. */
  send(bytes: Uint8Array): void {
    if (this.ended || bytes.length === 0) return;
    if (this.#way === null) this.#early.push(bytes);
    else if (this.#way === "page") post(this.#page, bytes);
    else this.#way.send(bytes);
  }

  /** What was sent before still arrives, unless nobody has listened yet. */
  close(): void {
    if (this.ended) return;
    if (this.#way instanceof Wire) this.#way.send("bye");
    this.#page.postMessage(new Uint8Array());
    // Otherwise a channel may be on its way to here, and the other side waits for a goodbye on it.
    if (this.#way !== null) this.#page.close();
    this.finish();
  }

  #take(way: Way): void {
    if (way.channel === null) this.#way = "page";
    else {
      const wire = new Wire(way.channel, way.longest, this.#hearing);
      if (!way.isOut) return;
      // The page did not know yet that this is over.
      if (this.ended) return wire.send("bye");
      this.#way = wire;
    }
    for (const bytes of this.#early.splice(0)) this.send(bytes);
  }
}
