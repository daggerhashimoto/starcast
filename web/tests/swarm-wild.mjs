// Chance that can be repeated, to try what nobody has thought of.
import { randomInt } from "node:crypto";
import { join } from "../src/swarm/engine.ts";

const { SWARM_SEED, SWARM_WILD_SECONDS = "3" } = process.env;

/** Numbers that are often just wrong. */
const EDGES = [0, 1, 2, 7, 31, 32, 63, 255, 1023, 1024, 65535, 2 ** 20, 2 ** 31 - 1, 2 ** 31, 2 ** 32 - 1];

/** Says its seed in every message, so that a failure can be repeated: SWARM_SEED=<seed>. */
export class Dice {
  /** Milliseconds that a test may go on. SWARM_WILD_SECONDS gives it more. */
  time = 1000 * Number(SWARM_WILD_SECONDS);
  #seed = Number(SWARM_SEED ?? randomInt(2 ** 32));
  #state = this.#seed;

  toString() {
    return `SWARM_SEED=${this.#seed}`;
  }

  /** A whole number below `count` (mulberry32). */
  roll(count) {
    this.#state = (this.#state + 0x6d2b79f5) | 0;
    let t = this.#state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) % count;
  }

  one(list) {
    return list[this.roll(list.length)];
  }

  /** A number that is wrong, close to `right` or not. */
  number(right) {
    const near = (right + this.roll(5) - 2) >>> 0;
    return this.one([near, near, this.one(EDGES), this.roll(2 ** 32)]);
  }

  bytes(count) {
    return Uint8Array.from({ length: count }, () => this.roll(256));
  }

  /** Bytes that are almost right. `other` are bytes of the same kind of message, or of another one. */
  bend(right, other = right) {
    const at = this.roll(right.length + 1);
    const to = Math.min(right.length, at + this.one([1, 4, 32, 1000]));
    const [head, piece, tail] = [right.slice(0, at), right.slice(at, to), right.slice(to)];
    const [from, count] = [this.roll(other.length + 1), this.one([1, 4, 32, 64, 1000])];
    const changes = [
      () => head,
      () => join(head, tail),
      () => join(head, piece, piece, tail),
      () => join(head, this.bytes(piece.length), tail),
      () => join(head, other.slice(from, from + count), tail),
      () => join(head, piece.fill(this.one([0, 255])), tail),
      () => this.#bendBit(right),
      () => this.#bendNumber(right),
      () => this.bytes(this.one([0, 1, 4, 36, 100, right.length])),
    ];
    const bent = this.one(changes)();
    return this.roll(4) ? bent : this.bend(bent, other);
  }

  #bendBit(right) {
    const bent = right.slice();
    if (bent.length > 0) bent[this.roll(bent.length)] ^= 1 << this.roll(8);
    return bent;
  }

  /** Changes a number of four bytes, most of the time one near the front, where the lengths are. */
  #bendNumber(right) {
    if (right.length < 4) return right;
    const bent = right.slice();
    const view = new DataView(bent.buffer);
    const places = this.one([Math.min(64, right.length >> 2), right.length >> 2]);
    const at = 4 * this.roll(places);
    view.setUint32(at, this.number(view.getUint32(at, true)), true);
    return bent;
  }
}
