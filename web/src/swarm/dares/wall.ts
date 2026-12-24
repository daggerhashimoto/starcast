/** The dares in the contract and the claims on them, as people see them. It hears of everything that changes. */
import type { Chain } from "../chain/chain.ts";
import { type DareRecord, type DareState, type Dares, type Place, isQuestion } from "../chain/dares.ts";
import type { Happened } from "../chain/events.ts";
import { MODELS } from "../models/catalog.ts";
import { hex } from "../protocol.ts";
import type * as Page from "../state.ts";
import { type Case, readCase } from "./case.ts";
import { type Dare, type Problem, type Rules, isProblem } from "./rules.ts";

/** So many open dares it shows: the first ones, which are those of the makers of this page, and the newest ones. */
const FIRST = 24;
const NEWEST = 40;
/** Many more than that can come while the page is open, but not any number. */
const MOST = 200;
/** The contract passes at most so many places in line at once, so this is enough to look at. */
const IN_LINE = 50;
/** What happens at the same time is looked at together, and after a failed look there is another one, in ms. */
const TOGETHER = 150;
const AGAIN = 5_000;

/** Whoever knows the words of the models. */
export interface Reader {
  read(model: string, rules: Rules): Promise<Dare | Problem>;
  spell(model: string, tokens: readonly number[]): Promise<string>;
}

/** A dare of the contract. */
export interface Entry {
  id: number;
  record: DareRecord;
  state: DareState;
  /** Its model, and what its rules mean. */
  model: string;
  dare: Dare;
  /** All that can still win, the first one first. */
  places: ReadonlyMap<number, Place>;
}

/** A claim, and what this page has heard about it. */
export interface Known extends Case {
  dare: number;
  place: number;
  player: string;
  /** The same in letters. */
  text: string;
  said: string;
  objection: Page.Objection | null;
  /** The newest dispute about it that is not over, and the last ledger for whoever's turn it is. */
  dispute: { id: bigint; deadline: number } | null;
  /** The transaction that made it public. */
  hash: string | null;
}

export class Wall {
  readonly #chain: Chain;
  readonly #contract: Dares;
  readonly #reader: Reader;
  readonly #onchange: () => void;
  readonly #entries = new Map<number, Entry>();
  /** Those that this page cannot show. */
  readonly #strange = new Set<number>();
  readonly #claims = new Map<bigint, Known>();
  /** What has to be read again: dares, and the questions of claims. */
  readonly #stale = { dares: new Set<number>(), claims: new Set<bigint>() };
  /** What only events tell, by question: the transaction of a claim, and the newest objection. */
  readonly #hashes = new Map<bigint, string>();
  readonly #objections = new Map<bigint, { objection: Page.Objection; dispute: Known["dispute"] }>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #turn: Promise<void> = Promise.resolve();
  #isRead = false;

  constructor(chain: Chain, contract: Dares, reader: Reader, onchange: () => void) {
    this.#chain = chain;
    this.#contract = contract;
    this.#reader = reader;
    this.#onchange = onchange;
  }

  /** Reads all that can still be won, and `others` in any case. Then it hears of what comes later. */
  async open(others: readonly number[] = []): Promise<void> {
    const count = await this.#contract.count();
    const states = await this.#contract.states(Array.from({ length: count }, (_, i) => i + 1));
    const open = [...states].filter(([, { prize }]) => prize > 0n).map(([id]) => id).sort((a, b) => a - b);
    for (const id of [...others, ...open.slice(0, FIRST), ...open.slice(-NEWEST)]) this.#stale.dares.add(id);
    this.#chain.watch((event) => this.#hear(event));
    await this.refresh();
  }

  /** Null before everything was read once. */
  get entries(): readonly Entry[] | null {
    return this.#isRead ? [...this.#entries.values()].sort((a, b) => a.id - b.id) : null;
  }

  entry(id: number): Entry | undefined {
    return this.#entries.get(id);
  }

  /** The claims on dares that can still be won. */
  get claims(): readonly Known[] {
    return [...this.#claims.values()].sort((a, b) => a.from - b.from);
  }

  claim(question: bigint): Known | undefined {
    return this.#claims.get(question);
  }

  /** Reads what has changed, and this dare with all claims on it in any case. */
  refresh(dare?: number): Promise<void> {
    if (dare !== undefined) this.#stale.dares.add(dare);
    for (const claim of this.#claims.values()) if (claim.dare === dare) this.#stale.claims.add(claim.question);
    clearTimeout(this.#timer);
    this.#timer = undefined;
    this.#turn = this.#turn.then(() => this.#read());
    return this.#turn;
  }

  // ------------------------------------------------------------------ news

  #hear(event: Happened): void {
    if ("dare" in event && this.#hasRoomFor(Number(event.dare))) this.#stale.dares.add(Number(event.dare));
    if (event.name === "claimed") this.#hashes.set(event.question, event.hash);
    const question = this.#questionOf(event);
    if (question !== undefined) {
      this.#stale.claims.add(question);
      void this.#object(event, question).catch((error: unknown) => console.warn("An objection is lost:", error));
    }
    if ("dare" in event || question !== undefined) this.#refreshSoon();
  }

  #hasRoomFor(dare: number): boolean {
    return this.#entries.has(dare) || this.#entries.size + this.#stale.dares.size < MOST;
  }

  #questionOf(event: Happened): bigint | undefined {
    if ("question" in event) return event.question;
    if (event.name === "accused" || event.name === "caught") return isQuestion(event.session) ? event.session : undefined;
    if (!("dispute" in event)) return undefined;
    return [...this.#objections].find(([, { dispute }]) => dispute?.id === event.dispute)?.[0];
  }

  /** Keeps up with an objection against a claim. */
  async #object(event: Happened, question: bigint): Promise<void> {
    const link = this.#chain.linkTo(event.hash);
    const before = this.#objections.get(question);
    if (event.name === "accused") {
      const until = this.#chain.timeOf(event.deadline);
      const none = { said: null, right: null, lost: 0 };
      const objection: Page.Objection = { device: hex(event.device), step: "asking", until, ...none, link };
      this.#objections.set(question, { objection, dispute: { id: event.dispute, deadline: event.deadline } });
    } else if ((event.name === "shown" || event.name === "pointed") && before) {
      const { deadline, dispute: id } = event;
      const objection = { ...before.objection, until: this.#chain.timeOf(deadline) };
      this.#objections.set(question, { objection, dispute: { id, deadline } });
    } else if (event.name === "closed" && before) {
      const isDropped = event.gave_up && before.objection.step === "asking";
      const objection = isDropped ? { ...before.objection, step: "dropped" as const, until: null } : before.objection;
      this.#objections.set(question, { objection, dispute: null });
    } else if (event.name === "caught") {
      const { device, finding, loss } = event;
      const lost = Number(loss.burned + loss.finder + loss.buyer);
      const words = finding ? await this.#wrongWord(question, finding) : { said: null, right: null };
      const step = finding ? "proven" : "silent";
      this.#objections.set(question, { objection: { device: hex(device), step, until: null, ...words, lost, link }, dispute: null });
      this.#refreshSoon();
    }
  }

  /** What the devices say that the AI said, and what it does say, if that is what they got wrong. */
  async #wrongWord(question: bigint, found: { kind: number; position: number; index: number }) {
    if (found.kind !== NEXT_TOKEN) return { said: null, right: null };
    const { prompt, reply, model } = this.#claims.get(question) ?? (await readCase(this.#chain, question));
    const words = [reply[found.position - prompt.length + 1], found.index];
    const [said, right] = await Promise.all(words.map((token) => this.#spell(model, [token])));
    return { said, right };
  }

  /** The text that these tokens stand for, without the blank that some models put in front. */
  async #spell(model: string, tokens: readonly number[]): Promise<string> {
    return (await this.#reader.spell(model, tokens)).trim();
  }

  #refreshSoon(ms = TOGETHER): void {
    this.#timer ??= setTimeout(() => void this.refresh(), ms);
  }

  // ------------------------------------------------------------------ reading

  async #read(): Promise<void> {
    const { dares, claims } = this.#stale;
    const [ids, questions] = [[...dares].filter((id) => !this.#strange.has(id)), new Set(claims)];
    dares.clear();
    claims.clear();
    try {
      const states = await this.#contract.states(ids);
      const records = await this.#contract.records(ids.filter((id) => !this.#entries.has(id)));
      for (const some of this.#byModel(ids, records)) {
        await this.#readDares(some, states, records);
        await this.#readClaims(questions);
        this.#isRead = true;
        this.#onchange();
      }
    } catch (error) {
      console.warn("The dares could not be read:", error);
      ids.forEach((id) => dares.add(id));
      questions.forEach((question) => claims.add(question));
      this.#refreshSoon(AGAIN);
    }
  }

  /** The words of a big model take a while to load, so the dares of the small ones do not wait for them. */
  #byModel(ids: readonly number[], records: ReadonlyMap<number, DareRecord>): number[][] {
    const modelOf = (id: number) => this.#entries.get(id)?.model ?? hex(records.get(id)?.model ?? new Uint8Array());
    const sizeOf = (id: number) => MODELS.findIndex((known) => known.id === modelOf(id));
    const groups = [-1, ...MODELS.keys()].map((size) => ids.filter((id) => sizeOf(id) === size));
    const [first = [], ...others] = groups.filter(({ length }) => length > 0);
    return [first, ...others];
  }

  async #readDares(
    ids: readonly number[],
    states: ReadonlyMap<number, DareState>,
    records: ReadonlyMap<number, DareRecord>,
  ): Promise<void> {
    for (const id of ids) {
      const state = states.get(id);
      const known = this.#entries.get(id) ?? (await this.#meet(id, records.get(id)));
      if (!state || !known) continue;
      const last = Math.min(state.notes, state.next + IN_LINE - 1);
      const places = state.prize > 0n ? await this.#contract.places(id, state.next, last) : new Map();
      this.#entries.set(id, { ...known, state, places });
    }
  }

  /** Reads the rules of a dare for the first time. Null if they are not what people would expect. */
  async #meet(id: number, record: DareRecord | undefined): Promise<Omit<Entry, "state" | "places"> | null> {
    if (!record) return null;
    const model = hex(record.model);
    const { before, after, most, words, stop, allowed, goals } = record;
    const dare = MODELS.some((known) => known.id === model)
      ? await this.#reader.read(model, { before, after, most, words, stop, allowed, goals })
      : { problem: "This page does not know its AI." };
    if (!isProblem(dare)) return { id, record, model, dare: dare as Dare };
    console.debug("Dare", id, "is not shown:", dare.problem);
    this.#strange.add(id);
    return null;
  }

  /** Reads all claims that are new, and those that have changed. */
  async #readClaims(changed: ReadonlySet<bigint>): Promise<void> {
    const open = new Set<bigint>();
    for (const { id: dare, places, record, model } of this.#entries.values()) {
      for (const [place, [step, player, question]] of places) {
        if (step !== "Asked") continue;
        open.add(question);
        const known = this.#claims.get(question);
        if (known && !changed.has(question)) continue;
        const found = await readCase(this.#chain, question);
        const [text, said] = await Promise.all([
          known?.text ?? this.#spell(model, textIn(found.prompt, record)),
          known && String(known.reply) === String(found.reply) ? known.said : this.#spell(model, spoken(found.reply, record)),
        ]);
        this.#claims.set(question, { ...found, dare, place, player, text, said, objection: null, dispute: null, hash: null });
      }
    }
    for (const [question, known] of this.#claims) {
      if (!open.has(question)) this.#claims.delete(question);
      const { objection = null, dispute = null } = this.#objections.get(question) ?? {};
      Object.assign(known, { objection, dispute });
      known.hash = this.#hashes.get(question) ?? null;
    }
  }
}

/** The kind of a finding about the next token, as the contract counts them. */
const NEXT_TOKEN = 4;

/** What the player wrote, out of all that the AI has read. */
const textIn = (prompt: readonly number[], { before, after }: Rules) =>
  prompt.slice(before.length, prompt.length - after.length);

/** A reply without the token that only ends it. */
const spoken = (reply: readonly number[], { stop }: Rules) => (reply.at(-1) === stop ? reply.slice(0, -1) : reply);
