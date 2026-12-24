/**
 * Whole messages over a data channel. It works on the page and in workers.
 *
 * Binary data are messages. A word of text is for whoever looks after the connection, unless it is a number:
 * that says how many bytes the next message has. It is only sent for messages that do not fit into one
 * piece. The pieces follow, all of them full except the last.
 */
import { join } from "../engine.ts";

/**
 * Bytes. Browsers send four packets for each call of `send`, and the rest of a longer piece only when the
 * other side has confirmed these. So with longer pieces, a message would have to wait for the way there and
 * back, maybe several times.
 */
export const PIECE = 4_400;
export const LONGEST_MESSAGE = 64 * 1024 * 1024;
/** The browser gets more to send while fewer bytes than this are waiting. */
const FULL = 1024 * 1024;
/** Bytes that can wait here for somebody who does not read them. No honest work comes near that. */
const MOST_WAITING = LONGEST_MESSAGE;

export interface Hearing {
  /** Something has arrived, maybe only a part of a message. */
  alive(): void;
  message(bytes: Uint8Array): void;
  word(word: string): void;
  /** The channel is closed, or the other side sent something that makes no sense. */
  broken(): void;
}

export class Wire {
  readonly #channel: RTCDataChannel;
  readonly #longest: number;
  readonly #hearing: Hearing;
  /** Messages and words that still have to go out, and how much of the first one is out. */
  #queue: (Uint8Array | string)[] = [];
  #sent = 0;
  /** Bytes in the queue. */
  #queued = 0;
  /** The pieces of a long message that are here, and how many bytes are missing. */
  #pieces: Uint8Array[] = [];
  #missing = 0;

  /** The channel belongs to the wire from now on. It may still be opening. No message may have more than `longest` bytes. */
  constructor(channel: RTCDataChannel, longest: number, hearing: Hearing) {
    this.#channel = channel;
    this.#longest = longest;
    this.#hearing = hearing;
    channel.binaryType = "arraybuffer";
    channel.bufferedAmountLowThreshold = FULL / 4;
    channel.onopen = channel.onbufferedamountlow = () => this.#pump();
    channel.onmessage = ({ data }) => this.#receive(data);
    channel.onclose = channel.onerror = () => this.#hearing.broken();
  }

  /** Bytes that the browser has not sent yet. */
  get waiting(): number {
    return this.#channel.bufferedAmount;
  }

  /** The browser has enough to send. */
  get isFull(): boolean {
    return this.waiting >= FULL;
  }

  /** Sends a message or a word after all that came before. The bytes belong to the wire from now on. */
  send(item: Uint8Array | string): void {
    if (item.length > this.#longest) throw new RangeError("This message is too long.");
    if (this.#queue.length > 0 && this.#queued + item.length > MOST_WAITING) return this.#hearing.broken();
    this.#queue.push(item);
    this.#queued += item.length;
    this.#pump();
  }

  /** Sends a word before everything that is still waiting here. */
  say(word: string): void {
    try {
      this.#channel.send(word);
    } catch {
      this.#hearing.broken();
    }
  }

  /** Hears and sends nothing more. */
  close(): void {
    const channel = this.#channel;
    channel.onopen = channel.onbufferedamountlow = channel.onmessage = channel.onclose = channel.onerror = null;
    this.#queue = [];
    this.#queued = 0;
    this.#pieces = [];
  }

  /** Hands the browser more to send, as long as it keeps up. */
  #pump(): void {
    if (this.#channel.readyState === "connecting") return;
    try {
      while (this.#queue.length > 0 && !this.isFull) {
        const next = this.#queue[0];
        if (typeof next === "string") {
          this.#channel.send(next);
          this.#drop();
          continue;
        }
        if (this.#sent === 0 && next.length > PIECE) this.#channel.send(String(next.length));
        const piece = next.subarray(this.#sent, this.#sent + PIECE);
        this.#channel.send(piece as Uint8Array<ArrayBuffer>);
        this.#sent += piece.length;
        if (this.#sent < next.length) continue;
        this.#drop();
        this.#sent = 0;
      }
    } catch {
      this.#hearing.broken();
    }
  }

  /** The first in the queue is out. */
  #drop(): void {
    this.#queued -= this.#queue.shift()?.length ?? 0;
  }

  #receive(data: unknown): void {
    this.#hearing.alive();
    if (typeof data !== "string") return this.#collect(new Uint8Array(data as ArrayBuffer));
    if (!/^\d{1,9}$/.test(data)) return this.#hearing.word(data);
    const length = Number(data);
    if (length <= PIECE || length > this.#longest || this.#missing > 0) return this.#hearing.broken();
    this.#missing = length;
  }

  #collect(piece: Uint8Array): void {
    if (this.#missing === 0) {
      if (piece.length === 0 || piece.length > Math.min(PIECE, this.#longest)) return this.#hearing.broken();
      return this.#hearing.message(piece);
    }
    if (piece.length !== Math.min(PIECE, this.#missing)) return this.#hearing.broken();
    this.#pieces.push(piece);
    this.#missing -= piece.length;
    if (this.#missing === 0) this.#hearing.message(join(...this.#pieces.splice(0)));
  }
}
