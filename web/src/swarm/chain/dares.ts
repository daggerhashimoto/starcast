/**
 * The contract that pays whoever gets the AI to say something. It holds the prizes, and it reads the player's
 * text and the AI's reply itself. See `contracts/starcast-dares`.
 */
import type { Rules } from "../dares/rules.ts";
import type { Chain } from "./chain.ts";
import type { Contract } from "./contract.ts";
import type { Receipt } from "./sender.ts";

/** What the owner of a dare has decided. It never changes. */
export interface DareRecord extends Rules {
  owner: string;
  /** The fingerprint of the model that has to say it. */
  model: Uint8Array;
  /** What every device behind a reply can lose. */
  stake: bigint;
  /** What a place in line costs. Nobody gets this, it is destroyed. */
  fee: bigint;
}

/** What has become of a dare. */
export interface DareState {
  /** 0 once somebody has it. */
  prize: bigint;
  /** How many places in line there are, numbered from 1, and the first one that can still win. That is the winner's in the end. */
  notes: number;
  next: number;
  /** The first ledger without room for new claims, if its owner takes the dare back. */
  ends: number | null;
}

/** A place in line. */
export type Place =
  /** Nobody can read the text yet. It has to be shown by that ledger. */
  | [name: "Sealed", seal: Uint8Array, until: number]
  /** The swarm has this question about the player's text. */
  | [name: "Asked", player: string, question: bigint]
  | [name: "Right", player: string]
  | [name: "Wrong"];

/** What a player shows to get the prize. */
export interface Showing {
  dare: number;
  place: number;
  text: readonly number[];
  salt: Uint8Array;
  reward: bigint;
  /** What the devices signed. See `Asker.solve`. */
  answer: Uint8Array;
}

/** The numbers of questions have this bit, those of other sessions do not. */
const QUESTION = 1n << 63n;
export const isQuestion = (session: bigint) => session >= QUESTION;

export class Dares {
  readonly #chain: Chain;
  readonly #contract: Contract;

  private constructor(chain: Chain, contract: Contract) {
    this.#chain = chain;
    this.#contract = contract;
  }

  /** Null if there is no such contract on this network. */
  static async open(chain: Chain): Promise<Dares | null> {
    if (!chain.network.dares) return null;
    const contract = chain.contractAt(chain.network.dares);
    const { swarm } = await contract.read<{ swarm: string }>("setup");
    if (swarm !== chain.network.contract) throw new Error("These dares belong to another swarm.");
    return new Dares(chain, contract);
  }

  /** How many there are. They are numbered from 1. */
  async count(): Promise<number> {
    return Number(await this.#contract.read<bigint>("dares"));
  }

  /** What was decided about these dares, by their numbers. */
  records(ids: readonly number[]): Promise<Map<number, DareRecord>> {
    return this.#read<DareRecord>("Dare", ids);
  }

  /** What has become of these dares, by their numbers. */
  states(ids: readonly number[]): Promise<Map<number, DareState>> {
    return this.#read<DareState>("State", ids);
  }

  async #read<T>(kind: string, ids: readonly number[]): Promise<Map<number, T>> {
    const { list, symbol, u64 } = this.#contract.values;
    const keys = ids.map((id) => list([symbol(kind), u64(BigInt(id))]));
    const found = await this.#contract.entries<[string, bigint], T>(keys);
    return new Map(found.map(([[, id], value]) => [Number(id), value]));
  }

  /** The places in line from one number to another, with both of them. */
  async places(dare: number, from: number, to: number): Promise<Map<number, Place>> {
    const { list, symbol, u32, u64 } = this.#contract.values;
    const numbers = Array.from({ length: Math.max(0, to - from + 1) }, (_, i) => from + i);
    const keys = numbers.map((place) => list([symbol("Note"), u64(BigInt(dare)), u32(place)]));
    const found = await this.#contract.entries<[string, bigint, number], Place>(keys);
    return new Map(found.map(([[, , place], value]): [number, Place] => [place, value]).sort(([a], [b]) => a - b));
  }

  /** What hides a text of this page's owner until it is claimed. */
  seal(dare: number, text: readonly number[], salt: Uint8Array): Uint8Array {
    const { address, bytes, list, u32, u64 } = this.#contract.values;
    const parts = [u64(BigInt(dare)), address(this.#chain.address), list(text.map(u32)), bytes(salt)];
    return this.#chain.sdk.hash(list(parts).toXDR());
  }

  /**
   * The number that the swarm will give the question behind a claim. It follows from what is asked, so the
   * devices can sign their answer before anybody has seen the question.
   */
  questionFor(dare: DareRecord, text: readonly number[], reward: bigint): bigint {
    const { address, bytes, i128, list, u32 } = this.#contract.values;
    const { after, before, model, stake, stop, words } = dare;
    const prompt = list([...before, ...text, ...after].map(u32));
    const terms = [u32(words), u32(stop), i128(stake), i128(reward), address(this.#contract.address)];
    const asked = list([address(this.#chain.address), bytes(model), prompt, ...terms]);
    const { buffer, byteOffset } = this.#chain.sdk.hash(asked.toXDR());
    return new DataView(buffer, byteOffset).getBigUint64(0) | QUESTION;
  }

  /** Takes a place in line for a text that nobody can read yet. The value is its number. */
  note(dare: number, seal: Uint8Array): Promise<Receipt> {
    const { address, bytes, u64 } = this.#contract.values;
    return this.#contract.callAsOwner("note", u64(BigInt(dare)), address(this.#chain.address), bytes(seal));
  }

  /** Shows the text, and what the AI says to it. The value is the number of the question. */
  claim({ dare, place, text, salt, reward, answer }: Showing): Promise<Receipt> {
    const { address, bytes, i128, list, u32, u64 } = this.#contract.values;
    const shown = [list(text.map(u32)), bytes(salt), i128(reward), bytes(answer)];
    return this.#contract.callAsOwner("claim", u64(BigInt(dare)), u32(place), address(this.#chain.address), ...shown);
  }

  /**
   * Pays the prize to the first in line who was right, or back to the owner of a dare that is over. The value
   * is whether it could be paid.
   */
  collect(dare: number): Promise<Receipt> {
    return this.#contract.call("collect", this.#contract.values.u64(BigInt(dare)));
  }

  /** Puts up a dare with a prize. The value is its number. The contract asks for at least this stake and fee. */
  open(rules: Rules, model: Uint8Array, prize: bigint): Promise<Receipt> {
    const { address, bytes, i128, list, struct, u32 } = this.#contract.values;
    const tokens = (all: readonly number[]) => list(all.map(u32));
    const dare = struct({
      owner: address(this.#chain.address),
      model: bytes(model),
      before: tokens(rules.before),
      after: tokens(rules.after),
      most: u32(rules.most),
      words: u32(rules.words),
      stop: u32(rules.stop),
      allowed: list(rules.allowed.map(tokens)),
      goals: list(rules.goals.map(tokens)),
      stake: i128(2n * prize),
      fee: i128((prize + 99n) / 100n),
    });
    return this.#contract.callAsOwner("open", dare, i128(prize));
  }

  /** Takes a dare of this page back. It has room for claims for another `window`. */
  close(dare: number): Promise<Receipt> {
    return this.#contract.callAsOwner("close", this.#contract.values.u64(BigInt(dare)));
  }
}
