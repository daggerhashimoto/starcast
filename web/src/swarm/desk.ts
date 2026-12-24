/**
 * The desk of the person who asks: the conversation, the models that can answer it, and what the page has
 * to know about all of this, in the words of `state.ts`. It lives in a worker, so the page stays quick.
 */
import {
  Asker,
  type Brain,
  type Fund,
  type Picked,
  type Question,
  type Share,
  type Solution,
  type Task,
  type Team,
} from "./asker.ts";
import {
  type Dare,
  type Problem,
  type Rules,
  type Speaker,
  type Wish,
  findGoal,
  isProblem,
  makeDare,
  promptOf,
  readDare,
  readText,
} from "./dares/rules.ts";
import type { Caught } from "./dispute.ts";
import { type Engine, sameBytes } from "./engine.ts";
import type { Matter } from "./judge.ts";
import type { Doubt } from "./line.ts";
import type { Offer } from "./link/announcement.ts";
import { FarPort } from "./link/far.ts";
import { type Input, Member, type Seat } from "./member.ts";
import { type KnownModel, modelBytes } from "./models/catalog.ts";
import type { Network } from "./models/source.ts";
import { type Tokenizer, loadTokenizer } from "./models/tokenizer.ts";
import { LocalPort } from "./port.ts";
import { encode, hex } from "./protocol.ts";
import { describe, describeModel, isStalled, leadOf, progress } from "./roll.ts";
import { closeUp } from "./rows.ts";
import type { Catch, Device, Flash, Lie, Model, Proof, State, Turn } from "./state.ts";
import { messagesFor } from "./talk.ts";
import { Text } from "./text.ts";

/** The page hears about news at most this often, in ms. */
const PACE = 16;
/** The longest answer, and the least room that is left for one, in tokens. */
const LONGEST = 512;
const ROOM = 256;
/** Numbers of a row that go along with a flash of light. */
const SAMPLE = 64;
/** The speed is that of the words in this time, in ms. That of a download changes more often. */
const LATELY = 2_000;
const LONG = 10_000;
/**
 * How the tiny model's tales begin. It always goes on in the same way, and not every tale is a good one.
 * They come at so many words a second that people can read along, with this pause between them, in ms.
 */
const TALES = [
  "Once upon a time, there was a little star named Max.",
  "Once upon a time, there was a little boat named Lily.",
  "Once upon a time, there was a little bird named Lucy.",
  "Once upon a time, there was a little snail named Mia.",
  "Once upon a time, there was a little robot named Max.",
  "Once upon a time, there was a little train named Sue.",
  "Once upon a time, there was a little mouse named Mia.",
];
const READING = 8;
const BETWEEN = 3_000;

/** What is new. Everything in it takes the place of what the page had. */
export interface News {
  /** The page fills in `here` and `stake`. */
  devices?: Device[];
  model?: Model | null;
  models?: Model[];
  /** The model that is being prepared while the other one works, and how much of it has arrived. */
  next?: State["next"];
  /** Left out if nothing has changed. */
  doubt?: State["doubt"];
  tale?: State["tale"];
  /** Answers and catches that are new or have changed. */
  turns: Turn[];
  catches: Catch[];
  flashes: Flash[];
}

/** What the desk needs the page for. */
export interface Office {
  tell(news: News): void;
  /** What the contract needs to see that a device was wrong. `found` is the number of the catch. */
  prove(found: number, liar: string, finder: Uint8Array, evidence: Uint8Array): void;
  /**
   * Somebody was wrong and did not show its work, or it is not clear who it was. The page finds out. There
   * is a catch for every suspect, for the case that it was this one.
   */
  pursue(matter: Matter, catches: Catch[]): void;
  /** The newest list that pays every device. The page keeps it, in case it gets closed. */
  keep(list: Uint8Array, signature: Uint8Array): void;
}

/** A model, and how to talk to it. */
interface Voice extends Brain {
  known: KnownModel;
  /** Its words. They are loaded once somebody needs them. */
  tokenizer(): Promise<Tokenizer>;
}

/** A dare that somebody plays. Every question is a try at it then, without what was said before. */
export interface Played {
  id: number;
  /** The fingerprint of its model, in hex. */
  model: string;
  dare: Dare;
}

/** What a player wrote in a dare, and what the AI said to it. */
export interface Try {
  dare: number;
  typed: string;
  /** In tokens. */
  text: readonly number[];
  reply: readonly number[];
}

/** A question that has its answer. */
interface Said {
  question: string;
  answer: string;
  tokens: readonly number[];
  voice: Voice;
}

/** An answer, or a tale of the tiny model. */
interface Writing {
  turn: Turn;
  readonly isTale: boolean;
  /** The dare that this is a try at. */
  readonly played: Played | null;
  readonly over: AbortController;
  /** The position that gives the first word. */
  start: number;
  /** What everything before this has cost. */
  before: number;
  /** When there were how many words, lately. */
  pace: Pace;
  /** The positions of each device that another one agrees with. */
  readonly checked: Map<Seat, Set<number>>;
}

/** When there was how much, lately. */
type Pace = [time: number, count: number][];

export class Desk {
  readonly #payer: Uint8Array;
  readonly #office: Office;
  readonly #asker: Asker<Voice>;
  readonly #said: Said[] = [];
  #played: Played | null = null;
  /** By the numbers of the answers. */
  readonly #tries = new Map<number, Try>();
  /** What is being written, or was last. */
  #writing: Writing | null = null;
  /** The question that waits for its answer or gets it. */
  #asked: Writing | null = null;
  /** `told` ends when no more tales are told. */
  #tales: { readonly over: AbortController; readonly told: Promise<void> } | null = null;
  #turns = 0;
  #catches = 0;
  /** How every device looked last. Those that are gone stay in the picture until the next question. */
  readonly #seen = new Map<string, Device>();
  readonly #gone = new Map<string, Device>();
  /** Who can run which model, and for which devices that was worked out. */
  #models: { for: string; list: Model[] } = { for: "", list: [] };
  /** How quickly the next model arrives. */
  #coming: { name: string; loaded: number; pace: Pace } | null = null;

  /** What the page does not know yet. */
  readonly #changed = new Map<number, Turn>();
  #single: Pick<News, "doubt" | "tale"> = {};
  #catchesFound: Catch[] = [];
  #flashes: Flash[] = [];
  #isStale = true;
  #timer: ReturnType<typeof setTimeout> | undefined;

  /** `payer` is the engine's public key. */
  constructor(engine: Engine, payer: Uint8Array, fund: Fund, office: Office) {
    this.#payer = payer;
    this.#office = office;
    this.#asker = new Asker<Voice>({ engine, payer, ...fund }, [], {
      changed: () => this.#look(),
      light: (...all) => this.#light(...all),
      checked: (...all) => this.#check(...all),
      out: (member, _, caught) => this.#out(member, caught),
      doubted: (doubt) => this.#wonder(doubt),
      unsolved: (matter) => this.#unsolved(matter),
      paid: ({ total, list, signature }) => {
        this.#flash({ type: "paid", total: Number(total) });
        office.keep(list, signature);
      },
    });
  }

  /** Another model that the swarm can run from now on. Nothing is loaded before it is needed. */
  learn(known: KnownModel, network?: Network): void {
    let words: Promise<Tokenizer> | null = null;
    const tokenizer = () => {
      words ??= loadTokenizer(known, network);
      words.catch(() => (words = null));
      return words;
    };
    const prepare = () => void tokenizer().catch(() => undefined);
    const { name, job } = known;
    this.#asker.learn({ name, job, model: modelBytes(known), words: known.tokenizer?.sha256, prepare, known, tokenizer });
    this.#look();
  }

  /** Takes a device in. The page has made sure that whoever is behind the port owns this key. */
  async join(port: MessagePort, key: Uint8Array, isOwn: boolean): Promise<void> {
    const member = await Member.meet(isOwn ? new LocalPort(port) : new FarPort(port));
    if (!sameBytes(member.key, key)) return member.port.close();
    this.#gone.delete(member.id);
    this.#asker.add(member, isOwn);
  }

  /** Whom of these devices, by what they offer, it would like to have here. */
  pick(others: readonly Pick<Offer, "memory" | "speed">[]): Picked {
    return this.#asker.pick(others.map(({ memory, speed }) => ({ room: memory * 1e6, speed: speed * 1e6 })));
  }

  /** Pays from another session from now on. `lists` were signed for it before, the newest one last. */
  fund(fund: Fund, lists: readonly Uint8Array[]): void {
    this.#asker.fund(fund, lists);
  }

  /** Has the tiny model tell tales until another one can answer. */
  tell(): Promise<void> {
    if (!this.#tales) {
      const over = new AbortController();
      this.#tales = { over, told: this.#tell(over) };
    }
    return this.#tales.told;
  }

  async #tell(over: AbortController): Promise<void> {
    if (!this.#asker.models.some(({ brain }) => brain.job === "stories")) return;
    for (const start of TALES) {
      if (over.signal.aborted || this.#canAnswer(this.#asker.team)) return;
      await this.#write(this.#begin("", over, true), start);
      await Promise.race([pause(BETWEEN), this.#asker.ready()]);
    }
  }

  /** Answers a question, as soon as there is a model that can. There is only one answer at a time. */
  async ask(question: string): Promise<void> {
    if (this.#asked) return;
    const over = new AbortController();
    const isOver = new Promise<void>((resolve) => over.signal.addEventListener("abort", () => resolve()));
    const writing = (this.#asked = this.#begin(question, over));
    // Until then, the tales go on.
    await Promise.race([this.tell(), isOver]);
    if (over.signal.aborted) this.#change(writing, { step: "stopped" });
    else await this.#write(writing, question);
    this.#asked = null;
  }

  #begin(question: string, over: AbortController, isTale = false): Writing {
    const id = ++this.#turns;
    const turn: Turn = { id, question, words: [], step: "waiting", problem: null, cost: 0, speed: 0, proof: null };
    const played = isTale ? null : this.#played;
    const before = this.#asker.spent;
    const writing: Writing = { turn, isTale, played, over, start: 0, before, pace: [], checked: new Map() };
    this.#change(writing, played ? { dare: played.id, hit: null } : {});
    return writing;
  }

  /** Has the devices write the answer to a question, or a tale that begins like this. */
  async #write(writing: Writing, asked: string): Promise<void> {
    const { over, isTale, played } = writing;
    const rules = played?.dare.rules;
    writing.before = this.#asker.spent;
    this.#writing = writing;
    this.#gone.clear();
    this.#look();

    let text!: Text;
    /** What a player wrote, in tokens. */
    let own: readonly number[] = [];
    const start = async (voice: Voice): Promise<Question> => {
      const { known } = voice;
      const tokenizer = await voice.tokenizer();
      if (played) own = countable(readText({ model: known, tokenizer }, played.dare, asked));
      const prompt = rules
        ? promptOf(rules, own)
        : isTale
          ? tokenizer.chat([{ role: "user", content: asked }])
          : this.#prompt(voice, tokenizer, asked);
      // A tale has its first words already.
      const told = isTale ? [asked] : [];
      writing.start = prompt.length - 1 - told.length;
      // In a dare, an answer ends where the contract says, and nowhere else.
      const stops = new Set(rules ? [rules.stop] : known.stop);
      const most = rules?.words ?? Math.min(LONGEST, known.config.positions - prompt.length);
      text = new Text(tokenizer, stops);
      const onchange = async (words: readonly number[], same: number) => {
        text.write(words, same);
        const pieces = [...told, ...text.pieces];
        const hit = rules && { hit: hitIn(rules, words) };
        this.#change(writing, { step: "writing", words: pieces, speed: speed(writing.pace, words.length), ...hit });
        // Once there is a model that can answer, the tale ends with this sentence.
        if (isTale && this.#canAnswer(this.#asker.next)) return text.isWhole ? words.length : undefined;
        if (isTale) await pause(1000 / READING);
        return rules ? undefined : text.enough(most);
      };
      return { prompt, stops, most, onchange };
    };
    try {
      const wanted = played ? this.#voiceOf(played.model) : isTale ? "stories" : "answers";
      const { brain, words, shares, payment } = await this.#asker.answer(start, over.signal, wanted);
      if (isTale) return this.#change(writing, { step: over.signal.aborted ? "stopped" : "done" });
      text.end();
      const proof: Proof = {
        model: brain.name,
        modelId: brain.known.id,
        shares: shares.map((share) => this.#share(writing, share)),
        payment: payment && {
          number: Number(payment.number),
          total: Number(payment.total),
          key: hex(this.#payer),
          signature: hex(payment.signature),
        },
        links: [],
      };
      if (played) this.#tries.set(writing.turn.id, { dare: played.id, typed: asked, text: own, reply: words });
      else this.#said.push({ question: asked, answer: `${text}`, tokens: words, voice: brain });
      const hit = rules && { hit: hitIn(rules, words) };
      this.#change(writing, { step: over.signal.aborted ? "stopped" : "done", words: [...text.pieces], proof, ...hit });
    } catch (error) {
      if (over.signal.aborted) return this.#change(writing, { step: "stopped" });
      this.#change(writing, { step: "failed", problem: error instanceof Error ? error.message : String(error) });
    }
  }

  /** Ends the answer, or no longer waits for it. Tales go on. */
  stop(): void {
    this.#asked?.over.abort();
  }

  /** Asks a device to lie, to show that it is noticed. */
  lie(device: string, how: Lie): void {
    const member = this.#asker.members.find(({ id }) => id === device);
    member?.port.send(encode("lie", { how }));
  }

  /** This device was right after all. False if nobody had sent it away. */
  forgive(device: string): boolean {
    return this.#asker.forgive(device);
  }

  /** Signs the last list and lets everybody go. */
  close(): void {
    for (const one of [this.#asked, this.#tales]) one?.over.abort();
    this.#asker.close();
  }

  // ------------------------------------------------------------------ dares

  /** Every question is a try at this dare from now on, or a part of the conversation again. */
  play(played: Played | null): void {
    this.#played = played;
    this.#asker.prefer(played && this.#voiceOf(played.model));
  }

  /** What is wrong with a text for the dare that is played, in words for people. Null if it counts. */
  async check(typed: string): Promise<string | null> {
    if (!this.#played) return null;
    const { model, dare } = this.#played;
    const text = readText(await this.#speaker(model), dare, typed);
    return isProblem(text) ? text.problem : null;
  }

  /** Reads the rules that a contract keeps, for people. */
  async read(model: string, rules: Rules): Promise<Dare | Problem> {
    return readDare(await this.#speaker(model), rules);
  }

  /** Makes the rules for what somebody wants the AI to say. It is the AI that answers here at the moment. */
  async make(wish: Wish): Promise<Omit<Played, "id"> | Problem> {
    const { known } = (this.#played && this.#voiceOf(this.#played.model)) ?? (await this.#asker.ready()).brain;
    const dare = makeDare(await this.#speaker(known.id), wish);
    return isProblem(dare) ? dare : { model: known.id, dare };
  }

  /** The text that these tokens stand for. */
  async spell(model: string, tokens: readonly number[]): Promise<string> {
    const { tokenizer } = await this.#speaker(model);
    const decoder = tokenizer.decoder();
    return tokens.map((token) => decoder.push(token)).join("") + decoder.end();
  }

  /** What was written and said in a try. Null if this answer was none, or did not get to its end. */
  tryAt(turn: number): Try | null {
    return this.#tries.get(turn) ?? null;
  }

  /** The keys of the devices of this page that would vouch for an answer of this model. See `Asker.signers`. */
  signers(model: string): Uint8Array[] | null {
    return this.#asker.signers(this.#voiceOf(model));
  }

  /** Has the devices of this page sign an answer for a contract. With `say`, it is a lie. See `Asker.solve`. */
  solve(model: string, task: Task, say?: readonly number[]): Promise<Solution> {
    return this.#asker.solve(this.#voiceOf(model), task, say);
  }

  #voiceOf(model: string): Voice {
    const found = this.#asker.models.find(({ brain }) => brain.known.id === model);
    if (!found) throw new Error("This page does not know this AI.");
    return found.brain;
  }

  async #speaker(model: string): Promise<Speaker> {
    const voice = this.#voiceOf(model);
    return { model: voice.known, tokenizer: await voice.tokenizer() };
  }

  // ------------------------------------------------------------------ the conversation

  /** The conversation as the model reads it, without its beginning if it is too long. */
  #prompt(voice: Voice, tokenizer: Tokenizer, question: string): number[] {
    const { known } = voice;
    for (let first = 0; first <= this.#said.length; first++) {
      const before = this.#said.slice(first).map((said) => {
        return { ...said, tokens: said.voice === voice ? said.tokens : undefined };
      });
      const prompt = tokenizer.chat(messagesFor(known, before, question));
      if (prompt.length + ROOM <= known.config.positions) return prompt;
    }
    throw new Error("This question is too long for the AI.");
  }

  /** Whether this team has everything, and a model that answers questions. */
  #canAnswer(team: Team<Voice> | null): boolean {
    return !!team?.line.complete && team.brain.job === "answers";
  }

  #change(writing: Writing, changes: Partial<Turn>): void {
    const cost = Math.max(0, Math.round(this.#asker.spent - writing.before));
    writing.turn = { ...writing.turn, ...changes, cost };
    if (writing.isTale) this.#single.tale = writing.turn;
    else this.#changed.set(writing.turn.id, writing.turn);
    this.#tellSoon();
  }

  #share({ checked }: Writing, { seat, positions, earned, work, wasWrong }: Share): Proof["shares"][number] {
    return {
      device: seat.member.id,
      layers: [seat.lo, seat.hi],
      words: positions,
      paid: Math.round(earned / 1000),
      work: hex(work),
      checked: checked.get(seat)?.size ?? 0,
      caught: wasWrong,
    };
  }

  // ------------------------------------------------------------------ what happens in the swarm

  /** The word that a position gives. While the devices still read the question, it is the first one. */
  #word(position: number): number {
    return Math.max(0, position - (this.#writing?.start ?? 0));
  }

  #light(from: number, by: Member | null, to: Member | null, rows: Input): void {
    // Several positions can travel together. The last one counts, and tokens say nothing to the eye.
    const width = this.#asker.team?.brain.known.config.d ?? rows.length;
    const isRow = by !== null && to !== null;
    const row = isRow ? sample(rows.subarray(rows.length - width)) : undefined;
    const count = isRow ? rows.length / width : 1;
    const flash: Flash = { type: "light", word: this.#word(from + count - 1), from: by?.id ?? null, to: to?.id ?? null };
    this.#flash(row ? { ...flash, row } : flash);
  }

  #check(position: number, by: Seat, of: Seat): void {
    const { start, checked } = this.#writing ?? {};
    if (!checked || position < start!) return;
    for (const seat of [by, of]) checked.set(seat, (checked.get(seat) ?? new Set()).add(position));
    // Whichever of the two was first, the page shows the device that leads the slice being checked.
    const stage = this.#asker.team?.line.stages.find(({ seats }) => seats.includes(by));
    const [checker, runner] = stage && leadOf(stage) === by ? [of, by] : [by, of];
    const word = this.#word(position);
    this.#flash({ type: "check", by: checker.member.id, of: runner.member.id, word, right: true });
    this.#look();
  }

  #out(member: Member, caught: Caught | null): void {
    const last = this.#seen.get(member.id) ?? this.#gone.get(member.id);
    this.#seen.delete(member.id);
    if (last) this.#gone.set(member.id, { ...last, step: caught ? "caught" : "gone" });
    if (caught) this.#found(caught);
    this.#look();
  }

  #found({ liar, finder, verdict, evidence, row }: Caught): void {
    const { model } = this.#asker.team!.brain;
    const found = this.#catch(liar.id, finder.id, verdict.position);
    this.#catchesFound.push({ ...found, ...closeUp(model, verdict, row) });
    this.#flash({ type: "check", by: finder.id, of: liar.id, word: found.word, right: false });
    this.#office.prove(found.id, liar.id, finder.key, evidence);
  }

  #wonder(doubt: Doubt | null): void {
    const devices = doubt && ([doubt.ran.member.id, doubt.checked.member.id] as const);
    this.#single.doubt = devices && { word: this.#word(doubt.position), devices };
    this.#tellSoon();
  }

  #unsolved(matter: Matter): void {
    const { position, suspects } = matter;
    this.#office.pursue(matter, suspects.map(({ id }) => ({ ...this.#catch(id, "", position), judge: "calling" })));
  }

  /** A catch of which nothing is known yet but the device and the position. */
  #catch(device: string, by: string, position: number): Catch {
    const [id, turn, word] = [++this.#catches, this.#writing?.turn.id ?? 0, this.#word(position)];
    const row = { layer: 0, index: 0, row: 0, said: 0, right: 0, near: [], nearFrom: 0 };
    const end = { judge: "asking", until: null, lost: 0, toFinder: 0, toAsker: 0, burned: 0, link: null } as const;
    return { id, turn, device, by, word, ...row, ...end };
  }

  // ------------------------------------------------------------------ news for the page

  #flash(flash: Flash): void {
    this.#flashes.push(flash);
    this.#tellSoon();
  }

  /** Somebody came, left, loaded something or got another place. */
  #look(): void {
    this.#isStale = true;
    this.#tellSoon();
  }

  #tellSoon(): void {
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      const swarm = this.#isStale ? this.#picture() : {};
      this.#isStale = false;
      const [turns, catches, flashes] = [[...this.#changed.values()], this.#catchesFound, this.#flashes];
      const single = this.#single;
      this.#changed.clear();
      this.#single = {};
      this.#catchesFound = [];
      this.#flashes = [];
      this.#office.tell({ ...swarm, ...single, turns, catches, flashes });
    }, PACE);
  }

  #picture(): Pick<News, "devices" | "model" | "models" | "next"> {
    const { members, team, next, models } = this.#asker;
    const checked = (seat: Seat) => this.#writing?.checked.get(seat)?.size ?? 0;
    for (const member of members) this.#seen.set(member.id, describe(this.#asker, member, checked));
    const key = [models.length, ...models.map(({ brain }) => this.#asker.hands(brain).map(({ id }) => id))].join(" ");
    if (key !== this.#models.for) this.#models = { for: key, list: models.map((one) => describeModel(this.#asker, one)) };
    const now = team ?? next;
    const all = this.#models.list;
    return {
      devices: [...this.#seen.values(), ...this.#gone.values()],
      model: all.find(({ name }) => name === now?.brain.name) ?? null,
      // Nobody waits for the one that only tells tales.
      models: all.filter((_, i) => models[i].brain.job === "answers"),
      next: this.#describeNext(),
    };
  }

  /** The model that is being prepared. As long as none can answer, that is the first one that will. */
  #describeNext(): State["next"] {
    const { team, next, models } = this.#asker;
    const isOther = next !== null && next.brain !== team?.brain;
    if (isOther && (team || next.brain.job === "answers")) {
      const { name } = next.brain;
      const stalled = isStalled(next.line.seats);
      if (this.#coming?.name !== name) this.#coming = { name, loaded: 0, pace: [] };
      const { pace } = this.#coming;
      // When devices change places, they look for what they have already. Nothing is lost, so nobody should think so.
      const loaded = Math.max(this.#coming.loaded, progress(this.#asker, next));
      this.#coming.loaded = loaded;
      const share = speed(pace, loaded, LONG);
      const isKnown = share > 0 && !stalled && performance.now() - pace[0][0] > LATELY;
      return { name, loaded, stalled, left: isKnown ? Math.ceil((1 - loaded) / share) : null };
    }
    const first = this.#models.list[models.findIndex(({ brain }) => brain.job === "answers")];
    return team?.brain.job !== "answers" && first?.missing === 0 ? { name: first.name, loaded: 0, left: null } : null;
  }
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The tokens of a player's text. Fails if the contract would not take it. */
function countable(text: { tokens: number[] } | Problem): number[] {
  if (isProblem(text)) throw new Error(text.problem);
  return text.tokens;
}

/** The pieces of an answer that say what a dare wants. */
function hitIn(rules: Rules, reply: readonly number[]): Turn["hit"] {
  const found = findGoal(rules, reply);
  return found && { word: found.at, count: found.count };
}

/** Some numbers of a row, evenly spread. */
function sample(row: Input): Int32Array {
  const count = Math.min(SAMPLE, row.length);
  return Int32Array.from({ length: count }, (_, i) => row[Math.floor((i * row.length) / count)]);
}

/** How many more there are every second, now that there are `count`. */
function speed(pace: Pace, count: number, lately = LATELY): number {
  const now = performance.now();
  pace.push([now, count]);
  while (pace.length > 2 && now - pace[0][0] > lately) pace.shift();
  const [time, before] = pace[0];
  return now > time ? Math.max(0, (1000 * (count - before)) / (now - time)) : 0;
}
