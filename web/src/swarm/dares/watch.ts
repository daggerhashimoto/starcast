/**
 * Works out again what others claim, and objects if it is wrong. Every page on a computer does that, so a
 * wrong claim falls as long as one honest page is open. Whoever proves it gets a part of the stake.
 *
 * Whoever signed a lie may object to it as well and then do nothing, or keep the pages busy with other
 * claims. So no page relies on what others do, except to save itself some work.
 */
import { type Posted, readPosted } from "../audit.ts";
import type { Chain } from "../chain/chain.ts";
import type { Liar } from "../judge.ts";
import { MODELS, modelBytes } from "../models/catalog.ts";
import { type Knowing, Pursuit } from "../pursue.ts";
import type * as Page from "../state.ts";
import type { Known, Wall } from "./wall.ts";

/** Pages do not all begin at once, so most of the time the first one that finds something is the only one. In ledgers. */
const SPREAD = 2;
/** Before this page looks at its own lie, others have so many ledgers, and so many ms for the work. */
const HEAD_START = { ledgers: 4, work: 15_000 };
/** Ledgers that an objection takes. Later than that, there is no use in beginning. */
const LAST_CALL = 6;
/** It remembers the work behind so many claims at once. Each of them takes as much memory as the devices had. */
const TOGETHER = 2;
/** Between two looks at something, and before another try, in ms. That gets longer each time, up to the longest. */
const PACE = 500;
const AGAIN = 3_000;
const LONGEST = 15_000;

/** Somebody who can do the work behind a claim again. `end` lets go of it. */
export interface Bench {
  worker: Knowing & { audit(posted: Posted): Promise<Liar | null> };
  end(): void;
}

/** What it needs from the rest of the page. */
export interface Eyes {
  chain: Chain;
  wall: Wall;
  judge(): Bench;
  /** Whether the page has this model already, by its fingerprint, and nothing better to do. */
  canCheck(model: string): boolean;
  /** What this page knows about a claim of its own. */
  own(question: bigint): { isLie: boolean } | undefined;
  /** The device that gets a part of the stake. These have signed the claim. */
  finder(signers: readonly string[]): Uint8Array;
  onchange(): void;
}

export class Watch {
  readonly #eyes: Eyes;
  readonly #judges: Judges;
  readonly #results = new Map<bigint, Page.Claim["checked"]>();
  /** When to look at a claim, in ms since 1970, and how often that has failed. */
  readonly #due = new Map<bigint, number>();
  readonly #failed = new Map<bigint, number>();
  #isBusy = false;

  constructor(eyes: Eyes) {
    this.#eyes = eyes;
    this.#judges = new Judges(eyes.judge, eyes.chain.sleep);
  }

  /** What this page got when it worked the reply out again. */
  result(question: bigint): Page.Claim["checked"] {
    return this.#results.get(question) ?? null;
  }

  /** Looks for claims that this page has not worked out yet. To be called whenever something has changed. */
  look(): void {
    if (this.#isBusy) return;
    this.#isBusy = true;
    void this.#work().finally(() => (this.#isBusy = false));
  }

  async #work(): Promise<void> {
    const { chain } = this.#eyes;
    for (;;) {
      const open = this.#eyes.wall.claims.filter((claim) => this.#isOpen(claim));
      open.sort((a, b) => this.#worth(b) - this.#worth(a));
      if (open.length === 0) return;
      for (const claim of open) if (!this.#due.has(claim.question)) this.#due.set(claim.question, this.#dueAt(claim));
      const next = open.find(({ model, question }) => this.#due.get(question)! <= Date.now() && this.#eyes.canCheck(model));
      if (next) await this.#check(next);
      else await chain.sleep(PACE);
    }
  }

  /**
   * What matters most comes first: its own dares, those of the makers, and then the highest prizes. Otherwise
   * somebody could keep all pages busy with long and right claims on dares of their own.
   */
  #worth({ dare }: Known): number {
    const { chain, wall } = this.#eyes;
    const { record, state } = wall.entry(dare)!;
    const isOurs = [chain.address, ...(chain.network.makers ?? [])].includes(record.owner);
    return isOurs ? Number.MAX_VALUE : Number(state.prize);
  }

  #dueAt({ question }: Known): number {
    const { chain, own } = this.#eyes;
    const { ledgers, work } = own(question) ? HEAD_START : { ledgers: SPREAD * Math.random(), work: 0 };
    return Date.now() + 1000 * chain.pace * ledgers + work;
  }

  /** Whether there is any use in looking at a claim. Of its own ones, a page only looks at its lies. */
  #isOpen({ fallen, isOver, question, until }: Known): boolean {
    const { chain, own } = this.#eyes;
    if (this.#results.has(question) || isOver || fallen !== null || chain.ledger + LAST_CALL >= until) return false;
    return own(question)?.isLie ?? true;
  }

  async #check(claim: Known): Promise<void> {
    const { question } = claim;
    this.#set(question, "running");
    try {
      const posted = await readPosted(this.#eyes.chain, question, modelOf(claim));
      const liar = posted && (await this.#judges.audit(posted));
      this.#set(question, liar ? "wrong" : "right");
      if (liar) void this.#object(claim, liar, posted).finally(() => this.#judges.forget(posted));
      else if (posted) this.#judges.forget(posted);
    } catch (error) {
      console.warn("A claim could not be worked out:", error);
      const failed = 1 + (this.#failed.get(question) ?? 0);
      this.#failed.set(question, failed);
      this.#due.set(question, Date.now() + pause(failed));
      this.#set(question, null);
    }
  }

  /** Has the contract make the device show its work, until it has given itself away or its time is up. */
  async #object({ dare, question, signers }: Known, liar: Liar, posted: Posted): Promise<void> {
    const { chain, finder, wall } = this.#eyes;
    const judge = this.#judges.of(posted);
    // This page may have been loaded again since it objected.
    const before = wall.claim(question)?.dispute;
    let pursuit = before ? await Pursuit.resume(chain, judge, before.id).catch(() => null) : null;
    for (let tries = 1; pursuit || (await this.#isNeeded(question)); tries++) {
      try {
        pursuit ??= await Pursuit.start(chain, judge, liar.claim);
        await pursuit.finish(liar.id, finder(signers), () => undefined);
        pursuit = null;
        await wall.refresh(dare);
      } catch (error) {
        console.warn("An objection did not get on:", error);
        await chain.sleep(pause(tries));
      }
    }
  }

  /**
   * Waits as long as somebody else has a dispute about a claim, but not too long to object in time. False once
   * the claim has fallen, or if it is too late.
   */
  async #isNeeded(question: bigint): Promise<boolean> {
    const { chain, wall } = this.#eyes;
    for (;;) {
      const claim = wall.claim(question);
      if (!claim || claim.isOver || claim.fallen !== null || chain.ledger >= claim.until) return false;
      // An objection that comes later than this does not hold the prize back any more.
      const last = claim.from + chain.setup.window - LAST_CALL;
      if (!claim.dispute || chain.ledger >= last) return true;
      await chain.sleep(PACE);
    }
  }

  #set(question: bigint, result: Page.Claim["checked"]): void {
    if (result === null) this.#results.delete(question);
    else this.#results.set(question, result);
    this.#eyes.onchange();
  }
}

/** The config and the roots of the model that a claim is about. */
const modelOf = ({ model }: Known) => modelBytes(MODELS.find(({ id }) => id === model)!);

const pause = (tries: number) => Math.min(AGAIN * tries, LONGEST);

type Awake = Bench & { liar: Liar | null; isBusy: boolean };

/**
 * Those who have done the work behind a claim again. There is only memory for a few. Whoever has had nothing to
 * do for the longest time makes room, and the work is done once more if a device answers after all.
 */
class Judges {
  readonly #start: () => Bench;
  readonly #sleep: Chain["sleep"];
  /** The one that was used last comes last. */
  readonly #awake = new Map<Posted, Awake>();

  constructor(start: () => Bench, sleep: Chain["sleep"]) {
    this.#start = start;
    this.#sleep = sleep;
  }

  audit(posted: Posted): Promise<Liar | null> {
    return this.#use(posted, ({ liar }) => liar);
  }

  /** What it takes to go after whoever was wrong. */
  of(posted: Posted): Knowing {
    return {
      missing: (...given) => this.#use(posted, ({ worker }) => worker.missing(...given)),
      prove: (...given) => this.#use(posted, ({ worker }) => worker.prove(...given)),
    };
  }

  forget(posted: Posted): void {
    this.#awake.get(posted)?.end();
    this.#awake.delete(posted);
  }

  async #use<T>(posted: Posted, work: (judge: Awake) => T | Promise<T>): Promise<T> {
    let judge = this.#awake.get(posted);
    if (!judge) await this.#makeRoom();
    const isNew = !judge;
    judge ??= { ...this.#start(), liar: null, isBusy: true };
    judge.isBusy = true;
    this.#awake.delete(posted);
    this.#awake.set(posted, judge);
    try {
      if (isNew) judge.liar = await judge.worker.audit(posted);
      return await work(judge);
    } catch (error) {
      // Maybe its worker is broken, so the next try gets another one.
      this.forget(posted);
      throw error;
    } finally {
      judge.isBusy = false;
    }
  }

  async #makeRoom(): Promise<void> {
    while (this.#awake.size >= TOGETHER) {
      const idle = [...this.#awake].find(([, { isBusy }]) => !isBusy);
      if (idle) this.forget(idle[0]);
      else await this.#sleep(PACE);
    }
  }
}
