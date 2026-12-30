/** Keeps one WebSocket open to a directory and answers the buyer requests that come through it. */

import {
  type Ed25519Signer,
  MAX_DIRECTORY_FRAME_BYTES,
  type NodeFrame,
  type RequestFrame,
  type SellerTransport,
  TUNNEL_CLOSE,
  TUNNEL_PATH,
  parseDirectoryFrame,
  signHello,
} from "@starcast/protocol";
import { WebSocket } from "ws";

export interface TunnelClientOptions {
  directoryUrl: string;
  signer: Ed25519Signer;
  handler: SellerTransport;
  /** Called each time the directory has let the node in. */
  onOnline: () => void;
  /** The directory refused this node, or another one took its place. It does not reconnect. */
  onRefused: (reason: string) => void;
  now: () => number;
  log: (message: string) => void;
  minRetryMs?: number;
}

const MAX_RETRY_MS = 30_000;
/** Until the directory says how often it pings. */
const FIRST_SILENCE_MS = 30_000;
const NORMAL_CLOSE = 1000;

export class TunnelClient {
  readonly #options: TunnelClientOptions;
  readonly #url: URL;
  #socket: WebSocket | null = null;
  #retry: NodeJS.Timeout | null = null;
  #retryMs: number;
  #stopped = false;
  #online = false;

  constructor(options: TunnelClientOptions) {
    this.#options = options;
    this.#retryMs = options.minRetryMs ?? 1_000;
    this.#url = new URL(options.directoryUrl);
    this.#url.protocol = this.#url.protocol === "http:" ? "ws:" : "wss:";
    this.#url.pathname = `${this.#url.pathname.replace(/\/+$/, "")}${TUNNEL_PATH}`;
  }

  get online(): boolean { return this.#online; }

  start(): void {
    const socket = new WebSocket(this.#url, { maxPayload: MAX_DIRECTORY_FRAME_BYTES, perMessageDeflate: false });
    this.#socket = socket;
    /** Running requests by frame ID. */
    const requests = new Map<number, AbortController>();
    const send = (frame: NodeFrame) => {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(frame));
    };

    let maxSilenceMs = FIRST_SILENCE_MS;
    let silence = setTimeout(() => socket.terminate(), maxSilenceMs);
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => socket.terminate(), maxSilenceMs);
    };
    socket.on("ping", heard);
    socket.on("error", (err) => this.#options.log(`Directory connection: ${err.message}`));
    socket.on("message", (data) => {
      heard();
      try {
        const frame = parseDirectoryFrame(data.toString());
        switch (frame.type) {
          case "challenge":
            send(this.#hello(frame.nonce));
            return;
          case "welcome":
            maxSilenceMs = Math.round(frame.ping_interval_ms * 2.5);
            heard();
            this.#retryMs = this.#options.minRetryMs ?? 1_000;
            this.#online = true;
            this.#options.onOnline();
            return;
          case "request":
            void this.#answer(frame, requests, send);
            return;
          case "cancel":
            requests.get(frame.id)?.abort();
            return;
        }
      } catch (err) {
        this.#options.log(`Bad frame from the directory: ${err instanceof Error ? err.message : String(err)}`);
        socket.close(TUNNEL_CLOSE.PROTOCOL_ERROR);
      }
    });
    socket.once("close", (code, reason) => {
      this.#online = false;
      clearTimeout(silence);
      for (const request of requests.values()) request.abort();
      if (this.#stopped) return;
      if (code === TUNNEL_CLOSE.UNAUTHORIZED || code === TUNNEL_CLOSE.REPLACED) {
        this.#options.onRefused(reason.toString() || `closed with code ${code}`);
        return;
      }
      const wait = this.#retryMs * (0.5 + Math.random() / 2);
      this.#retryMs = Math.min(this.#retryMs * 2, MAX_RETRY_MS);
      this.#options.log(`Lost the directory (${code}); connecting again in ${Math.ceil(wait / 1000)} s`);
      this.#retry = setTimeout(() => this.start(), wait);
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#online = false;
    if (this.#retry) clearTimeout(this.#retry);
    if (this.#socket?.readyState === WebSocket.OPEN) this.#socket.close(NORMAL_CLOSE);
    else this.#socket?.terminate();
  }

  #hello(nonce: string): NodeFrame {
    const { signer, now } = this.#options;
    return signHello(signer, {
      type: "hello",
      seller_ed25519_pk: signer.publicKeyHex,
      nonce,
      audience: this.#url.host,
      issued_at_unix: Math.floor(now() / 1000),
    });
  }

  async #answer(
    { id, op, headers, body }: RequestFrame,
    requests: Map<number, AbortController>,
    send: (frame: NodeFrame) => void,
  ): Promise<void> {
    const cancelled = new AbortController();
    requests.set(id, cancelled);
    try {
      const reply = await this.#options.handler.request(op, { headers, body, signal: cancelled.signal });
      send({ type: "response_head", id, status: reply.status, headers: reply.headers });
      for await (const data of reply.body) {
        if (!cancelled.signal.aborted) send({ type: "response_chunk", id, data });
      }
      if (!cancelled.signal.aborted) send({ type: "response_end", id });
    } catch (err) {
      this.#options.log(`Request ${id} failed: ${err instanceof Error ? err.message : String(err)}`);
      send({ type: "response_error", id, message: "The seller hit an internal error" });
    } finally {
      requests.delete(id);
    }
  }
}
