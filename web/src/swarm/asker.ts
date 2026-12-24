/**
 * The person who asks. Hires the devices that are there, spreads a model over them, writes answers and
 * pays everybody with one signature.
 *
 * The more devices, the bigger the model: a better plan is prepared in the background while the old one
 * goes on working, and takes over between two answers.
 */
import type { Caught } from "./dispute.ts";
import { type Engine, type Session, answerBytes, join, u32 } from "./engine.ts";
import { Guesser } from "./guess.ts";
import { later } from "./later.ts";
import { Line, type LineEvents, type Stage } from "./line.ts";
import type { Member, Seat, Terms } from "./member.ts";
import type { Job } from "./models/catalog.ts";
import { partsOf } from "./parts.ts";
import { type Hand, type Parts, type Plan, SLOW, mend, plan, slice } from "./plan.ts";
import { MOST_LISTED, encode, hex, readList } from "./protocol.ts";
import type { Time } from "./time.ts";
import { type Writing, write } from "./write.ts";

/** Units for working through 2^17 bytes of weights a thousand times: 0.0000008 USDC for a gigabyte. */
const PRICE = 1 / 2 ** 17;
/** The most that a device may want to be paid. See `Place.wants`. */
export const WAGE = 1e9 * PRICE;
/** The smallest amount of money there is, a thousand times. No device gets less for a word. */
const LEAST = 1000;
/** Positions after which a device gets a new signature. It stops working after 1,024 without one. */
const PAY_AFTER = 96;
/**
 * A model is left alone for so long, in ms, if its words took so many times as long as they may. Then the
 * computer has something else to do, or too little memory.
 */
const RECOVERY = 300_000;
const MUCH = 1.5;
/** Words of an answer that say how quick a model is. */
const ENOUGH = 8;
/** Devices often come several at a time, so wait a moment before spreading a model anew, in ms. */
const SETTLE = 250;
/** How long a device that could not load its part is left alone, in ms. */
const REST = 30_000;
/** Seconds that a message to a stranger probably takes there and back, until that is measured. */
const WAY = 0.015;
/** How long devices get to sign for the last words of an answer that somebody stopped, in ms. */
const LAST_CALL = 4_000;

/** A model that the swarm can run. */
export interface Brain {
  readonly name: string;
  /** Its config and roots. */
  readonly model: Uint8Array;
  /** Left out, it answers. */
  readonly job?: Job;
  /** Stands for its list of words, if guesses are wanted. A smaller model with the same list can make them. */
  readonly words?: string;
  /** Is called when devices start to load it, so that everything else can be loaded as well. */
  prepare?(): void;
}

/** A model spread over some devices. */
export interface Team<B extends Brain = Brain> {
  readonly brain: B;
  readonly line: Line;
}

export interface Payment {
  number: bigint;
  /** What all devices in the list get, in units. */
  total: bigint;
  list: Uint8Array;
  signature: Uint8Array;
}

/** Devices from a list, by their places in it. */
export interface Picked {
  /** The next bigger model takes these. Empty if those who are here can run it, or if all others are not enough. */
  needed: number[];
  /** Any of these would get something to do then, too. */
  useful: number[];
}

/** What one device did for an answer in one of its places. */
export interface Share {
  seat: Seat;
  positions: number;
  /** Thousandths of a unit. */
  earned: number;
  /** The hash that stands for all its work, which it signed. */
  work: Uint8Array;
  wasWrong: boolean;
}

/** What to write. See `write`. */
export type Question = Omit<Writing, "line" | "words" | "signal" | "guesser">;

export interface Answer<B extends Brain = Brain> {
  /** The model that wrote it. */
  brain: B;
  words: readonly number[];
  shares: Share[];
  /** Null if there was nothing to pay, or no money to pay it with. */
  payment: Payment | null;
}

/** What a contract asks. */
export interface Task {
  /** Its number, which counts as a session. */
  id: bigint;
  prompt: readonly number[];
  /** The most tokens to answer, and the one that ends the answer early. */
  words: number;
  stop: number;
}

/** The answer for a contract. */
export interface Solution {
  words: readonly number[];
  /** What the contract wants to see of it. */
  bytes: Uint8Array;
  /** The key of the device that vouches for each slice. It needs a stake for every one of them. */
  signers: Uint8Array[];
}

export interface AskerEvents extends Pick<LineEvents, "light" | "checked" | "doubted" | "unsolved"> {
  /** A device came, left, loaded something or got another slice. */
  changed?(): void;
  /** The swarm goes on without a device. `caught` holds the proof if it can be proven wrong. */
  out?(member: Member, why: "gone" | "wrong", caught: Caught | null): void;
  paid?(payment: Payment): void;
}

/** Money that a contract holds for the devices. */
export interface Fund {
  /** Number 0 means that there is no money yet. Then only the own devices work. */
  session: Session;
  /** Units in the session. */
  deposit: number;
  time: Time;
}

/** Who pays, and with what. */
export interface Purse extends Fund {
  /** Its key signs the payments. */
  engine: Engine;
  payer: Uint8Array;
}

/** What a device did so far. Money is in thousandths of a unit. */
export interface Tally {
  key: Uint8Array;
  positions: number;
  earned: number;
  /** What it earned in the session that pays now, and what the newest list with its name promises it. */
  owed: number;
  promised: number;
  wasWrong: boolean;
}

interface Known<B extends Brain> {
  readonly brain: B;
  terms: Terms;
  parts: Parts;
  /** Devices that could not load their part of it, and when they can be asked again. */
  unfit: Map<string, number>;
  /** It took far too long for its words, and is left alone until then. */
  slowUntil: number;
}

interface Work<B extends Brain> extends Team<B> {
  readonly known: Known<B>;
  readonly guesser: Guesser | undefined;
}

/** Who works where. */
type Places = Pick<Plan, "cuts" | "seats">;

/** A small model that guesses for a bigger one, on one of the asking person's own devices. */
interface Help<B extends Brain> {
  readonly known: Known<B>;
  readonly line: Line;
  readonly member: Member;
}

export class Asker<B extends Brain = Brain> {
  #purse: Purse;
  readonly #events: AskerEvents;
  /** Smallest first. */
  readonly #models: Known<B>[];
  readonly #members = new Map<string, Member>();
  /** Devices of the person who asks. They work without money. */
  readonly #own = new Set<string>();
  /** Everybody who ever was here, by key. */
  readonly #tallies = new Map<string, Tally>();
  #team: Work<B> | null = null;
  #next: Work<B> | null = null;
  #help: Help<B> | null = null;
  /** Lines that work for a contract. */
  readonly #errands = new Set<Line>();
  /** The model that is wanted, even if there is a bigger one. */
  #wanted: Known<B> | null = null;
  #usable = later();
  #isAnswering = false;
  /** Whether a team is at work. It is not replaced then, if it can go on. */
  #isWriting = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  /** Ends when all devices that could not load their part have rested. */
  #rest: ReturnType<typeof setTimeout> | undefined;
  #lists = 0n;

  constructor(purse: Purse, brains: readonly B[], events: AskerEvents = {}) {
    this.#purse = purse;
    this.#events = events;
    this.#models = brains.map((brain) => this.#know(brain)).sort((a, b) => weight(a.parts) - weight(b.parts));
  }

  /** The model that works now, and the one that is being prepared. */
  get team(): Team<B> | null {
    return this.#team;
  }

  get next(): Team<B> | null {
    return this.#next;
  }

  /** Whether everybody who is here has been considered for a place. */
  get isSettled(): boolean {
    return this.#timer === undefined && this.#rest === undefined;
  }

  get members(): readonly Member[] {
    return [...this.#members.values()];
  }

  /** All models that a team can run, smallest first, and how big their parts are. */
  get models(): readonly { brain: B; parts: Parts }[] {
    return this.#forTeams;
  }

  get #forTeams(): Known<B>[] {
    return this.#models.filter(({ brain }) => jobOf(brain) !== "guesses");
  }

  /** What the devices can do for a model. */
  hands(brain: B): Hand[] {
    return this.#hands(this.#models.find((known) => known.brain === brain)!);
  }

  /** Whom of these it would like to have here. Those in front are preferred. */
  pick(others: readonly Omit<Hand, "id">[]): Picked {
    const all = others.map((hand, i): Hand => ({ way: WAY, ...hand, id: `other ${i}` }));
    const places = (hands: Hand[]) => hands.map((hand) => all.indexOf(hand));
    const newest = (this.#next ?? this.#team)?.known;
    const models = this.#forTeams;
    const bigger = models.slice(newest ? models.indexOf(newest) + 1 : 0);
    for (const known of newest ? [...bigger, newest] : bigger) {
      const here = this.#hands(known);
      const planned = (more: Hand[]) => {
        const found = plan(known.parts, [...here, ...more]);
        return found && found.seconds <= SLOW ? found : null;
      };
      if (!planned(all)) continue;
      const count = all.findIndex((_, i) => planned(all.slice(0, i)));
      let needed = count < 0 ? all : all.slice(0, count);
      // Some of them may be too small to be of any use.
      for (const one of needed) {
        const rest = needed.filter((other) => other !== one);
        if (planned(rest)) needed = rest;
      }
      const hasJob = (one: Hand) => planned([...needed, one])?.seats.some((ids) => ids.includes(one.id));
      return { needed: places(needed), useful: places(all.filter((one) => !needed.includes(one) && hasJob(one))) };
    }
    return { needed: [], useful: [] };
  }

  tally({ id, key }: Pick<Member, "id" | "key">): Tally {
    let tally = this.#tallies.get(id);
    if (!tally) {
      tally = { key, positions: 0, earned: 0, owed: 0, promised: 0, wasWrong: false };
      this.#tallies.set(id, tally);
    }
    return tally;
  }

  /** Units that nobody has earned yet. */
  get left(): number {
    return this.#purse.deposit - this.#owed() / 1000;
  }

  /** Units that all answers have cost so far. */
  get spent(): number {
    return [...this.#tallies.values()].reduce((sum, { earned }) => sum + earned, 0) / 1000;
  }

  /**
   * Pays from another session from now on, or from the same one with more money. What the devices sign
   * names the session, so they get new places. They have everything they need for them already.
   *
   * `lists` were signed for this session before the page was closed, the newest one last.
   */
  fund(fund: Fund, lists: readonly Uint8Array[] = []): void {
    const { session, time } = fund;
    const isNew = session.id !== this.#purse.session.id;
    if (isNew) this.pay();
    this.#purse = { ...this.#purse, ...fund };
    if (!isNew) return;
    for (const tally of this.#tallies.values()) tally.owed = tally.promised = 0;
    this.#lists = 0n;
    for (const { number, totals } of lists.map(readList)) {
      this.#lists = number;
      for (const { device, total } of totals) {
        const tally = this.tally({ id: hex(device), key: device });
        tally.owed = tally.promised = 1000 * Number(total);
      }
    }
    for (const known of this.#models) {
      known.terms = { ...known.terms, session, time };
      known.unfit.clear();
    }
    this.#arrange();
  }

  /** Takes a device in. It must have proven that its key is its own. `isOwn` says that it wants no money. */
  add(member: Member, isOwn = false): void {
    // With somebody new it is worth trying again what took too long before.
    if (!this.#tallies.has(member.id)) for (const known of this.#models) known.slowUntil = 0;
    if (this.tally(member).wasWrong || member.port.ended) return member.port.close();
    // It called again before the end of its old connection was noticed.
    const old = this.#members.get(member.id);
    if (old) this.#lose(old, "gone", null);
    this.#members.set(member.id, member);
    if (isOwn) this.#own.add(member.id);
    member.onlost = () => this.#lose(member, "gone", null);
    this.#events.changed?.();
    this.#arrangeSoon();
  }

  /**
   * Somebody found out that this device was right. It gets what it earned, and may come back. False if it
   * never had to go.
   */
  forgive(id: string): boolean {
    const tally = this.#tallies.get(id);
    if (!tally?.wasWrong) return false;
    tally.wasWrong = false;
    tally.earned += tally.owed - tally.promised;
    return true;
  }

  /** Another model that the swarm can run from now on. */
  learn(brain: B): void {
    this.#models.push(this.#know(brain));
    this.#models.sort((a, b) => weight(a.parts) - weight(b.parts));
    this.#arrangeSoon();
  }

  /** Goes over to this model and stays with it. With null, it is the biggest one again. */
  prefer(brain: B | null): void {
    this.#wanted = this.#models.find((known) => known.brain === brain) ?? null;
    this.#arrangeSoon();
  }

  /**
   * The keys of the devices that would vouch for an answer to a contract, one for every slice, so a key can be
   * in there twice. Null if the own devices cannot do it.
   */
  signers(brain: B): Uint8Array[] | null {
    const found = this.#ownPlan(this.#models.find((known) => known.brain === brain)!);
    return found && few(found.seats).map((id) => this.#members.get(id)!.key);
  }

  /**
   * Answers what a contract asks. Only devices of the person who asks do that, because everybody who is part
   * of such an answer can bring it down.
   *
   * With `say`, it is a lie: the devices sign that the AI begins with these tokens. Everybody who does the
   * work again can prove that they were wrong.
   */
  async solve(brain: B, task: Task, say?: readonly number[]): Promise<Solution> {
    for (;;) {
      const found = await this.#solve(this.#models.find((one) => one.brain === brain)!, task, say);
      if (found) return found;
    }
  }

  /** Null if somebody was wrong or has gone, and nobody else did the same work. */
  async #solve(known: Known<B>, task: Task, say?: readonly number[]): Promise<Solution | null> {
    const { id, prompt, words: most, stop } = task;
    const found = this.#ownPlan(known);
    if (!found) throw new Error("The devices of this page cannot run this AI by themselves.");
    // They check each other from the first word on, or a mistake could cost a stake. A lie would not get far then.
    const places = say ? few(found.seats).map((id) => [id]) : found.seats;
    const { light, checked, doubted, unsolved } = this.#events;
    const terms = { ...known.terms, session: { ...known.terms.session, id }, isAnswer: true };
    let isAtWork = false;
    const line = new Line(terms, found.cuts, {
      light: (...all) => light?.(...all),
      checked: (...all) => checked?.(...all),
      // Nobody new comes into this line, so it ends when nobody is left for one of its slices.
      changed: () => void (isAtWork && !line.complete && line.close()),
      out: (member, why, caught) => this.#lose(member, why, caught),
      doubted: (doubt) => doubted?.(doubt),
      unsolved: (matter) => unsolved?.(matter),
    });
    this.#errands.add(line);
    try {
      const { stages } = line;
      const coming = places.flatMap((ids, i) => ids.map((id) => line.add(stages[i], this.#members.get(id)!)));
      await Promise.allSettled(coming);
      if (!line.complete) {
        // If somebody has left, those who are still here can share the model in another way.
        if (places.flat().some((id) => !this.#members.has(id))) return null;
        throw new Error("The devices of this page did not get everything they need.");
      }
      isAtWork = true;
      if (say) {
        const [{ job, member }] = stages.at(-1)!.seats;
        member.port.send(encode("say", { job, from: prompt.length - 1 }, u32(...say)));
      }
      const words = await write({ prompt, stops: new Set([stop]), most, line });
      const positions = prompt.length + words.length - 1;
      const done = stages.map(({ seats }) => seats.filter(({ works }) => works.length === positions));
      const chosen = few(done.map((seats) => seats.map(({ member }) => member.id)));
      const parts = done.map((seats, i) => seats.find(({ member }) => member.id === chosen[i])!.part);
      const signers = chosen.map((id) => this.#members.get(id)!.key);
      return { words, bytes: answerBytes(known.brain.model, words, parts), signers };
    } catch (error) {
      if (isAtWork && !line.complete) return null;
      throw error;
    } finally {
      this.#errands.delete(line);
      line.close();
    }
  }

  /** Waits until a model can be used that is good for this, or until it is this very one. See `prefer`. */
  async ready(wanted: Job | B = "answers"): Promise<Team<B>> {
    const isMeant = (brain: B) => (typeof wanted === "string" ? jobOf(brain) : brain) === wanted;
    while (!this.#team || !isMeant(this.#team.brain)) await this.#usable.promise;
    return this.#team;
  }

  /**
   * Writes one answer, as soon as there is a model that is good for this, or the one that is wanted. `ask`
   * turns the conversation into tokens for it. If so many devices leave that only another model can go on, it
   * is called again, and the answer starts anew.
   *
   * `signal` ends the answer early. If it ends before there is a word, this fails with its reason.
   */
  async answer(
    ask: (brain: B) => Question | Promise<Question>,
    signal?: AbortSignal,
    wanted?: Job | B,
  ): Promise<Answer<B>> {
    if (this.#isAnswering) throw new Error("One answer at a time.");
    this.#isAnswering = true;
    const before = new Map<Seat, number>();
    const lines = new Set<Line>();
    let words: readonly number[] = [];
    let brain: B | undefined;
    let question!: Question;
    const end = (brain: B): Answer<B> => ({
      brain,
      words,
      shares: this.#shares([...lines], before),
      payment: this.pay(),
    });
    try {
      for (;;) {
        this.#isWriting = false;
        const team: Team<B> = await orAborted(this.ready(wanted), signal);
        this.#isWriting = true;
        if (words.length === 0) signal?.throwIfAborted();
        if (team.brain !== brain) {
          brain = team.brain;
          question = await ask(brain);
          if (words.length > 0) await question.onchange?.((words = []), 0);
        }
        const { line } = team;
        const { guesser, known } = this.#team!;
        lines.add(line);
        for (const seat of line.seats) if (!before.has(seat)) before.set(seat, seat.positions);
        /** Seconds for each word, as they came. */
        const paces: number[] = [];
        let last = Infinity;
        const onchange: Writing["onchange"] = async (all, same) => {
          const [time, more] = [(performance.now() - last) / 1000, all.length - words.length];
          if (time > 0 && more > 0) paces.push(time / more);
          words = all;
          const enough = await question.onchange?.(all, same);
          last = performance.now();
          return enough;
        };
        try {
          const writing = write({ ...question, onchange, words, line, guesser, signal });
          words = await orAborted(writing, signal, LAST_CALL);
          // The one in the middle, because a dispute can take a while and says nothing about the model.
          const pace = paces.sort((a, b) => a - b)[Math.floor(paces.length / 2)];
          if (paces.length >= ENOUGH && pace > MUCH * SLOW) known.slowUntil = performance.now() + RECOVERY;
          return end(brain);
        } catch (error) {
          if (signal?.aborted && words.length > 0) return end(brain);
          // If too many devices left, another line goes on from the last word.
          if (signal?.aborted || this.#team?.line === line) throw error;
        }
      }
    } finally {
      this.#isAnswering = this.#isWriting = false;
      this.#swap();
      this.#arrangeSoon();
    }
  }

  /** Signs what every device has earned so far, and tells them. Null if there is nothing to sign. */
  pay(): Payment | null {
    const { engine, session, deposit } = this.#purse;
    // The contract does not take a promise that the deposit does not cover, so it is not made.
    if (session.id === 0n || this.#owed() / 1000 > deposit) return null;
    // Whoever has no place in this list has an older one, which still counts.
    const devices = [...this.#tallies]
      .filter(([, { owed, wasWrong }]) => owed >= 1000 && !wasWrong)
      .sort(([, a], [, b]) => b.owed - b.promised - (a.owed - a.promised))
      .slice(0, MOST_LISTED);
    if (devices.length === 0) return null;
    const totals = devices.map(([, { key, owed }]) => ({ device: key, total: BigInt(Math.floor(owed / 1000)) }));
    const number = ++this.#lists;
    const list = engine.payment(session, number, totals);
    const signature = engine.sign(list);
    for (const [id, tally] of devices) {
      tally.promised = tally.owed;
      this.#members.get(id)?.port.send(encode("paid", { number: Number(number) }, join(signature, list)));
    }
    const payment = { number, total: totals.reduce((sum, { total }) => sum + total, 0n), list, signature };
    this.#events.paid?.(payment);
    return payment;
  }

  /** Signs the last list and lets everybody go. */
  close(): void {
    clearTimeout(this.#timer);
    clearTimeout(this.#rest);
    this.pay();
    for (const line of this.#lines) line.close();
    this.#team = this.#next = this.#help = null;
    for (const member of this.#members.values()) {
      member.onlost = () => undefined;
      member.port.close();
    }
    this.#members.clear();
  }

  get #lines(): Line[] {
    const works = [this.#team, this.#next, this.#help].filter((work) => work !== null);
    return [...works.map(({ line }) => line), ...this.#errands];
  }

  /** What the session owes everybody, in thousandths of a unit. */
  #owed(): number {
    return [...this.#tallies.values()].reduce((sum, { owed, wasWrong }) => sum + (wasWrong ? 0 : owed), 0);
  }

  #know(brain: B): Known<B> {
    const { engine, session, payer, time } = this.#purse;
    const { model } = brain;
    const parts = partsOf(engine, model);
    const price = (lo: number, hi: number) => Math.max(LEAST, Math.ceil(PRICE * slice(parts, lo, hi).work));
    const terms = { engine, session, payer, model, modelId: engine.fingerprint(model), price, time };
    return { brain, parts, terms, unfit: new Map(), slowUntil: 0 };
  }

  /** Who did what since `before`. */
  #shares(lines: Line[], before: Map<Seat, number>): Share[] {
    return lines.flatMap(({ seats }) => {
      return seats.flatMap((seat): Share[] => {
        const positions = seat.positions - (before.get(seat) ?? 0);
        if (positions === 0 || !seat.chain) return [];
        const { wasWrong } = this.tally(seat.member);
        const earned = seat.terms.session.id > 0n ? positions * seat.price : 0;
        return [{ seat, positions, earned, work: seat.chain, wasWrong }];
      });
    });
  }

  #lose(member: Member, why: "gone" | "wrong", caught: Caught | null): void {
    const isWrong = why === "wrong";
    const tally = this.tally(member);
    // A liar may have left before anybody noticed, or it may have called again.
    const now = this.#members.get(member.id);
    if (now !== member && (!isWrong || tally.wasWrong)) return;
    this.#members.delete(member.id);
    console.debug(`${member} is ${why}.`);
    if (isWrong) {
      tally.wasWrong = true;
      // No list will name it again.
      tally.earned -= tally.owed - tally.promised;
    }
    for (const line of this.#lines) line.drop(member, isWrong);
    member.port.close();
    now?.port.close();
    this.#events.out?.(member, why, caught);
    this.#arrange();
  }

  #arrangeSoon(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#arrange(), SETTLE);
  }

  /** Mends what is there, and prepares something better if the devices allow it. */
  #arrange(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#events.changed?.();
    if (this.#team) this.#mend(this.#team);
    if (this.#next) this.#mend(this.#next);
    this.#swap();
    this.#getHelp();
    const wanted = this.#best();
    if (!wanted) return;
    // What is being prepared gets ready first, or it would lose what is half loaded. It can be spread better, and
    // be paid from a new session, afterwards.
    const aim = this.#next ?? this.#team;
    const { known, plan } = wanted;
    const isPaid = aim?.line.terms === known.terms;
    const isEven = aim?.line.stages.length === plan.seats.length;
    const isGood = aim?.known === known && (aim === this.#next || (isPaid && isEven));
    const isChecked = !aim || this.#unchecked(aim.line.stages.map(staff)) <= this.#unchecked(plan.seats);
    if (isGood && isChecked && !this.#isStuck(aim)) return;
    this.#next?.line.close();
    console.debug(`Preparing ${known.brain.name}, cut at ${plan.cuts}, with ${this.members.join(" ")}.`);
    this.#next = this.#build(known, plan);
    this.#events.changed?.();
  }

  /** How the own devices alone run a model. If possible with the slices that they have already. */
  #ownPlan(known: Known<B>): Places | null {
    if (this.#team?.known === known) {
      const { cuts, seats } = placesIn(this.#team.line);
      const own = seats.map((ids) => ids.filter((id) => this.#own.has(id)));
      if (own.every((ids) => ids.length > 0)) return { cuts, seats: own };
    }
    return plan(known.parts, this.#hands(known).filter(({ isOwn }) => isOwn));
  }

  /**
   * The model that is wanted, or else the biggest one that the devices can run fast enough. Starts with the
   * smallest to be quick, and goes on with the smallest that answers. That one may be slow: it is better than none.
   */
  #best(): { known: Known<B>; plan: Plan } | null {
    const isMeant = (known: Known<B>) => !this.#wanted || known === this.#wanted || jobOf(known.brain) === "stories";
    const plans = this.#forTeams.filter(isMeant).flatMap((known) => {
      const found = plan(known.parts, this.#hands(known));
      return found ? { known, plan: found } : [];
    });
    if (!this.#team) return plans[0] ?? null;
    const { known, line } = this.#team;
    const same = plans.find((one) => one.known === known);
    const first = plans.find(({ known }) => jobOf(known.brain) === "answers");
    if (!first) return same ?? (this.#isStuck(this.#team) ? plans[0] : undefined) ?? null;
    if (jobOf(known.brain) !== "answers") return first;
    // What works now is paid from an old session, or by nobody. It has everything for the new one, so that is quick.
    if (same && line.terms !== known.terms) return same;
    const isQuick = ({ known, plan }: (typeof plans)[number]) => plan.seconds <= SLOW && known.slowUntil < performance.now();
    return plans.filter((one) => one === first || isQuick(one)).at(-1) ?? null;
  }

  /** Whom to hire for a model: everybody if there is money, and who did not just fail to load it. */
  #hands({ unfit }: Known<B>): Hand[] {
    const hasMoney = this.#purse.session.id > 0n;
    return this.members
      .filter(({ id }) => (hasMoney || this.#own.has(id)) && !((unfit.get(id) ?? 0) > performance.now()))
      .map(({ id, about, way }) => {
        const isOwn = this.#own.has(id);
        return { id, room: about.memory * 1e6, speed: about.speed * 1e6, way: isOwn ? 0 : (way ?? WAY), isOwn };
      });
  }

  #build(known: Known<B>, { cuts, seats }: Places): Work<B> {
    const { light, checked, doubted, unsolved } = this.#events;
    const line = new Line(known.terms, cuts, {
      light: (...all) => light?.(...all),
      checked: (...all) => checked?.(...all),
      signed: (seat, positions) => this.#signed(seat, positions),
      changed: () => {
        this.#events.changed?.();
        this.#swap();
      },
      out: (member, why, caught) => this.#lose(member, why, caught),
      doubted: (doubt) => doubted?.(doubt),
      unsolved: (matter) => unsolved?.(matter),
    });
    const guesser = known.brain.words === undefined ? undefined : new Guesser();
    const work = { brain: known.brain, known, line, guesser };
    known.brain.prepare?.();
    seats.forEach((ids, i) => ids.forEach((id) => this.#seat(work, line.stages[i], this.#members.get(id)!)));
    return work;
  }

  #seat({ known, line }: Omit<Help<B>, "member">, stage: Stage, member: Member, then = () => {}): void {
    line.add(stage, member).then(then, (error: unknown) => {
      if (this.#members.get(member.id) !== member) return;
      console.debug(`${member} does not take layers ${stage.lo} to ${stage.hi} of ${known.brain.name}:`, error);
      known.unfit.set(member.id, performance.now() + REST);
      this.#arrangeSoon();
      clearTimeout(this.#rest);
      this.#rest = setTimeout(() => {
        this.#rest = undefined;
        this.#arrangeSoon();
      }, REST);
    });
  }

  /**
   * If the devices are far away, one of the asking person's own loads a small model that guesses what comes
   * next. When strangers hold most of the big one, there is room for it.
   */
  #getHelp(): void {
    if (!this.#team?.guesser) return;
    const { known: big, guesser } = this.#team;
    const small = this.#models.find(({ brain }) => brain.words === big.brain.words);
    let hands: Hand[] = [];
    if (small && small !== big) {
      const { bytes } = slice(small.parts, 0, small.parts.layers.length);
      hands = this.#hands(small).filter(({ id, isOwn, room }) => isOwn && this.#held(id) + bytes <= room);
    }
    const help = this.#help;
    const isHere = hands.some(({ id }) => id === help?.member.id);
    if (help && help.known === small && isHere && !this.#isStuck(help)) {
      if (help.line.complete) guesser.small = help.line;
      return;
    }
    help?.line.close();
    this.#help = null;
    if (!small || hands.length === 0 || !guesser.isFar) return;
    const [{ id }] = hands.sort((a, b) => b.speed - a.speed);
    const member = this.#members.get(id)!;
    const line = new Line(small.terms, [0, small.parts.layers.length]);
    this.#help = { known: small, line, member };
    this.#seat(this.#help, line.stages[0], member, () => this.#getHelp());
  }

  /** Bytes of models that a device holds, or will. */
  #held(id: string): number {
    const works = [this.#team, this.#next].filter((work) => work !== null);
    const stages = works.flatMap(({ known, line }) => line.stages.map((stage) => ({ known, stage })));
    const own = stages.filter(({ stage }) => staff(stage).includes(id));
    return own.reduce((sum, { known, stage: { lo, hi } }) => sum + slice(known.parts, lo, hi).bytes, 0);
  }

  /** Lets the next model take over as soon as it can, but not in the middle of an answer. */
  #swap(): void {
    if (!this.#next?.line.complete) return;
    const { known, line } = this.#next;
    if (line.terms !== known.terms) {
      // The session has changed in the meantime. A new line for the same devices has everything at once.
      this.#next = null;
      this.#next = this.#build(known, placesIn(line));
      return line.close();
    }
    if (this.#isWriting && this.#team && !this.#isStuck(this.#team)) return;
    const old = this.#team;
    this.#team = this.#next;
    this.#next = null;
    old?.line.close();
    this.#usable.resolve();
    this.#usable = later();
    this.#events.changed?.();
    this.#arrangeSoon();
  }

  /** How many slices only have one device, and that is a stranger. */
  #unchecked(seats: readonly string[][]): number {
    return seats.filter((ids) => ids.length === 1 && !this.#own.has(ids[0])).length;
  }

  /** Nobody is left for some slice. */
  #isStuck({ line }: Pick<Work<B>, "line">): boolean {
    return line.stages.some(({ seats, coming }) => seats.length + coming.length === 0);
  }

  /** Makes sure that every slice has two devices, and that nobody stands around. */
  #mend(work: Work<B>): void {
    const { known, line } = work;
    // Another line is about to replace one that is paid from an old session.
    if (line.terms !== known.terms) return;
    const { cuts, seats } = placesIn(line);
    const more = mend(known.parts, cuts, seats, this.#hands(known));
    more.forEach((ids, i) => ids.forEach((id) => this.#seat(work, line.stages[i], this.#members.get(id)!)));
  }

  #signed(seat: Seat, positions: number): void {
    const tally = this.tally(seat.member);
    const earned = seat.terms.session.id > 0n ? positions * seat.price : 0;
    tally.positions += positions;
    tally.earned += earned;
    if (seat.terms.session.id !== this.#purse.session.id) return;
    tally.owed += earned;
    // Less than a unit cannot be paid.
    if (tally.owed - tally.promised >= Math.max(1000, PAY_AFTER * seat.price)) this.pay();
  }
}

const jobOf = ({ job = "answers" }: Brain): Job => job;

/** One device for every slice, and as few different ones as possible: each of them has to put down a stake. */
function few(seats: readonly string[][]): string[] {
  const chosen = new Array<string>(seats.length);
  const isOpen = (i: number) => chosen[i] === undefined;
  while (seats.some((_, i) => isOpen(i))) {
    const count = (id: string) => seats.filter((ids, i) => isOpen(i) && ids.includes(id)).length;
    const ids = [...new Set(seats.filter((_, i) => isOpen(i)).flat())];
    if (ids.length === 0) throw new Error("Nobody did some of the work.");
    const best = ids.reduce((best, id) => (count(id) > count(best) ? id : best));
    seats.forEach((ids, i) => {
      if (isOpen(i) && ids.includes(best)) chosen[i] = best;
    });
  }
  return chosen;
}

/** Who works on a slice, or will. */
const staff = ({ seats, coming }: Stage): string[] => [...seats, ...coming].map(({ member }) => member.id);

/** Where a line cuts its model, and who works on every slice. */
const placesIn = ({ stages }: Line): Places => ({ cuts: [0, ...stages.map(({ hi }) => hi)], seats: stages.map(staff) });

/** Bytes to work through for a word. */
const weight = (parts: Parts) => slice(parts, 0, parts.layers.length).work;

/** Waits for `promise`, but only until `ms` after `signal` has ended. Then it fails with its reason. */
async function orAborted<T>(promise: Promise<T>, signal: AbortSignal | undefined, ms = 0): Promise<T> {
  if (!signal) return promise;
  const over = later<never>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const end = () => (timer = setTimeout(() => over.reject(signal.reason), ms));
  if (signal.aborted) end();
  else signal.addEventListener("abort", end);
  try {
    return await Promise.race([promise, over.promise]);
  } finally {
    signal.removeEventListener("abort", end);
    clearTimeout(timer);
  }
}
