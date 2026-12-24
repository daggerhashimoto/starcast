/**
 * The whole-number AI engine, `crates/whole-ai-engine` compiled to WebAssembly.
 *
 * All rules, hashes and signatures live in Rust. This file only moves bytes in and out.
 */

import { isExact, isKnown } from "./quick.ts";

/** Where a signature counts. */
export interface Session {
  /** SHA-256 of the network's passphrase. */
  network: Uint8Array;
  /** The 32 bytes of the contract's address. */
  contract: Uint8Array;
  id: bigint;
}

/** What a device signed: all its work up to position `t`. */
export interface Statement {
  session: Session;
  t: number;
  /** Last ledger at which the device can be made to explain itself. */
  until: number;
  device: Uint8Array;
  signature: Uint8Array;
}

/** What is wrong with a device's work at a position, or right. */
export interface Verdict {
  /** The device's key. */
  device: Uint8Array;
  position: number;
  kind: "link" | "word" | "number" | "chain" | "next";
  layer: number;
  place: number;
  index: number;
  guilty: boolean;
  said: bigint;
  right: bigint;
}

export type Difference =
  | { kind: "none" | "input" | "link" | "next" }
  /** The row of a word counts as one more entry of layer 0. */
  | { kind: "word" | "entry"; layer: number; place: number };

export type Cheat =
  | { kind: "nudge"; from: number; layer: number; place: number; index: number }
  | { kind: "skip"; from: number; layer: number }
  | { kind: "cheap" }
  /** After position `from`, it says this token, whatever the model says. */
  | { kind: "say"; from: number; index: number };

interface Exports {
  memory: WebAssembly.Memory;
  input(bytes: number): number;
  room(bytes: number): number;
  output(): number;
  digest(): number;
  exercise(): number;
  /** Only one of the two files has these. See `quick.ts`. */
  exercise_quick?(): number;
  products?(columns: number): number;
  become_device(): number;
  sign(): number;
  verify(): number;
  payment(): number;
  fingerprint(): number;
  size(section: number): number;
  open(lo: number, hi: number): number;
  close(slice: number): void;
  missing(slice: number): number;
  add(slice: number, section: number): number;
  check(section: number): number;
  check_piece(): number;
  check_end(): number;
  cheat(slice: number, kind: number, from: number, layer: number, place: number, index: number): number;
  run(slice: number, from: number, asked: number): number;
  recall(slice: number, from: number): number;
  memory_of(slice: number, position: number): number;
  start_at(slice: number, position: number, layer: number): number;
  works(slice: number, from: number): number;
  sign_work(lo: number, hi: number, t: number, until: number): number;
  follow(lo: number, hi: number): number;
  opening(slice: number, position: number): number;
  shown(slice: number, position: number, layer: number, place: number): number;
  difference(slice: number, position: number): number;
  accuse(slice: number, position: number): number;
  claim(slice: number, position: number): number;
  ask_about(slice: number, position: number, layer: number, place: number, index: number): number;
  is_opening(lo: number, hi: number): number;
  entry(place: number): number;
  look(): number;
}

const REASONS: Record<number, string> = {
  [-1]: "The engine got input that makes no sense.",
  [-2]: "This is not a model.",
  [-3]: "A part of the model has the wrong length.",
  [-4]: "A part of the model does not match its fingerprint.",
  [-5]: "A part of the model breaks a limit of the rules.",
  [-6]: "The model has no such part.",
  [-7]: "This device has no key yet.",
  [-8]: "The signature does not match.",
  [-9]: "Both devices did the same work.",
  [-10]: "The device has to show its numbers first.",
  [-11]: "The case does not hold.",
  [-12]: "A part of the model is missing.",
};

/** The code of `Refused` if a slice needs more of the model for an answer. */
export const MISSING = -12;

/** The engine said no. `code` is one of the numbers in `wasm.rs`. */
export class Refused extends Error {
  readonly code: number;

  constructor(code: number) {
    super(REASONS[code] ?? `The engine refused (${code}).`);
    this.name = "Refused";
    this.code = code;
  }
}

/**
 * The engine broke, so a new one took its place. That must never happen, but if it does, nobody shall wait for
 * something that is dead. All slices are gone.
 */
export class Broken extends Error {
  constructor(cause?: unknown) {
    super("The engine broke.", { cause });
    this.name = "Broken";
  }
}

/** Bytes after one another. */
export function join(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

export function u32(...numbers: number[]): Uint8Array {
  return bytesOf(new Uint32Array(numbers));
}

export function u64(number: bigint): Uint8Array {
  return bytesOf(new BigUint64Array([number]));
}

export function i128(number: bigint): Uint8Array {
  return bytesOf(new BigUint64Array([BigInt.asUintN(64, number), BigInt.asUintN(64, number >> 64n)]));
}

export function bytesOf(numbers: ArrayBufferView): Uint8Array {
  return new Uint8Array(numbers.buffer, numbers.byteOffset, numbers.byteLength);
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export function hashesIn(bytes: Uint8Array): Uint8Array[] {
  return Array.from({ length: bytes.length / 32 }, (_, i) => bytes.slice(32 * i, 32 * i + 32));
}

export const sessionBytes = (s: Session) => join(s.network, s.contract, u64(s.id));
const statementBytes = (s: Statement) =>
  join(sessionBytes(s.session), u32(s.t, s.until), s.device, s.signature);
/** Bytes of a statement. */
const STATEMENT = 176;
const sized = (bytes: Uint8Array) => join(u32(bytes.length), bytes);

/**
 * Everything needed to build the case against a device: its statement, its work hashes from the wrong
 * position on, the bytes behind the first of them, and the row that is wrong, if it is a row.
 */
export function accusation(
  statement: Statement,
  works: Uint8Array[],
  opening: Uint8Array,
  shown: Uint8Array = new Uint8Array(),
): Uint8Array {
  return join(statementBytes(statement), sized(join(...works)), sized(opening), sized(shown));
}

/** The bytes behind the wrong work hash, out of an `accusation`. */
export function openingIn(accusation: Uint8Array): Uint8Array {
  const view = new DataView(accusation.buffer, accusation.byteOffset, accusation.byteLength);
  const start = STATEMENT + 4 + view.getUint32(STATEMENT, true);
  return accusation.slice(start + 4, start + 4 + view.getUint32(start, true));
}

/** A statement and the work hashes from some position on. */
export function claimBytes(statement: Statement, works: Uint8Array[]): Uint8Array {
  return join(statementBytes(statement), sized(join(...works)));
}

/**
 * What a device sends for every position, in bytes: `in`, `out`, the body and the sum. It signs the first
 * three. The sum is the body without the key of the device, so two devices that did the same work send
 * the same sum.
 */
export const WORK = 128;

export const sumIn = (work: Uint8Array): Uint8Array => work.subarray(96);

/** What is left of the work on a position: enough to go on from it, and to show it without doing it again. */
export interface Kept {
  /** `in`, `out`, base and the lists of all layers: the bytes behind the work hash. */
  opening: Uint8Array;
  /** For every layer the keys of all groups, then the values. */
  memory: Uint8Array;
}

/** What one device did for an answer to a contract: the layers up to `hi`, at every position. */
export interface Part {
  hi: number;
  statement: Statement;
  /** What it sent for each position. See `WORK`. */
  works: readonly Uint8Array[];
}

/**
 * What a contract that asked something wants to see of an answer. The parts follow each other from the first
 * layer to the last. What goes into a part comes out of the one before, and the words follow from the last.
 */
export function answerBytes(model: Uint8Array, words: readonly number[], parts: readonly Part[]): Uint8Array {
  const slices = parts.map(({ hi, statement: { until, device, signature } }) => join(u32(hi, until), device, signature));
  const works = parts.flatMap(({ works }, i) => works.map((work) => work.subarray(i === parts.length - 1 ? 64 : 32, 96)));
  return join(model, u32(words.length, ...words), ...slices, ...works);
}

const KINDS = ["link", "word", "number", "chain", "next"] as const;
const VERDICT_BYTES = 72;

/**
 * How often this device can do some work in a ms. Whatever else it is busy with can only make it look slower, so
 * the best of many short tries counts. They are longer in browsers that only tell whole ms.
 */
function paceOf(work: () => void, ms = 20): number {
  const first = performance.now();
  let now = first;
  while (now === first) now = performance.now();
  const least = Math.min(5 * (now - first), 5);
  const end = now + ms;
  const attempt = () => {
    const start = performance.now();
    for (let runs = 1; ; runs++) {
      work();
      const spent = performance.now() - start;
      if (spent >= least) return runs / spent;
    }
  };
  // The browser is not done with the engine when it runs for the first time.
  let best = attempt();
  do best = Math.max(best, attempt());
  while (performance.now() < end);
  return best;
}

/** Splits the answer of `accuse` and `askAbout`. */
export function judged(out: Uint8Array): { verdict: Verdict; evidence: Uint8Array } {
  return { verdict: verdictOf(out), evidence: out.slice(VERDICT_BYTES) };
}

function verdictOf(bytes: Uint8Array): Verdict {
  const view = new DataView(bytes.buffer, bytes.byteOffset + 32);
  const number = (i: number) => view.getUint32(4 * i, true);
  return {
    device: bytes.slice(0, 32),
    position: number(0),
    kind: KINDS[number(1)],
    layer: number(2),
    place: number(3),
    index: number(4),
    guilty: number(5) === 1,
    said: view.getBigInt64(24, true),
    right: view.getBigInt64(32, true),
  };
}

export class Engine {
  readonly #module: WebAssembly.Module;
  #e: Exports;
  /** How often it was started. */
  #life = 1;
  /** The secret bytes of this device, for the next start. */
  #seed: Uint8Array | null = null;
  #loading: Promise<unknown> = Promise.resolve();

  private constructor(module: WebAssembly.Module, instance: WebAssembly.Instance) {
    this.#module = module;
    this.#e = instance.exports as unknown as Exports;
  }

  /** Loads the engine in a browser. The site's security policy lets only workers do that. */
  static async fetch(): Promise<Engine> {
    const load = async (file: URL) => Engine.load(await WebAssembly.compileStreaming(fetch(file)));
    if (isKnown()) {
      try {
        const engine = await load(new URL("./engine-quick.wasm", import.meta.url));
        if (isExact(engine) && engine.#isQuicker()) return engine;
      } catch (error) {
        console.warn("The quicker engine does not run here:", error);
      }
    }
    return load(new URL("./engine.wasm", import.meta.url));
  }

  static async load(module: WebAssembly.Module): Promise<Engine> {
    return new Engine(module, await WebAssembly.instantiate(module, {}));
  }

  /** It is another one after the engine broke. What was opened before is gone then. */
  get life(): number {
    return this.#life;
  }

  /**
   * Hands bytes to a function of the engine and returns its answer. `life` is the one that this is about: it
   * fails if the engine broke since then.
   */
  call(work: (e: Exports) => number, input: Uint8Array = new Uint8Array(), life = this.#life): Uint8Array {
    if (life !== this.#life) throw new Broken();
    const length = this.#use((e) => {
      const at = e.input(input.length);
      new Uint8Array(e.memory.buffer, at, input.length).set(input);
      return work(e);
    });
    if (length < 0) throw new Refused(length);
    return new Uint8Array(this.#e.memory.buffer, this.#e.output(), length).slice();
  }

  /** Nothing that goes wrong in here gets out of the engine, except that it breaks. Then it starts again. */
  #use(work: (e: Exports) => number): number {
    try {
      return work(this.#e);
    } catch (error) {
      console.warn("The engine broke and starts again:", error);
      this.#e = new WebAssembly.Instance(this.#module, {}).exports as unknown as Exports;
      this.#life++;
      if (this.#seed) this.becomeDevice(this.#seed);
      throw new Broken(error);
    }
  }

  /** Bytes of memory in use. */
  get memory(): number {
    return this.#e.memory.buffer.byteLength;
  }

  /**
   * Million weights per second that this device can work through. It takes a few hundredths of a second.
   * Multiplying is only half of the work in a layer. The rest takes about as long as multiplying in the usual way.
   */
  speed(): number {
    const usual = this.#pace("exercise", 10);
    const quick = this.#e.exercise_quick ? this.#pace("exercise_quick", 10) : usual;
    return Math.round(2 ** 24 / 1000 / (1 / quick + 1 / usual));
  }

  #pace(exercise: "exercise" | "exercise_quick", ms: number): number {
    return paceOf(() => this.call((e) => e[exercise]!()), ms);
  }

  /** Whether the quicker way is quicker here. Both take turns, because a browser is slow with new code at first. */
  #isQuicker(): boolean {
    let [quick, usual] = [0, 0];
    for (let turn = 0; turn < 3; turn++) {
      quick = Math.max(quick, this.#pace("exercise_quick", 5));
      usual = Math.max(usual, this.#pace("exercise", 5));
    }
    return quick >= usual;
  }

  /** MB per second that this device can hash. */
  hashing(): number {
    const some = new Uint8Array(2 ** 19);
    return (some.length / 1000) * paceOf(() => this.digest(some));
  }

  digest(bytes: Uint8Array): Uint8Array {
    return this.call((e) => e.digest(), bytes);
  }

  /** Takes the 32 secret bytes of this device and returns its public key. */
  becomeDevice(seed: Uint8Array): Uint8Array {
    const key = this.call((e) => e.become_device(), seed);
    this.#seed = seed.slice();
    return key;
  }

  sign(message: Uint8Array): Uint8Array {
    return this.call((e) => e.sign(), message);
  }

  isSigned(key: Uint8Array, message: Uint8Array, signature: Uint8Array): boolean {
    try {
      this.call((e) => e.verify(), join(key, signature, message));
      return true;
    } catch (error) {
      if (error instanceof Refused) return false;
      throw error;
    }
  }

  /** The message that pays every device its total so far. */
  payment(session: Session, number: bigint, totals: { device: Uint8Array; total: bigint }[]): Uint8Array {
    const items = totals.map(({ device, total }) => join(device, i128(total)));
    return this.call((e) => e.payment(), join(sessionBytes(session), u64(number), ...items));
  }

  /** The fingerprint of a model, from its config and roots. */
  fingerprint(model: Uint8Array): Uint8Array {
    return this.call((e) => e.fingerprint(), model);
  }

  /** Number of bytes of a section. */
  size(model: Uint8Array, section: number): number {
    return new Uint32Array(this.call((e) => e.size(section), model).buffer)[0];
  }

  /**
   * Checks a section that is kept somewhere else, one at a time. `end` throws `Refused` if it is not the
   * right one.
   */
  checker(model: Uint8Array, section: number): { take(piece: Uint8Array): void; end(): void } {
    this.call((e) => e.check(section), model);
    const life = this.#life;
    return {
      take: (piece) => void this.call((e) => e.check_piece(), piece, life),
      end: () => void this.call((e) => e.check_end(), undefined, life),
    };
  }

  open(model: Uint8Array, lo: number, hi: number): Slice {
    const [number] = new Uint32Array(this.call((e) => e.open(lo, hi), model).buffer);
    return new Slice(this, model, number, lo, hi);
  }

  /** There is room for one section at a time, so sections are loaded one after the other. */
  oneByOne<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.#loading.then(work);
    this.#loading = turn.catch(() => undefined);
    return turn;
  }

  /** Makes room for a section and returns a function that fills it piece by piece. */
  room(bytes: number): (at: number, piece: Uint8Array) => void {
    const start = this.#use((e) => e.room(bytes));
    const life = this.#life;
    return (at, piece) => {
      if (life !== this.#life) throw new Broken();
      if (at + piece.length > bytes) throw new Refused(-3);
      new Uint8Array(this.#e.memory.buffer, start + at, piece.length).set(piece);
    };
  }

  /**
   * Signs the positions that `works` holds, the last of them `t`, and everything before them. Returns the
   * signature and the chain after each of these positions. See `Slice.works`.
   */
  signWork(
    session: Session,
    model: Uint8Array,
    lo: number,
    hi: number,
    before: Uint8Array,
    works: Uint8Array,
    t: number,
    until: number,
  ): { signature: Uint8Array; chains: Uint8Array[] } {
    const input = join(sessionBytes(session), model, before, works);
    const out = this.call((e) => e.sign_work(lo, hi, t, until), input);
    return { signature: out.slice(0, 64), chains: hashesIn(out.slice(64)) };
  }

  /**
   * Checks a device's signature over the positions that `works` holds and everything before them. Returns
   * the work hash of each and the chain after it.
   */
  follow(
    statement: Statement,
    model: Uint8Array,
    lo: number,
    hi: number,
    before: Uint8Array,
    works: Uint8Array,
  ): { hashes: Uint8Array[]; chains: Uint8Array[] } {
    const input = join(statementBytes(statement), model, before, works);
    const out = hashesIn(this.call((e) => e.follow(lo, hi), input));
    return { hashes: out.filter((_, i) => i % 2 === 0), chains: out.filter((_, i) => i % 2 === 1) };
  }

  /** Whether these are the bytes behind a work hash of a device. Its key is part of the hash. */
  isOpening(
    model: Uint8Array,
    lo: number,
    hi: number,
    device: Uint8Array,
    work: Uint8Array,
    opening: Uint8Array,
  ): boolean {
    try {
      this.call((e) => e.is_opening(lo, hi), join(model.subarray(0, 36), device, work, opening));
      return true;
    } catch (error) {
      if (error instanceof Refused) return false;
      throw error;
    }
  }

  /** The hash behind an entry of a layer, given what a device shows for it. */
  entryHash(model: Uint8Array, place: number, shown: Uint8Array): Uint8Array {
    return this.call((e) => e.entry(place), join(model.subarray(0, 36), shown));
  }

  /** Looks at a case like the contract does. */
  look(network: Uint8Array, contract: Uint8Array, evidence: Uint8Array): Verdict {
    return verdictOf(this.call((e) => e.look(), join(network, contract, evidence)));
  }
}

/** Some layers of a model, and the conversation so far. */
export class Slice {
  readonly #engine: Engine;
  readonly #number: number;
  readonly #life: number;
  readonly #model: Uint8Array;
  readonly lo: number;
  readonly hi: number;

  constructor(engine: Engine, model: Uint8Array, number: number, lo: number, hi: number) {
    this.#engine = engine;
    this.#life = engine.life;
    this.#model = model;
    this.#number = number;
    this.lo = lo;
    this.hi = hi;
  }

  /** Whether the engine broke since it was opened. Nothing works any more then. */
  get isLost(): boolean {
    return this.#life !== this.#engine.life;
  }

  #call(work: (e: Exports) => number, input?: Uint8Array): Uint8Array {
    return this.#engine.call(work, input, this.#life);
  }

  /** Numbers of the sections that no slice of this model has yet. The others are shared. */
  missing(): number[] {
    return [...new Uint32Array(this.#call((e) => e.missing(this.#number)).buffer)];
  }

  /** Loads a section piece by piece and checks it against the fingerprint. */
  add(section: number, pieces: AsyncIterable<Uint8Array> | Iterable<Uint8Array>): Promise<void> {
    return this.#engine.oneByOne(async () => {
      // Another slice may have loaded it while this one was waiting.
      if (!this.missing().includes(section)) return;
      const bytes = this.#engine.size(this.#model, section);
      const put = this.#engine.room(bytes);
      let at = 0;
      for await (const piece of pieces) {
        put(at, piece);
        at += piece.length;
      }
      if (at !== bytes) throw new Refused(-3);
      this.#call((e) => e.add(this.#number, section));
    });
  }

  cheat(cheat: Cheat): void {
    const { from, layer, place, index } = { from: 0, layer: 0, place: 0, index: 0, ...cheat };
    const kind = { nudge: 0, skip: 1, cheap: 2, say: 3 }[cheat.kind];
    this.#call((e) => e.cheat(this.#number, kind, from, layer, place, index));
  }

  /**
   * Runs the positions from `from` on. Everything after `from` that was there before is forgotten.
   * Returns the rows to pass on, or, from the slice that ends with the last layer, the next token
   * after every position from `asked` on. The hashes are done later, when something needs them, so
   * the next device can already start.
   */
  run(from: number, input: Uint32Array | Int32Array, asked = 0): Int32Array {
    const out = this.#call((e) => e.run(this.#number, from, asked), bytesOf(input));
    return new Int32Array(out.buffer);
  }

  /** What is left of a position. Another slice can take it over. */
  kept(position: number): Kept {
    return { opening: this.opening(position), memory: this.#call((e) => e.memory_of(this.#number, position)) };
  }

  /**
   * Takes over the work on some positions from `from` on, without any part of the model. Fails if the keys and
   * values are not the ones behind the hashes. Compare `works` with what was signed to see if the hashes are right.
   */
  recall(from: number, input: Uint32Array | Int32Array, kept: readonly Kept[]): void {
    const openings = join(...kept.map(({ opening }) => opening));
    const bytes = join(sized(bytesOf(input)), sized(openings), ...kept.map(({ memory }) => memory));
    this.#call((e) => e.recall(this.#number, from), bytes);
  }

  /**
   * Takes the row that enters a layer at a position from somebody who knows it. Then no layer before this one is
   * needed to answer a question about it. Fails if it is not the row behind the hash.
   */
  startAt(position: number, layer: number, row: Int32Array): void {
    this.#call((e) => e.start_at(this.#number, position, layer), bytesOf(row));
  }

  /** What a device with this key sends for all positions from `from` on, `WORK` bytes each. */
  works(from: number, device: Uint8Array): Uint8Array {
    return this.#call((e) => e.works(this.#number, from), device);
  }

  /** The bytes behind the work hash of a position. */
  opening(position: number): Uint8Array {
    return this.#call((e) => e.opening(this.#number, position));
  }

  /** The bytes behind an entry of a layer. The row of a word comes after the entries of layer 0. */
  shown(position: number, layer: number, place: number): Uint8Array {
    return this.#call((e) => e.shown(this.#number, position, layer, place));
  }

  /** What another device did differently first. */
  difference(position: number, opening: Uint8Array): Difference {
    const out = this.#call((e) => e.difference(this.#number, position), opening);
    const [kind, layer, place] = new Uint32Array(out.buffer);
    const name = (["none", "input", "link", "word", "entry", "next"] as const)[kind];
    return name === "word" || name === "entry" ? { kind: name, layer, place } : { kind: name };
  }

  /** Builds the case against a device. See `accusation`. Returns the verdict and the case. */
  accuse(position: number, accusation: Uint8Array): Uint8Array {
    return this.#call((e) => e.accuse(this.#number, position), accusation);
  }

  /** The start of a case, which makes a silent device show its work. See `claimBytes`. */
  claim(position: number, claim: Uint8Array): Uint8Array {
    return this.#call((e) => e.claim(this.#number, position), claim);
  }

  /** Builds a case about one number that is right, to have it confirmed. See `claimBytes`. */
  askAbout(position: number, layer: number, place: number, index: number, claim: Uint8Array): Uint8Array {
    return this.#call((e) => e.ask_about(this.#number, position, layer, place, index), claim);
  }

  close(): void {
    if (this.isLost) return;
    this.#call((e) => {
      e.close(this.#number);
      return 0;
    });
  }
}
