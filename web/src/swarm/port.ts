/**
 * A two-way connection between two devices. It delivers whole messages in order, or ends.
 *
 * The swarm does not care what is behind it: a worker in the same page, or a phone far away.
 */

export interface Listener {
  message(bytes: Uint8Array): void;
  /** The other side is gone. Called once, after the last message. */
  closed(): void;
}

export abstract class Port {
  #listener: Listener | null = null;
  #waiting: Uint8Array[] = [];
  #ended = false;

  /** Sends a message. Does nothing once the connection has ended. */
  abstract send(bytes: Uint8Array): void;

  /** Ends the connection. The own listener is told too. */
  abstract close(): void;

  get ended(): boolean {
    return this.#ended;
  }

  /** Starts listening. Messages that came before are delivered first. */
  listen(listener: Listener): void {
    this.#listener = listener;
    for (const bytes of this.#waiting.splice(0)) listener.message(bytes);
    if (this.#ended) listener.closed();
  }

  protected deliver(bytes: Uint8Array): void {
    if (this.#ended) return;
    if (this.#listener) this.#listener.message(bytes);
    else this.#waiting.push(bytes);
  }

  protected finish(): void {
    if (this.#ended) return;
    this.#ended = true;
    this.#listener?.closed();
  }
}

/** A port to a worker in the same page. An empty message means goodbye. */
export class LocalPort extends Port {
  readonly #channel: MessagePort;

  constructor(channel: MessagePort) {
    super();
    this.#channel = channel;
    channel.onmessage = ({ data }: MessageEvent<Uint8Array>) => {
      if (data.length > 0) this.deliver(data);
      else this.finish();
    };
  }

  send(bytes: Uint8Array): void {
    if (this.ended || bytes.length === 0) return;
    // The bytes move to the other side instead of being copied, so they must not share a buffer.
    const own = bytes.byteLength === bytes.buffer.byteLength ? bytes : bytes.slice();
    this.#channel.postMessage(own, [own.buffer as ArrayBuffer]);
  }

  close(): void {
    if (this.ended) return;
    this.#channel.postMessage(new Uint8Array());
    this.#channel.close();
    this.finish();
  }
}
