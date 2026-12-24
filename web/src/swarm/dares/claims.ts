/**
 * The claims of this page on prizes. Each of them goes on by itself until the end, also after the page was
 * loaded again.
 *
 * The devices sign the answer before anything is on the ledger. Then the text takes a place in line, hidden
 * behind a hash. Text and answer are shown in one transaction, so nobody can get in between.
 */
import type { Task } from "../asker.ts";
import type { Chain } from "../chain/chain.ts";
import type { Dares, Place, Showing } from "../chain/dares.ts";
import { Refusal } from "../chain/sender.ts";
import type { Remote } from "../calls.ts";
import type { AskerWorker } from "../asker.worker.ts";
import { hex } from "../protocol.ts";
import type { Stakes } from "../stakes.ts";
import type * as Page from "../state.ts";
import type { Keeper } from "./keeper.ts";
import { findGoal, promptOf } from "./rules.ts";
import type { Entry, Wall } from "./wall.ts";

/** Ledgers that have to be left to show a text. A transaction that comes too late shows it as well. */
const ROOM = 12;
/** The contract wants signatures that are good for a while. Ledgers after which they are made anew. */
const FRESH = 45;
/** The devices get a random reward of up to so many units. It makes every question a new one. */
const REWARDS = 1_000;
/**
 * Bytes of an answer that fit into a claim. The rest of the transaction is the call itself and the records
 * that it touches, which hold what the AI reads and what the player wrote of it. Both are in tokens.
 */
const roomFor = (slices: number, read: number, written: number) => 129_000 - 204 * slices - 8 * read - 16 * written;
/** How often in a row a step can fail. */
const TRIES = 20;

/** Codes with which the contracts refuse a claim. */
const LOW_STAKE = 125;
const SHORT_UNTIL = 126;
const ASKED = 129;
const OVER = 206;

const TOO_SMALL = "Your own devices have to sign this, and they cannot hold this AI by themselves.";

/** There is no use in trying again. The message is for people. */
class Hopeless extends Error {}

/** What this page has to remember of a claim. Nothing of it is secret once the text is shown. */
interface Kept {
  id: string;
  dare: number;
  isLie: boolean;
  step: Page.Claim["step"];
  problem: string | null;
  /** What the player wrote and what the AI says, for people. */
  typed: string;
  reply: string;
  /** The text in tokens. The salt hides it behind the hash. */
  text: readonly number[];
  salt: string;
  /** Chosen before the devices sign, because the number of the question follows from it. */
  reward: number;
  question: string | null;
  signers: readonly string[];
  /** What the devices signed, in hex, and when. Not needed any more once it is on the ledger. */
  answer: string | null;
  signedAt: number;
  place: number | null;
  /** The transactions so far. */
  hashes: readonly (readonly [label: string, hash: string])[];
}

interface Own extends Kept {
  /** The answer in the page that it is about. Forgotten when the page is loaded again. */
  turn: number | null;
}

/** What the claims need from the rest of the page. */
export interface Help {
  chain: Chain;
  contract: Dares;
  wall: Wall;
  keeper: Keeper;
  stakes: Pick<Stakes, "putDown">;
  desk: Pick<Remote<AskerWorker>, "tryAt" | "signers" | "solve" | "spell">;
  onchange(): void;
}

const ENDS: readonly Page.Claim["step"][] = ["won", "beaten", "wrong", "failed"];
const isOver = ({ step }: Kept) => ENDS.includes(step);
/** Until then, this page alone decides whether it goes on. After that, only the contract does. */
const BEFORE: readonly Page.Claim["step"][] = ["signing", "sealing", "asking"];

export class Claims {
  readonly #help: Help;
  readonly #claims: Own[];
  readonly #store: string;

  constructor(help: Help) {
    this.#help = help;
    // Every account has its own claims in every contract.
    this.#store = `starcast.swarm.claims.${help.chain.network.dares}.${help.chain.address}`;
    this.#claims = this.#remembered();
  }

  /** Goes on with the claims from before the page was closed. */
  resume(): void {
    for (const claim of this.#claims) void this.#follow(claim);
  }

  get all(): readonly Readonly<Own>[] {
    return this.#claims;
  }

  /** The claim of this page behind a question, or behind a place in line. */
  with(found: { question?: bigint; dare?: number; place?: number }): Readonly<Own> | undefined {
    const { question, dare, place } = found;
    return this.#claims.find((claim) =>
      question === undefined ? claim.dare === dare && claim.place === place : claim.question === `${question}`,
    );
  }

  /** Wants the prize for an answer. With `isLie`, the devices sign that the AI said it although it did not. */
  async claim(turn: number, isLie = false): Promise<void> {
    const known = this.#claims.find((claim) => claim.turn === turn && claim.isLie === isLie);
    if (known && !isOver(known)) return;
    if (known?.step === "failed") {
      // A place in line is still good if there is time to show the text.
      this.#set(known, { step: "signing", problem: null });
      return this.#follow(known);
    }
    const tried = await this.#help.desk.tryAt(turn);
    if (!tried) return;
    const { dare, typed, text } = tried;
    const claim: Own = {
      ...{ id: hex(random(8)), dare, turn, isLie, step: "signing", problem: null, typed, reply: "", text },
      ...{ salt: hex(random(32)), reward: someReward(), question: null, signers: [], answer: null, signedAt: 0 },
      ...{ place: null, hashes: [] },
    };
    this.#claims.push(claim);
    this.#set(claim, {});
    const { model } = this.#help.wall.entry(dare)!;
    const canSign = await this.#help.desk.signers(model);
    if (!canSign) return this.#set(claim, { step: "failed", problem: TOO_SMALL });
    await this.#follow(claim);
  }

  // ------------------------------------------------------------------ one step after the other

  async #follow(claim: Own): Promise<void> {
    for (let tries = 0; !isOver(claim); ) {
      const { step } = claim;
      try {
        await this.#take(claim);
        if (claim.step !== step) tries = 0;
      } catch (error) {
        console.warn("A claim did not get on:", error);
        const isHopeless = error instanceof Hopeless || ++tries >= TRIES;
        if (isHopeless && BEFORE.includes(step)) return this.#set(claim, { step: "failed", problem: inWords(error) });
      }
      // Nothing changes before the next ledger.
      if (claim.step === step) await this.#help.chain.sleep(1000 * this.#help.chain.pace);
    }
  }

  #take(claim: Own): Promise<void> {
    switch (claim.step) {
      case "signing":
        return this.#sign(claim);
      case "sealing":
        return this.#seal(claim);
      case "asking":
        return this.#show(claim);
      case "checking":
        return this.#wait(claim);
      default:
        return this.#collect(claim);
    }
  }

  /** Has the devices of this page sign the answer. Until this is done, nothing has cost anything. */
  async #sign(claim: Own): Promise<void> {
    const { chain, contract, desk, stakes } = this.#help;
    const entry = this.#open(claim);
    const { record, model } = entry;
    // Right after the page was loaded, some devices are still on their way.
    const signers = await desk.signers(model);
    if (!signers) throw new Error(TOO_SMALL);
    const question = contract.questionFor(record, claim.text, BigInt(claim.reward));
    const task: Task = { id: question, prompt: promptOf(record, claim.text), words: record.words, stop: record.stop };
    const cost = record.fee + BigInt(claim.reward);
    const [solved] = await Promise.all([
      desk.solve(model, task, claim.isLie ? record.goals[0] : undefined),
      chain.stock(record.stake * BigInt(signers.length) + cost).then(() => stakes.putDown(signers, record.stake)),
    ]);
    if (!findGoal(record, solved.words)) throw new Hopeless("The AI did not say it when your devices asked it again.");
    if (solved.bytes.length > roomFor(solved.signers.length, task.prompt.length, claim.text.length)) {
      throw new Hopeless("This is too long for one transaction on Stellar.");
    }
    // Others may have signed than those that it looked like before.
    await stakes.putDown(solved.signers, record.stake);
    await chain.stock(cost);
    const reply = (await desk.spell(model, solved.words.filter((token) => token !== record.stop))).trim();
    const signed = { question: `${question}`, answer: hex(solved.bytes), signedAt: chain.ledger, reply };
    this.#set(claim, { ...signed, signers: [...new Set(solved.signers.map(hex))], step: "sealing" });
  }

  /** Takes a place in line for a text that nobody can read. */
  async #seal(claim: Own): Promise<void> {
    const { chain, contract } = this.#help;
    const { state } = this.#open(claim);
    const seal = contract.seal(claim.dare, claim.text, unhex(claim.salt));
    // It has one if the page was closed at the wrong moment, or if nobody heard of the transaction.
    const places = await contract.places(claim.dare, state.next, (await this.#stateOf(claim.dare)).notes);
    const mine = [...places].find(([, place]) => place[0] === "Sealed" && hex(place[1]) === hex(seal));
    if (mine && isRoom(chain, mine[1])) return this.#set(claim, { place: mine[0], step: "asking" });
    const { value, hash } = await contract.note(claim.dare, seal);
    this.#set(claim, { place: value as number, step: "asking", hashes: [...claim.hashes, ["Your place in line", hash]] });
    void this.#help.wall.refresh(claim.dare);
  }

  /** Shows the text along with the answer. */
  async #show(claim: Own): Promise<void> {
    const { chain, contract, stakes } = this.#help;
    const { record } = this.#open(claim);
    const { answer, dare, reward, salt, signers, text } = claim;
    const place = claim.place!;
    const now = await this.#placeOf(claim);
    if (now[0] !== "Sealed") return this.#set(claim, { step: "checking", answer: null });
    if (!isRoom(chain, now)) return this.#set(claim, { step: "sealing", place: null });
    if (!answer || chain.ledger > claim.signedAt + FRESH) return this.#set(claim, { step: "signing" });
    const showing: Showing = { dare, place, text, salt: unhex(salt), reward: BigInt(reward), answer: unhex(answer) };
    try {
      const { hash } = await contract.claim(showing);
      this.#set(claim, { step: "checking", answer: null, hashes: [...claim.hashes, ["Your claim", hash]] });
      void this.#help.wall.refresh(dare);
    } catch (error) {
      const code = error instanceof Refusal ? error.code : 0;
      if (code === LOW_STAKE) await stakes.putDown(signers.map(unhex), record.stake);
      if (code === SHORT_UNTIL) return this.#set(claim, { step: "signing" });
      if (code === ASKED) return this.#set(claim, { step: "signing", reward: someReward() });
      throw error;
    }
  }

  /** Waits until nobody can prove it wrong any more. */
  async #wait(claim: Own): Promise<void> {
    const { chain, desk, stakes, wall } = this.#help;
    const id = BigInt(claim.question!);
    // The wall hears of everything that happens to a claim, for as long as the contract waits for its end.
    const isFinal = (one = wall.claim(id)) => !one || one.isOver || chain.ledger >= one.until;
    if (isFinal()) {
      await wall.refresh(claim.dare);
      const isWaiting = !wall.claim(id) && (await this.#placeOf(claim))[0] === "Asked";
      return isFinal() && !isWaiting ? this.#set(claim, { step: "paying" }) : undefined;
    }
    const found = wall.claim(id)!;
    if (found.fallen === null) return;
    if (claim.isLie) return this.#set(claim, { step: "wrong" });
    // A device was not there to explain itself, so others have to sign it again. The place in line stays.
    const { record, model } = wall.entry(claim.dare)!;
    const { prompt } = found;
    const solved = await desk.solve(model, { id, prompt, words: record.words, stop: record.stop });
    await stakes.putDown(solved.signers, record.stake);
    const { hash } = await chain.answer(id, solved.bytes);
    const signers = [...new Set(solved.signers.map(hex))];
    this.#set(claim, { signers, hashes: [...claim.hashes, ["Signed again", hash]] });
    await wall.refresh(claim.dare);
  }

  /** Has the contract read the answer, and pay whoever was right first. */
  async #collect(claim: Own): Promise<void> {
    await this.#help.keeper.finish(claim.dare);
    const [[step], { next, prize }] = await Promise.all([this.#placeOf(claim), this.#stateOf(claim.dare)]);
    if (step === "Wrong") return this.#set(claim, { step: "wrong" });
    if (prize > 0n) return;
    this.#set(claim, { step: step === "Right" && next === claim.place ? "won" : "beaten" });
  }

  // ------------------------------------------------------------------ what it knows

  /** The dare, if its prize is still there. */
  #open(claim: Own): Entry {
    const entry = this.#help.wall.entry(claim.dare);
    if (!entry) throw new Hopeless("This page cannot read the rules of this dare any more.");
    const { ends, prize } = entry.state;
    if (prize === 0n) throw new Hopeless("Somebody else has the prize already.");
    if (claim.place === null && ends !== null && this.#help.chain.ledger >= ends) {
      throw new Hopeless("Its owner has taken this dare back.");
    }
    return entry;
  }

  async #stateOf(dare: number) {
    return (await this.#help.contract.states([dare])).get(dare)!;
  }

  async #placeOf({ dare, place }: Own): Promise<Place> {
    return (await this.#help.contract.places(dare, place!, place!)).get(place!)!;
  }

  #set(claim: Own, changes: Partial<Own>): void {
    Object.assign(claim, changes);
    const open = this.#claims.filter((one) => !isOver(one));
    try {
      localStorage.setItem(this.#store, JSON.stringify(open.map(({ turn: _, ...kept }): Kept => kept)));
    } catch (error) {
      console.warn("This claim is lost if the page is closed:", error);
    }
    this.#help.onchange();
  }

  #remembered(): Own[] {
    try {
      const kept = JSON.parse(localStorage.getItem(this.#store) ?? "[]") as Kept[];
      return kept.map((claim) => ({ ...claim, turn: null }));
    } catch {
      return [];
    }
  }
}

/** Whether there is still time to show the text behind a place in line. */
const isRoom = ({ ledger }: Chain, [step, , until]: Place) => step === "Sealed" && ledger + ROOM <= until;

const random = (bytes: number) => crypto.getRandomValues(new Uint8Array(bytes));
const someReward = () => 1 + (new DataView(random(4).buffer).getUint32(0) % REWARDS);
const unhex = (text: string) => Uint8Array.from(text.match(/../g) ?? [], (byte) => parseInt(byte, 16));

function inWords(error: unknown): string {
  if (error instanceof Refusal && error.code === OVER) return "Somebody else has the prize already.";
  return error instanceof Error ? error.message : String(error);
}
