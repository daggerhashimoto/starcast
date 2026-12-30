/**
 * Carries buyer requests over the WebSocket that each seller opened to this directory, so sellers
 * behind NAT need no open port. It passes bytes on and never reads prompts or replies.
 */

import { randomBytes } from "node:crypto";
import type { IncomingHttpHeaders, IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import {
  AUTH_HEADER,
  type DirectoryFrame,
  E2EE_HEADER,
  MAX_CLOCK_SKEW_SEC,
  MAX_DIRECTORY_FRAME_BYTES,
  MAX_NODE_FRAME_BYTES,
  type NodeFrame,
  RESERVE_HEADER,
  type SellerOp,
  type SellerRequest,
  type SellerResponse,
  type SellerTransport,
  TOP_UP_HEADER,
  TUNNEL_CLOSE,
  VOUCHER_HEADER,
  parseNodeFrame,
  tunnelIdFor,
  verifyHello,
} from "@starcast/protocol";
import { type RawData, WebSocket, WebSocketServer } from "ws";

export type TunnelErrorCode =
  | "body_too_large"
  | "seller_offline"
  | "seller_timeout"
  | "too_many_streams"
  | "tunnel_error";

export class TunnelError extends Error {
  constructor(
    readonly code: TunnelErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TunnelError";
  }
}

export interface TunnelBrokerOptions {
  /**
   * Names (`host` or `host:port`) that this directory is reached by. A node signs the name it
   * dialled, so a hostile directory cannot pass a node's login on to this one.
   */
  audiences: () => readonly string[];
  now: () => number;
  maxStreamsPerSeller?: number;
  pingIntervalMs?: number;
  /** Lease expiry must not jump when the wall clock changes. */
  leaseClock?: () => number;
  helloTimeoutMs?: number;
  /** Opening a channel on the ledger happens before the head, so this is generous. */
  headTimeoutMs?: number;
  /** Nodes send a keep-alive every 15 seconds. */
  idleTimeoutMs?: number;
  /** The data-directory owner must still hold its writer lock. */
  ownerActive?: () => boolean;
  /** Cancel cached discovery and withdraw prior evidence when the socket changes. */
  onOwnershipChange?: (sellerId: string) => void;
}

/**
 * What a seller gets to see of a request's headers, always in this order. The shopper's requests do not
 * come in over HTTP like those of buyers, and nothing may tell the two apart.
 */
const FORWARDED_REQUEST_HEADERS = [
  "content-type",
  E2EE_HEADER,
  AUTH_HEADER,
  RESERVE_HEADER,
  TOP_UP_HEADER,
  VOUCHER_HEADER,
];
/** Only a reply comes in more than one format. HTTP clients add an `accept` of their own to the rest. */
const FORWARDED_INFER_HEADERS = ["accept", ...FORWARDED_REQUEST_HEADERS];

/** The `headers` that are in `names`, in the order of `names`. */
export function pickHeaders(headers: IncomingHttpHeaders, names: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = headers[name];
      return typeof value === "string" ? [[name, value]] : [];
    }),
  );
}

/** Unread reply text held for one slow buyer. */
const MAX_BUFFERED_CHARS = 8 * 1024 * 1024;

/** One reply on its way: first the head, then text that waits here until the buyer reads it. */
class ReplyStream {
  readonly head: Promise<{ status: number; headers: Record<string, string> }>;
  #settleHead!: {
    resolve: (head: { status: number; headers: Record<string, string> }) => void;
    reject: (err: Error) => void;
  };
  #chunks: string[] = [];
  #buffered = 0;
  #ended = false;
  #error: Error | null = null;
  #wake: (() => void) | null = null;
  #timer: NodeJS.Timeout;

  constructor(
    headTimeoutMs: number,
    private readonly idleTimeoutMs: number,
    /** Called once, when no more frames are wanted. `finished` tells if the seller had ended it. */
    private readonly onDone: (finished: boolean) => void,
  ) {
    this.head = new Promise((resolve, reject) => {
      this.#settleHead = { resolve, reject };
    });
    this.head.catch(() => {});
    this.#timer = this.#startTimer(headTimeoutMs);
  }

  #startTimer(ms: number): NodeJS.Timeout {
    return setTimeout(
      () => this.fail(new TunnelError("seller_timeout", "The seller stopped answering")),
      ms,
    );
  }

  #restartTimer(): void {
    clearTimeout(this.#timer);
    this.#timer = this.#startTimer(this.idleTimeoutMs);
  }

  receive(frame: Exclude<NodeFrame, { type: "hello" }>): void {
    if (this.#ended) return;
    switch (frame.type) {
      case "response_head":
        this.#restartTimer();
        this.#settleHead.resolve({ status: frame.status, headers: frame.headers });
        return;
      case "response_chunk":
        this.#restartTimer();
        this.#buffered += frame.data.length;
        if (this.#buffered > MAX_BUFFERED_CHARS) {
          this.fail(new TunnelError("tunnel_error", "The buyer reads too slowly"));
          return;
        }
        this.#chunks.push(frame.data);
        this.#wake?.();
        return;
      case "response_end":
        this.#finish(null, true);
        return;
      case "response_error":
        this.#finish(new TunnelError("tunnel_error", "The seller broke off the reply"), true);
        return;
    }
  }

  fail(error: Error): void {
    this.#finish(error, false);
  }

  #finish(error: Error | null, bySeller: boolean): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#error = error;
    clearTimeout(this.#timer);
    this.#settleHead.reject(error ?? new TunnelError("tunnel_error", "The seller sent no reply"));
    this.#wake?.();
    this.onDone(bySeller);
  }

  async *body(): AsyncGenerator<string> {
    try {
      for (;;) {
        const chunk = this.#chunks.shift();
        if (chunk !== undefined) {
          this.#buffered -= chunk.length;
          yield chunk;
        } else if (this.#error) {
          throw this.#error;
        } else if (this.#ended) {
          return;
        } else {
          await new Promise<void>((resolve) => {
            this.#wake = resolve;
          });
          this.#wake = null;
        }
      }
    } finally {
      this.fail(new TunnelError("tunnel_error", "The buyer went away"));
    }
  }
}

class SellerTunnel {
  readonly streams = new Map<number, ReplyStream>();
  #nextId = 1;

  constructor(readonly socket: WebSocket, readonly generation: number, public expires: number) {}

  send(frame: DirectoryFrame): void {
    this.socket.send(encodeFrame(frame));
  }

  nextId(): number {
    return this.#nextId++;
  }

  close(error: TunnelError): void {
    for (const stream of [...this.streams.values()]) stream.fail(error);
  }
}

export class TunnelBroker {
  readonly #server = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_NODE_FRAME_BYTES,
    perMessageDeflate: false,
  });
  readonly #tunnels = new Map<string, SellerTunnel>();
  readonly #options: Required<TunnelBrokerOptions>;
  #generation = 0;

  constructor(options: TunnelBrokerOptions) {
    this.#options = {
      maxStreamsPerSeller: 64,
      pingIntervalMs: 25_000,
      leaseClock: () => performance.now(),
      helloTimeoutMs: 10_000,
      headTimeoutMs: 100_000,
      idleTimeoutMs: 60_000,
      ownerActive: () => true,
      onOwnershipChange: () => {},
      ...options,
    };
  }

  get onlineCount(): number {
    return [...this.#tunnels.keys()].filter((seller) => this.isOnline(seller)).length;
  }

  isOnline(sellerId: string): boolean {
    return this.generation(sellerId) !== null;
  }

  generation(sellerId: string): number | null {
    const tunnel = this.#tunnels.get(sellerId);
    if (!tunnel) return null;
    if (this.#options.leaseClock() >= tunnel.expires || !this.#options.ownerActive() ||
        tunnel.socket.readyState !== WebSocket.OPEN) {
      this.#tunnels.delete(sellerId);
      tunnel.close(new TunnelError("seller_offline", "The tunnel lease expired"));
      tunnel.socket.terminate();
      this.#options.onOwnershipChange(sellerId);
      return null;
    }
    return tunnel.generation;
  }

  transportFor(sellerId: string): SellerTransport {
    // Keep every turn and payment of a probe bound to the connection that qualified for it.
    const generation = this.generation(sellerId);
    return { request: (op, request) => this.request(sellerId, op, request, generation) };
  }

  async request(
    sellerId: string,
    op: SellerOp,
    request: Omit<SellerRequest, "headers"> & { headers: IncomingHttpHeaders },
    generation = this.generation(sellerId),
  ): Promise<SellerResponse> {
    const tunnel = this.#tunnels.get(sellerId);
    if (!tunnel || generation === null || generation !== this.generation(sellerId)) {
      throw new TunnelError("seller_offline", "The seller is not connected");
    }
    if (tunnel.streams.size >= this.#options.maxStreamsPerSeller) {
      throw new TunnelError("too_many_streams", "The seller has too many open requests");
    }
    request.signal?.throwIfAborted();

    const id = tunnel.nextId();
    const names = op === "infer" ? FORWARDED_INFER_HEADERS : FORWARDED_REQUEST_HEADERS;
    const headers = pickHeaders(request.headers, names);
    const frame = encodeFrame({ type: "request", id, op, headers, body: request.body });
    const abort = () => stream.fail(new TunnelError("tunnel_error", "The buyer went away"));
    const stream = new ReplyStream(
      this.#options.headTimeoutMs,
      this.#options.idleTimeoutMs,
      (finished) => {
        request.signal?.removeEventListener("abort", abort);
        tunnel.streams.delete(id);
        if (!finished && tunnel.socket.readyState === WebSocket.OPEN) tunnel.send({ type: "cancel", id });
      },
    );
    tunnel.streams.set(id, stream);
    request.signal?.addEventListener("abort", abort, { once: true });
    tunnel.socket.send(frame);
    const head = await stream.head;
    const assertCurrent = () => {
      if (generation !== this.generation(sellerId)) {
        throw new TunnelError("tunnel_error", "The tunnel owner changed during this request");
      }
    };
    assertCurrent();
    return { ...head, body: (async function* () {
      for await (const chunk of stream.body()) {
        assertCurrent();
        yield chunk;
      }
    })() };
  }

  handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.#server.handleUpgrade(request, socket, head, (ws) => this.#greet(ws));
  }

  #greet(socket: WebSocket): void {
    const nonce = randomBytes(32).toString("hex");
    const reject = (code: number, reason: string) => socket.close(code, reason);
    const timer = setTimeout(
      () => reject(TUNNEL_CLOSE.UNAUTHORIZED, "No hello in time"),
      this.#options.helloTimeoutMs,
    );
    socket.on("error", () => socket.terminate());
    socket.once("close", () => clearTimeout(timer));
    socket.once("message", (data) => {
      clearTimeout(timer);
      try {
        const hello = parseNodeFrame(rawText(data));
        if (hello.type !== "hello") throw new Error("Expected hello");
        const age = Math.abs(this.#options.now() / 1000 - hello.issued_at_unix);
        if (hello.nonce !== nonce) throw new Error("Wrong nonce");
        if (!this.#options.audiences().includes(hello.audience)) throw new Error("Wrong audience");
        if (age > MAX_CLOCK_SKEW_SEC) throw new Error("Check the clock");
        if (!verifyHello(hello)) throw new Error("Bad signature");
        this.#accept(hello.seller_ed25519_pk, socket);
      } catch (err) {
        reject(TUNNEL_CLOSE.UNAUTHORIZED, err instanceof Error ? err.message.slice(0, 100) : "Refused");
      }
    });
    socket.send(JSON.stringify({ type: "challenge", nonce } satisfies DirectoryFrame));
  }

  #accept(sellerId: string, socket: WebSocket): void {
    if (!this.#options.ownerActive()) throw new Error("Directory owner unavailable");
    const expires = () => this.#options.leaseClock() + 2 * this.#options.pingIntervalMs;
    const tunnel = new SellerTunnel(socket, ++this.#generation, expires());
    const previous = this.#tunnels.get(sellerId);
    this.#tunnels.set(sellerId, tunnel);
    previous?.socket.close(TUNNEL_CLOSE.REPLACED, "This seller connected from somewhere else");
    previous?.close(new TunnelError("tunnel_error", "The seller reconnected"));
    this.#options.onOwnershipChange(sellerId);

    let alive = true;
    const ping = setInterval(() => {
      if (!alive || this.generation(sellerId) !== tunnel.generation) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, this.#options.pingIntervalMs);
    socket.on("pong", () => {
      if (this.generation(sellerId) !== tunnel.generation) return;
      tunnel.expires = expires();
      alive = true;
    });
    socket.on("message", (data) => {
      if (this.generation(sellerId) !== tunnel.generation) return;
      try {
        const frame = parseNodeFrame(rawText(data));
        if (frame.type === "hello") throw new Error("Unexpected hello");
        // A frame for an unknown stream belongs to one that was just cancelled.
        tunnel.streams.get(frame.id)?.receive(frame);
      } catch {
        socket.close(TUNNEL_CLOSE.PROTOCOL_ERROR, "Bad frame");
      }
    });
    socket.once("close", () => {
      clearInterval(ping);
      if (this.#tunnels.get(sellerId) === tunnel) {
        this.#tunnels.delete(sellerId);
        this.#options.onOwnershipChange(sellerId);
      }
      tunnel.close(new TunnelError("tunnel_error", "The seller's connection dropped"));
    });
    tunnel.send({
      type: "welcome",
      tunnel_id: tunnelIdFor(sellerId),
      max_streams: this.#options.maxStreamsPerSeller,
      ping_interval_ms: this.#options.pingIntervalMs,
    });
  }

  close(): void {
    for (const socket of this.#server.clients) socket.terminate();
    this.#server.close();
  }
}

function encodeFrame(frame: DirectoryFrame): string {
  const text = JSON.stringify(frame);
  if (Buffer.byteLength(text) > MAX_DIRECTORY_FRAME_BYTES) {
    throw new TunnelError("body_too_large", "The request is too large for the seller's tunnel");
  }
  return text;
}

function rawText(data: RawData): string {
  return (Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as Buffer)).toString("utf8");
}
