/**
 * Direct, encrypted connections between two browsers.
 *
 * Browsers only make connections on the page, but there every message has to wait until the page is done
 * with whatever it draws. So each side may open a second channel for all that it sends, and hand it to a
 * worker. The other side then hands its end of that channel to its own worker.
 *
 * These words look after the connection:
 *
 * - `ready` says that somebody listens now. Before that, the other side opens no second channel.
 * - `ping` is answered with `pong`, so that both sides notice when the other one vanishes.
 * - `bye` comes after the last message, on the channel that the messages took.
 */
import { sameBytes } from "../engine.ts";
import { later } from "../later.ts";
import { type Listener, Port } from "../port.ts";
import { type Description, read, write, writeAddresses } from "./describe.ts";
import type { Way } from "./far.ts";
import { NoLink, type Reason } from "./why.ts";
import { type Hearing, LONGEST_MESSAGE, Wire } from "./wire.ts";

/** These servers tell a device under which address they see it. They learn nothing else. */
const STUN = ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"];
/** Milliseconds to wait for more addresses after the first one from outside, and for any at all. */
const MORE_ADDRESSES = 200;
const ANY_ADDRESS = 2_000;

/** Messages that may come before anybody listens. */
const MOST_EARLY = 1_000;

/** Milliseconds between two looks at the connection. */
const BEAT = 1_000;
/** Milliseconds until a device counts as gone if nothing comes from it, or if only its browser answers. */
const SILENCE = 4_500;
const FROZEN = 30_000;
/** Looks without any progress until a closed port gives up on what it still has to send. */
const PATIENCE = 4;
/** The same if a worker does the sending, because the page does not see how far it is. */
const LONG_PATIENCE = 15;

export class RtcPort extends Port {
  readonly #connection: RTCPeerConnection;
  readonly #wire: Wire;
  readonly #longest: number;
  readonly #timer: ReturnType<typeof setInterval>;
  /** Tells the worker that does the talking by which way. Null if there is none. */
  #give: ((way: Way) => void) | null = null;
  /** Somebody on the other side listens. */
  #isAwaited = false;
  /** The second channel for what this side sends. It would be the end of the connection if it got lost. */
  #out: { channel: RTCDataChannel | null } | null = null;
  /** The other side has opened a second channel. It ends here if there is no worker that can take it. */
  #hasMet = false;
  #second: Wire | null = null;
  /** What came before anybody listened. `null` once somebody does. */
  #early: { messages: number; bytes: number } | null = { messages: 0, bytes: 0 };
  /** When the other side last said something, and when its browser last gave a sign of life. */
  #heard = performance.now();
  #alive = performance.now();
  /** How much had come from its browser at the last look. Only counted while the other side says nothing. */
  #received = Infinity;
  /** The last look: when it was, how much was waiting, and how many looks saw no progress after the end. */
  #looked = performance.now();
  #waiting = 0;
  #idle = 0;
  readonly #hearing: Hearing = {
    alive: () => (this.#heard = this.#alive = performance.now()),
    message: (bytes) => this.#pass(bytes),
    word: (word) => this.hear(word),
    broken: () => this.#drop(),
  };

  /**
   * `channel` has to be open and belongs to this port from now on. No message may be longer than
   * `longest` bytes, in either direction.
   */
  constructor(connection: RTCPeerConnection, channel: RTCDataChannel, longest = LONGEST_MESSAGE) {
    super();
    this.#connection = connection;
    this.#longest = longest;
    this.#wire = new Wire(channel, longest, this.#hearing);
    connection.ondatachannel = ({ channel }) => this.#meet(channel);
    connection.onconnectionstatechange = () => {
      if (["failed", "closed"].includes(connection.connectionState)) this.#drop();
    };
    this.#timer = setInterval(() => this.#look(), BEAT);
    globalThis.addEventListener("pagehide", this.#leave);
  }

  listen(listener: Listener): void {
    if (this.#early && !this.ended) this.#wire.say("ready");
    this.#early = null;
    super.listen(listener);
  }

  /** The bytes belong to the port from now on. */
  send(bytes: Uint8Array): void {
    if (!this.ended && bytes.length > 0) this.#wire.send(bytes);
  }

  /** What was sent before still arrives. If a worker has a channel of its own, it has to say goodbye. */
  close(): void {
    if (this.ended) return;
    if (!this.#isLent) this.#wire.send("bye");
    this.finish();
  }

  /**
   * Has a worker do the talking. `give` tells it by which way, and fails if the browser cannot hand a
   * channel over. Has to come before `listen`.
   */
  lend(give: (way: Way) => void): void {
    this.#give = give;
    this.#open();
  }

  /** Takes a word that looks after the connection. The other side may have said it to the worker. */
  hear(word: string): void {
    this.#hearing.alive();
    if (word === "bye") return this.#drop();
    if (this.ended || word === "pong") return;
    if (word === "ready") {
      this.#isAwaited = true;
      return this.#open();
    }
    if (word !== "ping") return this.#drop();
    // What is on its way already is a sign of life too.
    if (!this.#wire.isFull) this.#wire.say("pong");
  }

  /** The worker sends by a channel of its own. */
  get #isLent(): boolean {
    return this.#out !== null && this.#out.channel === null;
  }

  /** Opens a channel for the worker, once somebody listens on both sides. */
  #open(): void {
    if (!this.#give || !this.#isAwaited || this.#out) return;
    const channel = this.#connection.createDataChannel("");
    const isLent = this.#handOver(channel, true);
    this.#out = { channel: isLent ? null : channel };
    if (!isLent) this.#give({ channel: null });
  }

  /** The other side sends by a channel of its own from now on. */
  #meet(channel: RTCDataChannel): void {
    // One is enough. Whoever opens more is up to something.
    if (this.#hasMet) return this.#drop();
    this.#hasMet = true;
    if (!this.#handOver(channel, false)) this.#second = new Wire(channel, this.#longest, this.#hearing);
  }

  /** False if there is no worker, or if this browser cannot hand channels over. */
  #handOver(channel: RTCDataChannel, isOut: boolean): boolean {
    try {
      this.#give?.({ channel, isOut, longest: this.#longest });
      return this.#give !== null;
    } catch {
      return false;
    }
  }

  #pass(message: Uint8Array): void {
    if (this.#early) {
      this.#early.messages++;
      this.#early.bytes += message.length;
      if (this.#early.messages > MOST_EARLY || this.#early.bytes > this.#longest) return this.#drop();
    }
    this.deliver(message);
  }

  /** Looks after the connection once per beat. */
  #look(): void {
    const now = performance.now();
    const last = this.#looked;
    const { waiting } = this.#wire;
    const isMoving = waiting < this.#waiting;
    const isQuiet = this.#heard < last;
    this.#looked = now;
    this.#waiting = waiting;
    // Somebody takes what this side sends. Or this page was asleep, and has not seen yet what came in.
    if (isMoving || now - last > 3 * BEAT) this.#hearing.alive();
    if (this.ended) this.#idle = isMoving ? 0 : this.#idle + 1;
    const patience = this.#isLent ? LONG_PATIENCE : PATIENCE;
    const isGone = now - this.#alive > SILENCE || now - this.#heard > FROZEN;
    if (isGone || this.#idle >= patience) return this.#drop();
    if (!isQuiet) this.#received = Infinity;
    else {
      if (this.#isLent || !this.ended) this.#wire.say("ping");
      void this.#sense();
    }
  }

  /** The other side may only be slow to answer, because its page is busy or a long message is in the way. */
  async #sense(): Promise<void> {
    let received = 0;
    for (const one of (await this.#connection.getStats()).values()) {
      if (one.type === "candidate-pair") received += (one.bytesReceived ?? 0) + (one.responsesReceived ?? 0);
    }
    if (received > this.#received) this.#alive = performance.now();
    this.#received = received;
  }

  readonly #leave = () => this.#drop();

  /** It is over: the other side said goodbye, vanished or sent something that makes no sense. */
  #drop(): void {
    clearInterval(this.#timer);
    globalThis.removeEventListener("pagehide", this.#leave);
    this.#wire.close();
    this.#second?.close();
    const connection = this.#connection;
    connection.ondatachannel = connection.onconnectionstatechange = null;
    connection.close();
    this.finish();
  }
}

/** A connection that is being made. It becomes a port, or it has to be closed. */
export class Attempt {
  readonly #connection: RTCPeerConnection;
  readonly #channel: RTCDataChannel;
  /** The channel is open, and the other side's first message. Both may come before anybody waits for them. */
  readonly #opened = later();
  readonly #greeted = later<unknown>();
  #own: Description | null = null;
  #other: Description | null = null;
  /** What the other side has said along with its proof. */
  added = new Uint8Array();

  constructor() {
    if (typeof RTCPeerConnection === "undefined") throw new NoLink("browser");
    this.#connection = new RTCPeerConnection({ iceServers: [{ urls: STUN }] });
    this.#channel = this.#connection.createDataChannel("", { negotiated: true, id: 0 });
    this.#channel.binaryType = "arraybuffer";
    this.#channel.onopen = () => this.#opened.resolve();
    this.#channel.onmessage = ({ data }) => this.#greeted.resolve(data);
    this.#channel.onclose = () => this.#fail("gone");
  }

  /** Describes this side. The side that answers gives the description of the caller. */
  async describe(caller?: Description): Promise<Description> {
    const connection = this.#connection;
    if (caller) {
      this.#other = caller;
      // The caller starts the encryption. This side would start it too early: the caller does not know
      // of it before the answer has arrived, and by then this side would only try every few seconds.
      await connection.setRemoteDescription({ type: "offer", sdp: write(caller, true) });
    }
    const gathered = this.#gather();
    await connection.setLocalDescription();
    await gathered;
    this.#own = read(connection.localDescription!.sdp);
    return this.#own;
  }

  /** Waits for the own addresses, but not for a server that does not answer. */
  #gather(): Promise<void> {
    const connection = this.#connection;
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        connection.onicecandidate = null;
        resolve();
      };
      let timer = setTimeout(done, ANY_ADDRESS);
      let isSeen = false;
      connection.onicecandidate = ({ candidate }) => {
        if (!candidate) return done();
        if (isSeen || candidate.type !== "srflx") return;
        isSeen = true;
        clearTimeout(timer);
        timer = setTimeout(done, MORE_ADDRESSES);
      };
    });
  }

  /** Takes the answer. */
  async accept(answer: Description): Promise<void> {
    this.#other = answer;
    const connection = this.#connection;
    // Only the caller gives up when its browser does. The other side starts long before the caller, so
    // its first tries may well fail.
    connection.onconnectionstatechange = () => {
      if (connection.connectionState === "failed") this.#fail(this.reason);
    };
    await connection.setRemoteDescription({ type: "answer", sdp: write(answer, false) });
  }

  /** Knocks at the other side's addresses. */
  knock(): void {
    for (const address of writeAddresses(this.#other!)) {
      // One that the browser cannot use does not matter as long as another one works.
      this.#connection.addIceCandidate(address).catch(() => undefined);
    }
  }

  /**
   * Resolves once the connection is open and the other side has shown `theirs`, which proves that it is the
   * one we met. What it has said behind that is in `added`.
   */
  async open(mine: Uint8Array, theirs: Uint8Array, longest?: number): Promise<RtcPort> {
    await this.#opened.promise;
    this.#channel.send(mine as Uint8Array<ArrayBuffer>);
    const greeting = await this.#greeted.promise;
    const heard = greeting instanceof ArrayBuffer ? new Uint8Array(greeting) : new Uint8Array();
    if (!sameBytes(heard.slice(0, theirs.length), theirs)) throw new NoLink("stranger");
    this.added = heard.slice(theirs.length);
    return new RtcPort(this.#connection, this.#channel, longest);
  }

  #fail(reason: Reason): void {
    this.#opened.reject(new NoLink(reason));
    this.#greeted.reject(new NoLink(reason));
  }

  /** Why the two sides did not find each other. */
  get reason(): Reason {
    const [own, other] = [this.#own?.network, this.#other?.network];
    if (own === "closed" || own === "hidden") return own;
    if (other === "closed" || other === "hidden") return `other ${other}`;
    return "apart";
  }

  close(): void {
    this.#fail("gone");
    this.#connection.close();
  }
}

/** Finds out how well this device can be reached from outside its own network. */
export async function network(): Promise<Description["network"]> {
  const attempt = new Attempt();
  try {
    return (await attempt.describe()).network;
  } finally {
    attempt.close();
  }
}
