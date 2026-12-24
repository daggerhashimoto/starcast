/** Another device, as the person asking sees it, and the work it signs for. */
import {
  type Engine,
  type Part,
  type Session,
  type Statement,
  bytesOf,
  join,
  sameBytes,
  WORK,
  sessionBytes,
  sumIn,
  u32,
} from "./engine.ts";
import { later } from "./later.ts";
import type { Port } from "./port.ts";
import { type Kind, type Message, VERSION, cut, decode, encode, hex, hiring, i32s, u32s } from "./protocol.ts";
import { type Time, leastUntil } from "./time.ts";

/** How long a device may stay silent while it owes an answer, in milliseconds. */
const PATIENCE = 8_000;
/** How long a device may take to say hello. */
const HELLO = 15_000;
/**
 * How long a device may take to show something. If its graphics card did the work, the processor has to do
 * all of it again to know the numbers.
 */
const SHOWN = { open: 5_000, show: 40_000, accuse: 40_000, confirm: 40_000 };

/** A device did not do what was asked of it: it is gone, too slow, or refuses. */
export class Lost extends Error {
  constructor(why: string) {
    super(why);
    this.name = "Lost";
  }
}

/** What a device sent does not fit together: it signed for something else than it got or passed on. */
export class Unfit extends Error {
  constructor(why: string) {
    super(why);
    this.name = "Unfit";
  }
}

type Reply = "rows" | "work" | "shown" | "evidence";
type Request = "run" | "open" | "show" | "accuse" | "confirm";

interface Waiting {
  type: Reply;
  done(message: Message): void;
  fail(error: Error): void;
}

/** A device's answer to `hello`. */
export type About = Omit<Message<"hello">, "type" | "body" | "version">;

export class Member {
  readonly port: Port;
  readonly key: Uint8Array;
  /** Its key in hex. */
  readonly id: string;
  readonly about: About;
  /** Called once when it is gone. */
  onlost: () => void = () => undefined;
  /** Seconds that a message to it takes there and back, once that is known. */
  way: number | null = null;
  readonly #patience: number;
  #waiting = new Map<number, Waiting[]>();
  /** When it last said something while it owed an answer. */
  #heard = 0;
  #watch: ReturnType<typeof setTimeout> | undefined;
  #jobs = new Map<number, (message: Message<"loading" | "ready" | "failed">) => void>();
  /** By the session, in hex. See `hiring`. */
  readonly #passes = new Map<string, Uint8Array>();
  #count = 0;

  private constructor(port: Port, key: Uint8Array, about: About, patience: number) {
    this.#patience = patience;
    this.port = port;
    this.key = key;
    this.id = hex(key);
    this.about = about;
  }

  toString(): string {
    return this.id.slice(0, 6);
  }

  /** Waits until the device on the other side has introduced itself. */
  static meet(port: Port, patience = PATIENCE): Promise<Member> {
    return new Promise((resolve, reject) => {
      const giveUp = (why: string) => {
        clearTimeout(timer);
        reject(new Lost(why));
        port.close();
      };
      const timer = setTimeout(() => giveUp("The device did not say hello."), HELLO);
      let member: Member | null = null;
      port.listen({
        message: (bytes) => {
          try {
            const message = decode(bytes);
            if (member) return member.#receive(message);
            if (message.type !== "hello" || message.body.length !== 32) return giveUp("Not a device.");
            if (message.version !== VERSION) return giveUp("The device speaks another version.");
            const { kind, memory, speed, canLie, body } = message;
            member = new Member(port, body, { kind, memory, speed, canLie }, patience);
            clearTimeout(timer);
            resolve(member);
          } catch {
            giveUp("The device sent something that makes no sense.");
          }
        },
        closed: () => (member ? member.#lose() : giveUp("The device left.")),
      });
    });
  }

  #receive(message: Message): void {
    this.#heard = performance.now();
    switch (message.type) {
      case "loading":
      case "ready":
      case "failed":
        return this.#jobs.get(message.job)?.(message);
      case "refused":
        for (const waiting of this.#waiting.get(message.id) ?? []) waiting.fail(new Lost(message.why));
        this.#waiting.delete(message.id);
        return;
      case "rows":
      case "work":
      case "shown":
      case "evidence": {
        const waiting = this.#waiting.get(message.id) ?? [];
        const at = waiting.findIndex(({ type }) => type === message.type);
        if (at < 0) return;
        const [found] = waiting.splice(at, 1);
        if (waiting.length === 0) this.#waiting.delete(message.id);
        return found.done(message);
      }
      default:
        return this.port.close();
    }
  }

  /** Ends the connection if the device stays silent for too long while it owes an answer. */
  #listen(): void {
    clearTimeout(this.#watch);
    const left = this.#heard + this.#patience - performance.now();
    this.#watch = setTimeout(() => {
      if (this.#waiting.size === 0) this.#watch = undefined;
      else if (performance.now() >= this.#heard + this.#patience) this.port.close();
      else this.#listen();
    }, left);
  }

  #lose(): void {
    clearTimeout(this.#watch);
    const error = new Lost("The device left.");
    for (const waiting of [...this.#waiting.values()].flat()) waiting.fail(error);
    this.#waiting.clear();
    for (const [job, tell] of this.#jobs) {
      tell({ type: "failed", job, why: error.message, body: new Uint8Array() });
    }
    this.onlost();
  }

  /** Learns how far away it is from a reply that took `ms`. It says that it worked for `spent` microseconds. */
  clock(ms: number, spent: number): void {
    const way = Math.max(0, ms / 1000 - spent / 1e6);
    // A message may have waited behind others, so the quickest one is right. It may get slower with time.
    this.way = Math.min(way, (this.way ?? Infinity) + 0.001);
  }

  /** Sends a request and hands the replies to `replies`, in the order in which they arrive. */
  request<K extends Request>(
    type: K,
    fields: Omit<Message<K>, "type" | "body" | "id">,
    body: Uint8Array,
    replies: Waiting[],
  ): void {
    if (this.port.ended) return replies.forEach(({ fail }) => fail(new Lost("The device left.")));
    const id = ++this.#count;
    if (this.#waiting.size === 0) this.#heard = performance.now();
    this.#waiting.set(id, replies);
    if (this.#watch === undefined) this.#listen();
    this.port.send(encode(type as Kind, { id, ...fields } as never, body));
  }

  /** Sends a request with one reply and returns its bytes. */
  ask<K extends Exclude<Request, "run">>(
    type: K,
    fields: Omit<Message<K>, "type" | "body" | "id">,
    body: Uint8Array = new Uint8Array(),
  ): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Lost("The device took too long.")), SHOWN[type]);
      const reply = type === "accuse" || type === "confirm" ? "evidence" : "shown";
      this.request(type, fields, body, [
        {
          type: reply,
          done: ({ body }) => (clearTimeout(timer), resolve(body)),
          fail: (error) => (clearTimeout(timer), reject(error)),
        },
      ]);
    });
  }

  /** Shows the device that whoever asks also pays for the session. The same signature counts for all its jobs. */
  passFor({ engine, session }: Terms): Uint8Array {
    const bytes = sessionBytes(session);
    const id = hex(bytes);
    const pass = this.#passes.get(id) ?? engine.sign(hiring(bytes, this.key));
    this.#passes.set(id, pass);
    return pass;
  }

  /** Hires the device for some layers. Resolves when it has loaded them. */
  hire(
    job: number,
    fields: Omit<Message<"job">, "type" | "body" | "job">,
    body: Uint8Array,
    onload: (loaded: number, bytes: number, stalled: boolean) => void,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.port.ended) return reject(new Lost("The device left."));
      this.#jobs.set(job, (message) => {
        if (message.type === "loading") return onload(message.loaded, message.bytes, message.stalled);
        this.#jobs.delete(job);
        if (message.type === "ready") resolve();
        else reject(new Lost(message.why));
      });
      this.port.send(encode("job", { job, ...fields }, body));
    });
  }

  dismiss(job: number): void {
    this.#jobs.delete(job);
    this.port.send(encode("drop", { job }));
  }
}

/** Rows or tokens that go into some positions. */
export type Input = Uint32Array | Int32Array;

/** What a device passes on, and the hash of it for every position. */
export interface Passed {
  rows: Input;
  outs: Uint8Array[];
  /** How long it says that it worked, in ms. */
  spent: number;
}

/** What every device of a line works for. */
export interface Terms {
  engine: Engine;
  session: Session;
  /** The key that signs payments. The engine holds the secret one. */
  payer: Uint8Array;
  /** The model's config and roots, and its fingerprint. */
  model: Uint8Array;
  modelId: Uint8Array;
  /** Units for a thousand positions of some layers. */
  price(lo: number, hi: number): number;
  time: Time;
  /** The session is a question of a contract. Then everybody signs for longer, until the answer is final. */
  isAnswer?: boolean;
}

let jobs = 0;

/** A device's place in a line: some layers that it runs and signs for. */
export class Seat {
  readonly member: Member;
  readonly job = ++jobs;
  readonly lo: number;
  readonly hi: number;
  /** Resolves when the layers are loaded. */
  readonly ready: Promise<void>;
  loaded = 0;
  bytes = 0;
  /** Its download has lost the connection and will go on by itself. */
  stalled = false;
  step: "loading" | "ready" | "out" = "loading";
  /** Units for a thousand positions, and how many it signed for so far. */
  readonly price: number;
  positions = 0;
  /** What it sent for every position, and the hash that it signed for it. See `WORK`. */
  works: Uint8Array[] = [];
  hashes: Uint8Array[] = [];
  #chains: Uint8Array[] = [];
  /** What it signed last. */
  statement: Statement | null = null;
  readonly terms: Terms;
  /** It passed on rows that it has not signed for yet. */
  #owes = false;

  constructor(terms: Terms, member: Member, lo: number, hi: number, onchange: () => void) {
    this.terms = terms;
    this.member = member;
    this.lo = lo;
    this.hi = hi;
    const { session, payer, model, isAnswer = false } = terms;
    this.price = terms.price(lo, hi);
    const fields = { lo, hi, price: this.price, isAnswer };
    const body = join(sessionBytes(session), payer, member.passFor(terms), model);
    this.ready = member
      .hire(this.job, fields, body, (loaded, bytes, stalled) => {
        this.loaded = loaded;
        this.bytes = bytes;
        this.stalled = stalled;
        onchange();
      })
      .then(() => {
        this.step = "ready";
        onchange();
      });
    this.ready.catch(() => {
      this.step = "out";
      onchange();
    });
  }

  /** The hash that stands for everything it signed so far. */
  get chain(): Uint8Array | null {
    return this.#chains.at(-1) ?? null;
  }

  /**
   * Runs some positions. `into` are the hashes of what goes in. `passed` comes first: the rows to pass
   * on, or the next tokens. `signed` is what the device did at every position, once it is clear that the
   * signature is right and fits what went in and came out: `in`, `out` and the sum, which are the same
   * for everybody who did the same.
   */
  run(from: number, input: Input, into: Uint8Array[], asked: number): { passed: Promise<Passed>; signed: Promise<Uint8Array[]> } {
    // It may have a lot to do before this, or the computer sleeps in between. The ledger that it knows by then is
    // at least the one of now.
    const least = leastUntil(this.terms.time, !!this.terms.isAnswer);
    const own = later<Passed>();
    const work = later<Uint8Array[]>();
    let outs: Uint8Array[] = [];
    const fail = (error: unknown) => {
      own.reject(error);
      work.reject(error);
    };
    const start = performance.now();
    this.member.request("run", { job: this.job, from, asked }, bytesOf(input).slice(), [
      {
        type: "rows",
        done: attempt(fail, (message) => {
          if (this.#owes) throw new Unfit("The device did not sign for its work.");
          this.#owes = true;
          const { body, spent } = message as Message<"rows">;
          this.member.clock(performance.now() - start, spent);
          const passed = { ...this.#passed(body, into.length, Math.max(asked - from, 0)), spent: spent / 1000 };
          outs = passed.outs;
          own.resolve(passed);
        }),
        fail,
      },
      {
        type: "work",
        done: attempt(fail, (message) => {
          const signed = message as Message<"work">;
          if (signed.until < least) throw new Unfit("The device does not answer for its work.");
          work.resolve(this.#signed(signed, from, into, outs));
          this.#owes = false;
        }),
        fail,
      },
    ]);
    return { passed: own.promise, signed: work.promise };
  }

  /** Reads what a device passes on for `count` positions. The first `quiet` ones need no next token. */
  #passed(body: Uint8Array, count: number, quiet: number): Omit<Passed, "spent"> {
    const { engine, model } = this.terms;
    const [d, layers, , , , , vocab] = new Uint32Array(model.slice(0, 28).buffer);
    const isLast = this.hi === layers;
    if (body.length !== 4 * (isLast ? Math.max(count - quiet, 0) : count * d)) {
      throw new Unfit("The device passed on too much or too little.");
    }
    if (!isLast) {
      const outs = Array.from({ length: count }, (_, i) => engine.digest(body.subarray(4 * d * i, 4 * d * (i + 1))));
      return { rows: i32s(body), outs };
    }
    const rows = u32s(body);
    if (rows.some((token) => token >= vocab)) throw new Unfit("The device named a token that does not exist.");
    const outs = Array.from({ length: count }, (_, i) => (i < quiet ? new Uint8Array(32) : pickHash(rows[i - quiet])));
    return { rows, outs };
  }

  #signed({ until, body }: Message<"work">, from: number, into: Uint8Array[], outs: Uint8Array[]): Uint8Array[] {
    const { engine, session, modelId } = this.terms;
    if (body.length !== 64 + WORK * into.length || !this.#owes) throw new Unfit("The device signed something else.");
    const [signature, works] = cut(body, 64, null);
    const statement = { session, t: from + into.length - 1, until, device: this.member.key, signature };
    const before = from > 0 ? this.#chains[from - 1] : new Uint8Array(32);
    const { hashes, chains } = engine.follow(statement, modelId, this.lo, this.hi, before, works);
    const list = into.map((_, i) => works.subarray(WORK * i, WORK * (i + 1)));
    const fits = list.every((work, i) => {
      return sameBytes(work.subarray(0, 32), into[i]) && sameBytes(work.subarray(32, 64), outs[i]);
    });
    if (!fits) throw new Unfit("The device signed for something else than it got or passed on.");
    this.works = [...this.works.slice(0, from), ...list];
    this.hashes = [...this.hashes.slice(0, from), ...hashes];
    this.#chains = [...this.#chains.slice(0, from), ...chains];
    this.statement = statement;
    this.positions += into.length;
    return list.map((work) => join(work.subarray(0, 64), sumIn(work)));
  }

  /** What a contract needs of its work for an answer. */
  get part(): Part {
    return { hi: this.hi, statement: this.statement!, works: this.works };
  }

  leave(): void {
    if (this.step === "out") return;
    this.step = "out";
    this.member.dismiss(this.job);
  }
}

/** Hands whatever goes wrong to `fail`. */
function attempt(fail: (error: unknown) => void, work: (message: Message) => void) {
  return (message: Message) => {
    try {
      work(message);
    } catch (error) {
      fail(error);
    }
  };
}

/** The hash that a slice states as `out` when it picks a next token. */
function pickHash(token: number): Uint8Array {
  const out = new Uint8Array(32);
  out[0] = 1;
  out.set(u32(token), 28);
  return out;
}
