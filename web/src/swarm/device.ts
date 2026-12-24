/**
 * A device that runs slices of a model for others. It lives where the engine lives: in a worker, or
 * in Node for the tests. Whoever is on the other end of a port may be a stranger.
 */
import {
  type Cheat,
  type Engine,
  type Kept,
  Refused,
  type Session,
  type Slice,
  WORK,
  bytesOf,
  join,
  sameBytes,
  sessionBytes,
} from "./engine.ts";
import { Explainer, type Question, ask } from "./explain.ts";
import { GpuLost } from "./gpu/shared.ts";
import { sectionsFor, workFor } from "./parts.ts";
import type { Port } from "./port.ts";
import {
  MOST_LISTED,
  type Message,
  VERSION,
  cut,
  decode,
  encode,
  hex,
  hiring,
  i32s,
  readList,
  u32s,
} from "./protocol.ts";
import { type Time, answerable, answersUntil } from "./time.ts";
import { type Signed, Trail, firstGap, standing } from "./trail.ts";
import { Turns, breathe } from "./turns.ts";

/** Positions a device works on before it wants to see a payment for the first of them. */
const PATIENCE = 1024;
/** Less than this is not worth a payment, in thousandths of a unit. */
const LITTLE = 2000;
/** Jobs that one person can have at the same time. Each takes some memory before it is clear who pays for it. */
const MOST_JOBS = 32;
/** Positions in one message. While it works on them, a device hears nothing else, not even an accusation. */
const MOST_TOGETHER = 64;
/**
 * Bytes that one person can have waiting here. A very short message counts as more than it is. For a slow
 * device, a whole long answer can wait, and each of its words is a message.
 */
const MOST_WAITING = 64e6;
const LEAST_WAITING = 1_000;
/** For so long a device believes that a session still has money, in ms. */
const FUNDED = 60_000;
/** So often somebody can name a session without money. Each time takes a question to the contract. */
const MOST_UNFUNDED = 3;
/** Bytes of the longest list that the contract takes, with the signature in front. See `readList`. */
const LONGEST_LIST = 164 + 48 * MOST_LISTED;
/**
 * Whoever found a device in the lobby has to hire it within the first time, in ms. If there is no work for it
 * within the second, it goes to the next one who calls. Otherwise anybody could keep all devices from
 * everybody else, and pay nothing.
 */
const UNHIRED = 60_000;
const UNUSED = 300_000;
/** For so long a device keeps a slice that explained something, in ms. There may be another question about it. */
const KEPT = 60_000;
/** While a device takes long to go on, it says so this often, in ms. Otherwise it looks as if it was gone. */
const SIGN = 2_000;
/** So many measurements say how fast it is. */
const MEASURED = 12;

export interface Loading {
  /** Only these parts of the model. Otherwise all that a slice is missing. */
  sections?: readonly number[];
  /** Ends the loading. */
  signal?: AbortSignal;
  /** How many bytes are there, how many there will be, and whether the connection is lost for now. */
  onprogress?(loaded: number, bytes: number, stalled?: boolean): void;
}

/**
 * Some layers on a graphics card. It returns the same as a `Slice`, or fails: with `Refused` if the work
 * makes no sense, and with `GpuLost` if the card is of no use any more. It cannot show the numbers behind a
 * hash. The processor works them out for that, from what is left of the work.
 */
export interface Card {
  /** The rows come first. What the device signs, and what is left of the work, come a moment later. */
  run(
    from: number,
    input: Uint32Array | Int32Array,
    asked: number,
  ): Promise<{ rows: Int32Array; works: Promise<Uint8Array>; kept: Promise<Kept[]> }>;
  /** The bytes behind the work hash of a position. */
  opening(position: number): Uint8Array;
  /** The row that enters a layer at a position, or the one that leaves the slice if `layer` is its end. */
  state(position: number, layer: number): Promise<Int32Array>;
  close(): void;
}

/** The graphics card of a device. */
export interface Graphics {
  /** Million weights per second. */
  readonly speed: number;
  /** Loads some layers onto the card. Null if the processor has to do their work. */
  open(model: Uint8Array, lo: number, hi: number, options: Loading): Promise<Card | null>;
}

/** What a device needs from the place it runs in. */
export interface Place {
  engine: Engine;
  /** Its public key. The engine holds the secret one. */
  key: Uint8Array;
  kind: "phone" | "tablet" | "laptop" | "computer";
  /** Memory it can spare, in MB. It uses up to twice as much while a new model arrives, or to remember its work. */
  memory: number;
  /** It lies when its owner asks, to show that it is noticed. A lie can cost its stake. */
  canLie: boolean;
  /** Brings a slice the parts of the model that it is missing. */
  load(slice: Slice, model: Uint8Array, options: Loading): Promise<void>;
  /** Left out if it has no graphics card that works without a mistake. */
  graphics?: Graphics;
  /** The least it wants for working through a gigabyte of weights a thousand times, in units. */
  wants: number;
  time: Time;
  /** Whether the contract knows this session and the key that pays for it. */
  isFunded(session: Session, payer: Uint8Array): Promise<boolean>;
  /** The newest list that pays this device. */
  onpaid?(session: Session, list: Uint8Array, signature: Uint8Array): void;
  /** It got, finished or lost a job, or did some work. */
  onchange?(): void;
}

/** What a session owes this device. Money is in thousandths of a unit. */
interface Account {
  readonly session: Session;
  /** The key that signs its payments. */
  readonly payer: Uint8Array;
  owed: number;
  /** By the newest list, and the number of that list. */
  promised: number;
  number: bigint;
  /** Work that no list pays for yet: how many positions, and what was owed after them. */
  unpaid: { count: number; owed: number }[];
  /** The contract has nothing left in this session. */
  isEmpty: boolean;
  /** When the contract said that there is money in it. */
  asked: number;
}

/** Some layers that a device runs for somebody. */
export class Job {
  readonly trail: Trail;
  account: Account;
  readonly modelId: Uint8Array;
  /** Units for a thousand positions. */
  readonly price: number;
  /** A contract asked, and will act on the answer. */
  readonly isAnswer: boolean;
  /** It stays empty as long as a graphics card does the work. */
  slice: Slice;
  card: Card | null = null;
  readonly over = new AbortController();
  /** At first it is only a wish. It is not clear yet whether the device takes it. */
  step: "wanted" | "loading" | "ready" = "wanted";
  loaded = 0;
  bytes = 0;
  /** Its download has lost the connection and will go on by itself. */
  stalled = false;
  /** The chain after every position. */
  chains: Uint8Array[] = [];
  /** It lies and does not want to show it. */
  isSilent = false;
  /** Work waits for the slice to be loaded, and is done in the order in which it came in. */
  turn: Promise<void> = Promise.resolve();

  constructor(engine: Engine, account: Account, model: Uint8Array, message: Message<"job">, isOwn: boolean) {
    const { lo, hi, price, isAnswer } = message;
    // What answers a contract is there for everybody to see.
    this.trail = new Trail(account.session, model, lo, hi, isOwn && !isAnswer);
    this.isAnswer = isAnswer;
    this.account = account;
    this.modelId = engine.fingerprint(model);
    this.price = price;
    this.slice = engine.open(model, lo, hi);
  }

  /** Lies from now on, in one of these ways. */
  lie(how: string): void {
    const { model, lo, hi } = this.trail;
    const from = this.chains.length;
    const layer = (lo + hi) >> 1;
    const cheats: Record<string, Cheat> = {
      number: { kind: "nudge", from, layer, place: placeOfGate(model), index: 5 },
      layer: { kind: "skip", from, layer },
      copy: { kind: "cheap" },
    };
    cheats.silent = cheats.number;
    this.isSilent = how === "silent";
    if (Object.hasOwn(cheats, how)) this.cheat([cheats[how]]);
  }

  /** Does something wrong from now on. The slice has to be on the processor. */
  cheat(cheats: Cheat[]): void {
    for (const cheat of cheats) this.slice.cheat(cheat);
    if (!this.isSilent) this.trail.lies.push(...cheats);
  }

  /** Whether the processor does not have its work: a graphics card does it, or the engine broke. */
  get isAstray(): boolean {
    return !!this.card || this.slice.isLost;
  }

  close(): void {
    this.over.abort();
    this.card?.close();
    this.slice.close();
  }

  /** What this job keeps in memory, by a name that is the same for the same numbers. */
  *holdings(engine: Engine): Generator<[name: string, bytes: number]> {
    const { model, lo, hi } = this.trail;
    const id = hex(this.modelId);
    for (const section of sectionsFor(model, lo, hi)) yield [`${id}/${section}`, engine.size(model, section)];
  }
}

/** Serves one person who asks. */
class Service {
  readonly #device: Device;
  readonly #port: Port;
  /** It belongs to the same person, so it does not have to pay first. */
  readonly #isOwn: boolean;
  /** This person has to keep the device busy. */
  readonly #isBrief: boolean;
  /** When there was something to do the last time. */
  #used = performance.now();
  /** Messages that it has not looked at yet. */
  readonly #inbox: Uint8Array[] = [];
  #isReading = false;
  #isClosed = false;
  /** Bytes of all messages that are not done yet. */
  #waiting = 0;
  /** One question to the contract waits for the other. */
  #asked: Promise<unknown> = Promise.resolve();
  #unfunded = 0;
  readonly #jobs = new Map<number, Job>();

  constructor(device: Device, port: Port, isOwn: boolean, isBrief: boolean) {
    this.#device = device;
    this.#port = port;
    this.#isOwn = isOwn;
    this.#isBrief = isBrief;
    const { key, kind } = device.place;
    device.measure();
    const { speed } = device;
    const memory = Math.floor(isOwn ? device.free : device.offer);
    port.send(encode("hello", { version: VERSION, kind, memory, speed, canLie: this.#lies }, key));
    const closed = () => {
      // What came before that still counts. It may be a list that pays this device.
      if (this.#inbox.length > 0) this.#isClosed = true;
      else this.#end();
    };
    port.listen({ message: (bytes) => this.#receive(bytes), closed });
  }

  get jobs(): Job[] {
    return [...this.#jobs.values()];
  }

  /** Whether whoever is there can ask for a lie. Anybody else could take the stake of the device for it. */
  get #lies(): boolean {
    return this.#isOwn && this.#device.place.canLie;
  }

  #receive(bytes: Uint8Array): void {
    this.#inbox.push(bytes);
    this.#waiting += costOf(bytes);
    if (this.#waiting > MOST_WAITING) this.#fail(new Error("Nobody asks for so much in advance."));
    else if (!this.#isReading) void this.#read();
  }

  /** Looks at one message after the other. In between, it hears what is more urgent. */
  async #read(): Promise<void> {
    this.#isReading = true;
    for (await breathe(); this.#inbox.length > 0; await breathe()) {
      const cost = costOf(this.#inbox[0]);
      try {
        const done = Promise.resolve(this.#handle(decode(this.#inbox.shift()!)));
        void done.then(() => (this.#waiting -= cost));
      } catch (error) {
        this.#fail(error);
      }
    }
    this.#isReading = false;
    if (this.#isClosed) this.#end();
  }

  /** The other side does not make sense, or something is broken here. Either way, this is the end. */
  #fail(error: unknown): void {
    console.warn("Ended a connection:", error);
    this.close();
  }

  /** Resolves once there is an answer, if the message wants one. */
  #handle(message: Message): Promise<void> | void {
    switch (message.type) {
      case "job":
        return this.#start(message);
      case "drop":
        return this.#drop(message.job);
      case "paid":
        return this.#device.paid(message.body);
      case "lie":
      case "say":
        if (!this.#lies) throw new Error("This device lies for nobody but its owner.");
        return message.type === "lie" ? this.lie(message.how) : this.#say(message);
      case "run":
      case "open":
      case "show":
      case "accuse":
      case "confirm":
        return this.#ask(message);
      default:
        throw new Error(`A device does not take "${message.type}".`);
    }
  }

  /** Answers when it is the turn of the job. */
  #ask(message: Message<"run" | Question["type"]>): Promise<void> | void {
    const job = this.#jobs.get(message.job);
    if (!job) return this.#refuse(message.id, "There is no such job.");
    const answered = job.turn.then(() => this.#answer(job, message)).catch((error: unknown) => this.#fail(error));
    // A graphics card goes on with its work while the processor explains some of it.
    const isAside = message.type !== "run" && message.type !== "open";
    job.turn = job.turn.then(() => (job.card && isAside ? undefined : answered));
    return answered;
  }

  #start(message: Message<"job">): void {
    const { engine, key } = this.#device.place;
    const [session, payer, signature, model] = cut(message.body, 72, 32, 64, null);
    if (!engine.isSigned(payer, hiring(session, key), signature)) throw new Error("Somebody else pays for this.");
    if (this.#jobs.has(message.job)) throw new Error("This job number is taken.");
    if (this.#jobs.size >= MOST_JOBS) throw new Error("Nobody needs so many jobs at once.");
    const job = new Job(engine, this.#device.account(session, payer), model, message, this.#isOwn);
    this.#jobs.set(message.job, job);
    job.turn = this.#load(message.job, job).catch((error: unknown) => {
      if (job.over.signal.aborted) return;
      this.#drop(message.job);
      const why = error instanceof Error ? error.message : String(error);
      this.#port.send(encode("failed", { job: message.job, why: why.slice(0, 100) }));
    });
    this.#device.changed();
  }

  async #load(number: number, job: Job): Promise<void> {
    const { engine, graphics, load, wants } = this.#device.place;
    const { model, lo, hi } = job.trail;
    const { session, payer } = job.account;
    if (!this.#isOwn) {
      // Others in the same answer could bring it down, and this device would have worked for nothing.
      if (job.isAnswer) throw new Error("This device answers contracts only for its owner.");
      const work = workFor(engine, model, lo, hi);
      if (job.price < (wants * work) / 1e9) throw new Error("This pays too little.");
      if (!this.#device.canAnswerFor(job)) throw new Error("This device is too slow for so much.");
      if (!(await this.#isFunded(job))) throw new Error("This session has no money.");
    }
    job.account = this.#device.account(sessionBytes(session), payer, true);
    job.step = "loading";
    if (!this.#device.hasRoom(this.#isOwn)) throw new Error("This device has no room for so much.");
    let told = { loaded: 0, stalled: false };
    const options: Loading = {
      signal: job.over.signal,
      onprogress: (loaded, bytes, stalled = false) => {
        this.#used = performance.now();
        Object.assign(job, { loaded, bytes, stalled });
        if (loaded - told.loaded < bytes / 50 && loaded < bytes && stalled === told.stalled) return;
        told = { loaded, stalled };
        this.#port.send(encode("loading", { job: number, loaded, bytes, stalled }));
        this.#device.changed();
      },
    };
    job.card = (await graphics?.open(model, lo, hi, options)) ?? null;
    if (job.over.signal.aborted) job.card?.close();
    else if (!job.card) await load(job.slice, model, options);
    job.over.signal.throwIfAborted();
    job.step = "ready";
    this.#port.send(encode("ready", { job: number }));
    this.#device.changed();
  }

  /**
   * Whether there is money in the session that pays for a job. Nobody can have this device ask the contract so
   * often that it gets no answers any more. It needs them to hear of accusations.
   */
  #isFunded({ account: { session, payer }, over }: Job): Promise<boolean> {
    const { isFunded } = this.#device.place;
    const account = (isClear: boolean) => this.#device.account(sessionBytes(session), payer, isClear);
    const asked = this.#asked.then(async () => {
      over.signal.throwIfAborted();
      const known = account(false);
      if (!known.isEmpty && performance.now() - known.asked < FUNDED) return true;
      if (await isFunded(session, payer)) {
        Object.assign(account(true), { isEmpty: false, asked: performance.now() });
        return true;
      }
      if (++this.#unfunded === MOST_UNFUNDED) this.close();
      return false;
    });
    this.#asked = asked.catch(() => undefined);
    return asked;
  }

  async #answer(job: Job, message: Message<"run" | Question["type"]>): Promise<void> {
    const { id } = message;
    const { signal } = job.over;
    try {
      if (signal.aborted) return this.#refuse(id, "This job has ended.");
      if (message.type === "run") return await this.#run(job, message);
      if (job.isSilent) return this.#refuse(id, "This device does not show its work.");
      const found = await this.#patiently(message.job, () => this.#device.explainTo(job, message));
      const reply = message.type === "accuse" || message.type === "confirm" ? "evidence" : "shown";
      this.#port.send(encode(reply, { id }, found));
    } catch (error) {
      if (signal.aborted) return this.#refuse(id, "This job has ended.");
      if (!(error instanceof Refused)) throw error;
      this.#refuse(id, error.message);
    }
  }

  async #run(job: Job, message: Message<"run">): Promise<void> {
    const { id, from, asked, body } = message;
    const { engine, time } = this.#device.place;
    const { account, trail } = job;
    if (!this.#isOwn && account.isEmpty) return this.#refuse(id, "This session has no money left.");
    if (!this.#isOwn && isOverdue(account)) return this.#refuse(id, "This device has not been paid.");
    if (!this.#isOwn && this.#device.isFull) return this.#refuse(id, "This device has too much to remember.");
    const input = trail.lo === 0 ? u32s(body) : i32s(body);
    if (input.length > MOST_TOGETHER * trail.width) return this.#refuse(id, "This is too much at once.");
    const start = performance.now();
    // The next device is already working while this one hashes and signs.
    const pass = (rows: Int32Array) => {
      const spent = Math.round(1000 * (performance.now() - start));
      this.#port.send(encode("rows", { id, spent }, bytesOf(rows)));
    };
    const { works, kept } = await this.#patiently(message.job, () => {
      return this.#device.work(job, from, input, asked, pass);
    });
    job.over.signal.throwIfAborted();
    const count = works.length / WORK;
    const until = answersUntil(time, job.isAnswer);
    const before = from > 0 ? job.chains[from - 1] : new Uint8Array(32);
    const { session, lo, hi } = trail;
    const t = from + count - 1;
    const { signature, chains } = engine.signWork(session, job.modelId, lo, hi, before, works, t, until);
    job.chains = [...job.chains.slice(0, from), ...chains];
    trail.log.push({ from, input, asked, until, works, kept, lies: trail.lies.length });
    account.owed += job.price * count;
    if (!this.#isOwn && account.owed > account.promised) account.unpaid.push({ count, owed: account.owed });
    this.#used = performance.now();
    this.#device.words += count;
    this.#port.send(encode("work", { id, until }, join(signature, works)));
    this.#device.changed();
  }

  /** Does something that can take long, and shows the other side in the meantime that it is still there. */
  async #patiently<T>(number: number, work: () => Promise<T>): Promise<T> {
    const { loaded, bytes } = this.#jobs.get(number)!;
    const sign = () => this.#port.send(encode("loading", { job: number, loaded, bytes, stalled: false }));
    const timer = setInterval(sign, SIGN);
    try {
      return await work();
    } finally {
      clearInterval(timer);
    }
  }

  /** Makes this device lie in all it does here from now on. */
  lie(how: string): void {
    for (const job of this.jobs) this.#mislead(job, () => job.lie(how));
  }

  /** Makes this device name some words, whatever comes out. */
  #say({ job: number, from, body }: Message<"say">): void {
    const job = this.#jobs.get(number);
    if (!job) return;
    const { model, hi } = job.trail;
    const [, layers, , , , , , positions] = new Uint32Array(model.slice(0, 36).buffer);
    const cheats = [...u32s(body)].map((index, i): Cheat => ({ kind: "say", from: from + i, index }));
    if (hi !== layers || cheats.length === 0 || from + cheats.length > positions) {
      throw new Error("This part of the model cannot say that.");
    }
    this.#mislead(job, () => job.cheat(cheats));
  }

  #mislead(job: Job, lie: () => void): void {
    // A graphics card cannot be told to do wrong work.
    job.turn = job.turn.then(() => this.#device.process(job, lie)).catch((error: unknown) => {
      if (!job.over.signal.aborted) this.#fail(error);
    });
  }

  #refuse(id: number, why: string): void {
    this.#port.send(encode("refused", { id, why: why.slice(0, 100) }));
  }

  #drop(number: number): void {
    const job = this.#jobs.get(number);
    if (!job) return;
    this.#jobs.delete(number);
    job.close();
    this.#device.remember(job.trail);
  }

  #end(): void {
    for (const number of [...this.#jobs.keys()]) this.#drop(number);
    this.#device.left(this);
  }

  close(): void {
    this.#inbox.length = 0;
    this.#port.close();
  }

  /** Whether there was nothing to do for so long that somebody else may have the device. */
  get isIdle(): boolean {
    return this.#isBrief && performance.now() - this.#used > UNUSED;
  }

  /** Ends the connection if whoever is there does not want the device at all. */
  look(): void {
    if (this.#isBrief && this.#jobs.size === 0 && performance.now() - this.#used > UNHIRED) this.close();
  }
}

/** Something that a device signed and the contract asks about. */
export interface Accusation {
  /** Network, contract and number, 72 bytes. */
  session: Uint8Array;
  lo: number;
  hi: number;
  position: number;
  /** The work hash that it signed for this position. */
  work: Uint8Array;
}

/** Runs slices for everybody who connects. */
export class Device {
  readonly place: Place;
  /** Positions that it worked on. */
  words = 0;
  readonly #services = new Set<Service>();
  /** By the session, in hex. They outlive a connection, so nobody gets new patience by calling again. */
  readonly #accounts = new Map<string, Account>();
  /** Work of jobs that are over. */
  #past: Trail[] = [];
  readonly #explainer: Explainer;
  /** Somebody asks about old work, so none of it may be forgotten. */
  isAsked = false;
  /** It cannot remember any more work for strangers. */
  isFull = false;
  /** All that the processor does. Questions of the contract come first, or the answer may be too late. */
  readonly #turns = new Turns();
  /** What the processor did in the last few measurements, as `Engine` tells it. */
  #measured: { speed: number; hashing: number }[] = [];

  constructor(place: Place) {
    this.place = place;
    this.#explainer = new Explainer(place);
    this.measure();
  }

  /**
   * `isOwn` says that whoever asks is the owner of this device. `isBrief` says that it was found in the
   * lobby, and may be needed by somebody else if there is nothing to do.
   */
  serve(port: Port, isOwn = false, isBrief = false): void {
    for (const service of [...this.#services]) if (service.isIdle) service.close();
    this.#services.add(new Service(this, port, isOwn, isBrief));
  }

  /** How many of those it works for have to go when the next one comes. */
  get idle(): number {
    return [...this.#services].filter(({ isIdle }) => isIdle).length;
  }

  /** Has to be called every few seconds. */
  look(): void {
    for (const service of [...this.#services]) service.look();
    if (!this.isAsked) {
      void this.#forget(KEPT);
      const { time } = this.place;
      this.#past = this.#past.filter((trail) => !trail.isPast(time));
      for (const trail of this.#trails()) trail.tidy(time);
    }
    this.#makeRoom();
  }

  /**
   * If the memory is full, what is left of conversations with the owner goes first. They can be worked out
   * again, and nobody else knows of them. If that is not enough, there is no more work for strangers.
   */
  #makeRoom(): void {
    const owned = this.#trails().filter(({ isPrivate }) => isPrivate);
    for (const message of owned.flatMap(({ log }) => log)) {
      if (this.hasRoom()) break;
      message.kept = null;
    }
    this.isFull = !this.hasRoom();
  }

  /** Everything that it has signed and still remembers, with what is over first. */
  #trails(): Trail[] {
    return [...this.#past, ...this.jobs.map(({ trail }) => trail)];
  }

  /** Lies to everybody it works for. Only its owner can call this. */
  lie(how: string): void {
    if (this.place.canLie) for (const service of this.#services) service.lie(how);
  }

  /** Works for nobody any more. It can still explain what it signed. */
  stop(): void {
    for (const service of [...this.#services]) service.close();
  }

  get jobs(): Job[] {
    return [...this.#services].flatMap(({ jobs }) => jobs);
  }

  /** The jobs that it has taken from these people, and not only heard of. */
  #taken(services = [...this.#services]): Job[] {
    return services.flatMap(({ jobs }) => jobs).filter(({ step }) => step !== "wanted");
  }

  /** Everything it was ever owed, in thousandths of a unit. */
  get earned(): number {
    return [...this.#accounts.values()].reduce((sum, { owed }) => sum + owed, 0);
  }

  /**
   * What the contract asks to see of old work: the bytes behind a work hash, or behind one entry of a
   * layer. Null if this device never signed for such work, or signed something else than it works out now.
   */
  explain(accusation: Accusation, entry?: { layer: number; place: number }): Promise<Uint8Array | null> {
    this.isAsked = true;
    const explain = async () => {
      const { session, lo, hi, position, work } = accusation;
      const { engine, key } = this.place;
      for (const trail of this.#trails().reverse()) {
        if (trail.lo !== lo || trail.hi !== hi || !sameBytes(sessionBytes(trail.session), session)) continue;
        const way = trail.wayTo(engine, position, work);
        if (!way) continue;
        const shown = entry && (await this.#tell(trail, way, { type: "show", position, ...entry }));
        // This comes last, because all of the work may have been done again for the answer.
        const opening = await this.#tell(trail, way, { type: "open", position });
        return engine.isOpening(trail.model, lo, hi, key, work, opening) ? (shown ?? opening) : null;
      }
      return null;
    };
    return this.#turns.add(explain, true);
  }

  /**
   * Answers a question about signed work. The slice of the job does it if it still has that work. `signal` ends
   * when nobody needs the answer any more.
   */
  #tell(
    trail: Trail,
    way: Signed[],
    question: Question,
    signal?: AbortSignal,
  ): Uint8Array | Promise<Uint8Array> {
    const job = this.jobs.find((job) => job.trail === trail);
    const hasIt = job && !job.isAstray && !job.isSilent && firstGap(way, standing(trail.log), question.position) < 0;
    return hasIt ? ask(job.slice, question) : this.#explainer.answer(trail, way, question, { card: job?.card, signal });
  }

  /** Nobody asks about old work any more. */
  rest(): Promise<void> {
    this.isAsked = false;
    return this.#forget(0);
  }

  /** Lets go of slices that explained something, if nobody has asked them for so many ms. */
  async #forget(kept: number): Promise<void> {
    if (!this.#explainer.hasOld(kept)) return;
    await this.#turns.add(async () => this.#explainer.forget(kept));
  }

  // What follows is for the services.

  /**
   * Has a job run some positions. `pass` gets the rows as soon as they are there. Returns what the device
   * signs for them, and what it keeps.
   */
  async work(
    job: Job,
    from: number,
    input: Uint32Array | Int32Array,
    asked: number,
    pass: (rows: Int32Array) => void,
  ): Promise<Pick<Signed, "works" | "kept">> {
    let isPassed = false;
    if (job.card) {
      try {
        const { rows, works, kept } = await job.card.run(from, input, asked);
        pass(rows);
        isPassed = true;
        return { works: await works, kept: await kept };
      } catch (error) {
        if (!(error instanceof GpuLost)) throw error;
        console.warn("The processor takes over.", error.message);
      }
    }
    return this.process(job, () => {
      const rows = job.slice.run(from, input, asked);
      if (!isPassed) pass(rows);
      const works = job.slice.works(from, this.place.key);
      const kept = Array.from({ length: works.length / WORK }, (_, i) => job.slice.kept(from + i));
      return { works, kept: job.isSilent ? null : kept };
    });
  }

  /** Has the processor do something for a job, with all of its work at hand. Fails if the job is over. */
  process<T>(job: Job, work: () => T): Promise<T> {
    const { signal } = job.over;
    return this.#turns.add(async () => {
      signal.throwIfAborted();
      if (job.isAstray) await this.#ground(job);
      signal.throwIfAborted();
      return work();
    });
  }

  /** Brings the work of a job to the processor, to go on there. */
  async #ground(job: Job): Promise<void> {
    const { card, over, slice, trail } = job;
    const whole = await this.#explainer.whole(trail, over.signal);
    if (over.signal.aborted) return whole.close();
    Object.assign(job, { slice: whole, card: null });
    slice.close();
    card?.close();
  }

  /** What somebody wants to know about the work of a job. */
  async explainTo(job: Job, question: Question): Promise<Uint8Array> {
    const { card, chains, over, trail } = job;
    const { position } = question;
    if (!card) return this.process(job, () => ask(job.slice, question));
    if (position >= chains.length) throw new Refused(-1);
    if (question.type === "open") return card.opening(position);
    // Other work may take the place of this before it is the turn of the question.
    const way = standing(trail.log);
    return this.#turns.add(async () => this.#tell(trail, way, question, over.signal));
  }

  /**
   * What a session owes this device. Anybody can name a session and a key that pays for it, so a new account
   * is only kept once it is clear that they belong together.
   */
  account(session: Uint8Array, payer: Uint8Array, isClear = false): Account {
    const id = hex(session);
    const known = this.#accounts.get(id);
    if (known && !sameBytes(known.payer, payer)) throw new Error("This session belongs to somebody else.");
    if (known) return known;
    const [network, contract, number] = cut(session, 32, 32, 8);
    const account = {
      session: { network, contract, id: new BigUint64Array(number.buffer)[0] },
      payer,
      owed: 0,
      promised: 0,
      number: 0n,
      unpaid: [],
      isEmpty: false,
      asked: -Infinity,
    };
    if (isClear) this.#accounts.set(id, account);
    return account;
  }

  /** Takes a signed list that pays devices. */
  paid(body: Uint8Array): void {
    const { engine, key, onpaid } = this.place;
    if (body.length > LONGEST_LIST) throw new Error("The contract does not take such a long list.");
    const [signature, list] = cut(body, 64, null);
    const { session, number, totals } = readList(list);
    const account = this.#accounts.get(hex(session));
    if (!account) return;
    const right = engine.payment(account.session, number, totals);
    if (!sameBytes(list, right) || !engine.isSigned(account.payer, list, signature)) {
      throw new Error("This list pays nobody.");
    }
    const own = totals.find(({ device }) => sameBytes(device, key));
    const promised = 1000 * Number(own?.total ?? 0n);
    if (number <= account.number || promised <= account.promised) return;
    Object.assign(account, { number, promised, unpaid: account.unpaid.filter(({ owed }) => owed > promised) });
    onpaid?.(account.session, list, signature);
  }

  /** Works for this session no more, unless somebody pays into it again. */
  quit(session: bigint): void {
    for (const account of this.#accounts.values()) if (account.session.id === session) account.isEmpty = true;
  }

  remember(trail: Trail): void {
    if (trail.log.length > 0) this.#past.push(trail);
    this.changed();
  }

  /**
   * Whether everything fits into the memory that this device can spare. While a bigger model is on its way, a
   * device holds parts of both, so it may be twice as much for a while. Its owner is not kept waiting for what
   * it has to remember.
   */
  hasRoom(isOwn = false): boolean {
    return this.#held() + (isOwn ? 0 : this.#remembered()) <= 2 * this.place.memory;
  }

  /** MB of weights that this device still has room for. */
  get free(): number {
    return Math.max(0, this.place.memory - this.#held());
  }

  /** MB of weights that it can take in for the next stranger, who might accuse it. */
  get offer(): number {
    const busy = [...this.#services].filter(({ isIdle }) => !isIdle);
    const free = this.place.memory - this.#held(this.#taken(busy)) - this.#remembered();
    return Math.max(0, Math.min(free, answerable(this.place.time, this.#hashing)));
  }

  /** Whether it is fast enough to explain the work of a job if somebody accuses it. */
  canAnswerFor(job: Job): boolean {
    return this.#held([job]) <= answerable(this.place.time, this.#hashing);
  }

  /** Million weights per second. */
  get speed(): number {
    return Math.max(this.#speed, this.place.graphics?.speed ?? 0);
  }

  /** The best counts, because whatever else the computer did can only have made the processor look slower. */
  get #speed(): number {
    return Math.max(...this.#measured.map(({ speed }) => speed));
  }
  get #hashing(): number {
    return Math.max(...this.#measured.map(({ hashing }) => hashing));
  }

  /** Finds out how fast the processor is right now. */
  measure(): void {
    const { engine } = this.place;
    this.#measured = [...this.#measured, { speed: engine.speed(), hashing: engine.hashing() }].slice(-MEASURED);
  }

  /** MB that it takes to remember what it signed. */
  #remembered(): number {
    return this.#trails().reduce((sum, { bytes }) => sum + bytes, 0) / 1e6;
  }

  /** MB of weights that it holds for these jobs together. */
  #held(jobs = this.#taken()): number {
    const held = new Map(jobs.flatMap((job) => [...job.holdings(this.place.engine)]));
    return [...held.values()].reduce((sum, bytes) => sum + bytes, 0) / 1e6;
  }

  changed(): void {
    this.place.onchange?.();
  }

  left(service: Service): void {
    this.#services.delete(service);
    this.changed();
  }
}

/** What a message takes from whoever sent it as long as it waits. See `MOST_WAITING`. */
const costOf = (bytes: Uint8Array) => Math.max(bytes.length, LEAST_WAITING);

/** Whether a device has done too much for nothing. It counts positions, because whoever hires it names the price. */
function isOverdue({ owed, promised, unpaid }: Account): boolean {
  const positions = unpaid.reduce((sum, { count }) => sum + count, 0);
  return owed - promised > LITTLE && positions > PATIENCE;
}

/** The place of the gate row in a layer's list. */
function placeOfGate(model: Uint8Array): number {
  const [, , heads, groups, head] = new Uint32Array(model.slice(0, 36).buffer);
  return groups * (1 + Math.ceil(head / 32)) + heads + 3;
}
