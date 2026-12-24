// As much of WebRTC as web/src/swarm/link uses, without a browser, and with a clock that the tests move.
import assert from "node:assert/strict";
import { setMaxListeners } from "node:events";
import { mock } from "node:test";
import { MemoryBoard } from "../src/swarm/link/board.ts";

/** The window, as far as it says that the page is being left. */
export const page = new EventTarget();
setMaxListeners(0, page);
globalThis.addEventListener = page.addEventListener.bind(page);
globalThis.removeEventListener = page.removeEventListener.bind(page);

const sizeOf = (data) => (typeof data === "string" ? data.length : data.byteLength);
const letters = (length) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => String.fromCharCode(97 + (byte % 26))).join("");

/** One end of a data channel. What it sends waits in `wire` until it flows. */
export class FakeChannel {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  isFlowing = true;
  wire = [];
  other = null;
  /** Everything that was ever sent. */
  log = [];

  static pair() {
    const [a, b] = [new FakeChannel(), new FakeChannel()];
    [a.other, b.other] = [b, a];
    return [a, b];
  }

  send(data) {
    if (this.readyState !== "open") throw new DOMException("The channel is closed.", "InvalidStateError");
    const copy = typeof data === "string" ? data : new Uint8Array(data).slice().buffer;
    this.log.push(copy);
    this.wire.push(copy);
    this.bufferedAmount += sizeOf(copy);
    queueMicrotask(() => this.isFlowing && this.flow());
  }

  /** Brings what was sent to the other side. */
  flow(count = Infinity) {
    for (; count > 0 && this.wire.length > 0; count--) {
      const data = this.wire.shift();
      const wasLow = this.bufferedAmount <= this.bufferedAmountLowThreshold;
      this.bufferedAmount -= sizeOf(data);
      if (this.other?.readyState === "open") this.other.onmessage?.({ data });
      if (!wasLow && this.bufferedAmount <= this.bufferedAmountLowThreshold) this.onbufferedamountlow?.();
    }
  }

  close() {
    this.readyState = "closed";
  }
}

/**
 * A MessageChannel that also carries simulated data channels, if the browser `isAble` to do that. While one
 * is on its way, nothing that is sent on it gets lost.
 */
export class FakeMessageChannel {
  constructor(isAble = true) {
    [this.port1, this.port2] = [new FakeMessagePort(isAble), new FakeMessagePort(isAble)];
    [this.port1.other, this.port2.other] = [this.port2, this.port1];
  }
}

class FakeMessagePort {
  other = null;
  #isAble;
  #isClosed = false;
  #waiting = [];
  #listener = null;

  constructor(isAble) {
    this.#isAble = isAble;
  }

  postMessage(data, transfer = []) {
    const channels = transfer.filter((one) => one instanceof FakeChannel);
    if (channels.length > 0 && !this.#isAble) throw new DOMException("This cannot be cloned.", "DataCloneError");
    for (const { other } of channels) other.isFlowing = false;
    if (!this.#isClosed) queueMicrotask(() => this.other.#receive({ data, channels }));
  }

  #receive(item) {
    if (!this.#listener) return this.#waiting.push(item);
    if (this.#isClosed) return;
    this.#listener({ data: item.data });
    for (const { other } of item.channels) {
      other.isFlowing = true;
      other.flow();
    }
  }

  set onmessage(listener) {
    this.#listener = listener;
    for (const item of this.#waiting.splice(0)) this.#receive(item);
  }

  close() {
    this.#isClosed = true;
  }
}

/** Connections find each other by name, and only open if both expect the certificate that the other one has. */
export class FakeConnection {
  /** Connections that are not closed. */
  static all = new Set();
  /** What the STUN servers say to those who call or announce, and to those who answer: "open", "hidden" or "closed". */
  static network = "open";
  static hostNetwork = "open";
  /** Where the outside sees the next connections, and whether they find others in their own network. */
  static home = "203.0.113.7";
  static isLocal = true;

  connectionState = "new";
  localDescription = null;
  channel = null;
  #name = letters(8);
  #print = letters(32).replace(/./g, (letter) => `${letter.charCodeAt(0).toString(16).toUpperCase()}:`).slice(0, -1);
  #other = null;
  #isKnocking = false;
  #home = FakeConnection.home;
  #local = `${crypto.randomUUID()}.local`;

  constructor() {
    FakeConnection.all.add(this);
  }

  createDataChannel(_label, { negotiated, id }) {
    assert(negotiated && id === 0);
    this.channel = new FakeChannel();
    this.channel.readyState = "connecting";
    return this.channel;
  }

  async setRemoteDescription({ sdp }) {
    const line = (name) => new RegExp(`^a=${name}:(.*?)\r$`, "m").exec(sdp)[1];
    this.#other = { name: line("ice-ufrag"), print: line("fingerprint").split(" ")[1] };
  }

  async setLocalDescription() {
    const network = this.#other ? FakeConnection.hostNetwork : FakeConnection.network;
    const ports = { open: [4001], hidden: [4001, 4002], closed: [] }[network];
    const places = ports.map((port) => `candidate:1 1 udp 9 ${this.#home} ${port} typ srflx raddr 0.0.0.0 rport 0`);
    places.unshift(`candidate:2 1 udp 99 ${this.#local} 5000 typ host`);
    const lines = [
      "v=0",
      `a=ice-ufrag:${this.#name}`,
      `a=ice-pwd:${letters(24)}`,
      `a=fingerprint:sha-256 ${this.#print}`,
      "a=mid:0",
      "a=sctp-port:5000",
      ...places.map((place) => `a=${place}`),
    ];
    this.localDescription = { sdp: lines.join("\r\n") + "\r\n" };
    setImmediate(() => this.onicecandidate?.({ candidate: null }));
  }

  async getStats() {
    return new Map();
  }

  async addIceCandidate({ candidate }) {
    assert.match(candidate, /^candidate:\d+ 1 udp \d+ \S+ \d+ typ (host|srflx raddr 0.0.0.0 rport 0)$/);
    if (candidate.includes(".local") && !FakeConnection.isLocal) return;
    this.#isKnocking = true;
    setImmediate(() => this.#meet());
  }

  #meet() {
    const found = [...FakeConnection.all].find((other) => other.#name === this.#other.name);
    if (!found?.#isKnocking || found.#other?.name !== this.#name || this.channel.readyState !== "connecting") return;
    if (found.#print !== this.#other.print || this.#print !== found.#other.print) return;
    [this.channel.other, found.channel.other] = [found.channel, this.channel];
    for (const { channel } of [this, found]) {
      channel.readyState = "open";
      channel.onopen?.();
    }
  }

  close() {
    if (!FakeConnection.all.delete(this)) return;
    this.connectionState = "closed";
    this.channel.readyState = "closed";
    const { other } = this.channel;
    if (other?.readyState !== "open") return;
    setImmediate(() => {
      if (other.readyState !== "open") return;
      other.readyState = "closed";
      other.onclose?.();
    });
  }
}

/** A clock for `setTimeout`, `setInterval`, `Date` and `performance`. */
export class Clock {
  #now = 0;

  constructor() {
    mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_800_000_000_000 });
    mock.method(performance, "now", () => this.#now);
  }

  tick(ms) {
    for (const step = Math.min(ms, 50); ms > 0; ms -= step) {
      this.#now += Math.min(step, ms);
      mock.timers.tick(Math.min(step, ms));
    }
  }

  /** Time goes by, but nothing on this page runs. */
  sleep(ms) {
    this.#now += ms;
  }

  /** Lets everything happen that is on its way, `ms` milliseconds long. */
  async pass(ms) {
    const step = Math.min(1_000, Math.max(50, ms / 100));
    for (; ms > 0; ms -= step) {
      this.tick(Math.min(ms, step));
      await breathe();
    }
  }

  /** Moves on until something is there, for at most `ms` milliseconds. */
  async until(check, ms = 5_000) {
    const step = Math.max(5, ms / 1_000);
    for (let i = 0; i < 3_000; i++) {
      const found = check();
      if (found) return found;
      if (i * step < ms) this.tick(step);
      await breathe();
    }
    assert.fail(`Nothing happened: ${check}`);
  }

  /** How something ends, if it ends within `ms` milliseconds. */
  async outcome(promise, ms = 90_000) {
    let end;
    promise.then((value) => (end = { value }), (error) => (end = { error }));
    return this.until(() => end, ms);
  }

  stop() {
    mock.timers.reset();
    mock.restoreAll();
  }
}

const realTimeout = setTimeout;

/** The crypto is real and works on other threads, however long that takes on a busy machine. */
let working = 0;
for (const name of ["generateKey", "importKey", "exportKey", "deriveBits", "digest", "encrypt", "decrypt", "sign", "verify"]) {
  const real = SubtleCrypto.prototype[name];
  SubtleCrypto.prototype[name] = async function (...given) {
    working++;
    try {
      return await real.apply(this, given);
    } finally {
      working--;
    }
  };
}

/** Lets things happen while the clock stands still, until no crypto is at work any more. */
async function breathe() {
  do {
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => realTimeout(resolve, 0));
  } while (working > 0);
}

/** A new identity. */
export async function newPerson() {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign"]);
  return {
    key: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    sign: async (message) => new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, message)),
  };
}

/** A board on which anybody can also write things that `say` would not take. */
export class HostileBoard extends MemoryBoard {
  listeners = 0;
  /** Milliseconds between a post being visible and the board saying so. */
  slowness = 0;
  /** Set this to make the board refuse posts. */
  problem = null;

  async say(to, data) {
    if (this.problem) throw this.problem;
    await super.say(to, data);
    if (this.slowness > 0) await new Promise((resolve) => setTimeout(resolve, this.slowness));
  }

  listen(onpost) {
    this.listeners++;
    const stop = super.listen(onpost);
    return () => {
      this.listeners--;
      stop();
    };
  }

  inject(to, data, at = Math.floor(this.now())) {
    this.add({ to, data, at });
  }

  /** The posts of one kind: 1 for announcements, 2 for calls, 3 for answers. */
  of(kind) {
    return this.posts.filter(({ data }) => data[0] === kind);
  }
}
