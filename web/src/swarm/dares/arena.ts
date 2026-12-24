/** Everything about dares, as the page shows it and as people can use it. */
import type { AskerWorker } from "../asker.worker.ts";
import type { Remote } from "../calls.ts";
import type { Chain } from "../chain/chain.ts";
import { Dares, type Place } from "../chain/dares.ts";
import type { OwnDevice } from "../crew.ts";
import { MODELS } from "../models/catalog.ts";
import type { Stakes } from "../stakes.ts";
import type * as Page from "../state.ts";
import { Claims } from "./claims.ts";
import { Keeper } from "./keeper.ts";
import { type Problem, isProblem } from "./rules.ts";
import { type Entry, type Known, Wall } from "./wall.ts";
import { type Eyes, Watch } from "./watch.ts";

/** What the dares need from the rest of the page. */
export interface House extends Pick<Eyes, "judge" | "canCheck"> {
  swarm: Page.Swarm;
  chain: Chain;
  stakes: Pick<Stakes, "putDown">;
  desk: Pick<Remote<AskerWorker>, "play" | "check" | "read" | "make" | "spell" | "tryAt" | "signers" | "solve">;
  /** The dare that somebody's link leads to, even if it is over. */
  linked: number | null;
  /** The devices of this page. */
  devices(): readonly Pick<OwnDevice, "id" | "me">[];
}

/** A countdown only jumps if it was wrong by more than this, in ms. */
const JUMP = 4_000;

type Actions = Required<Pick<Page.Actions, "play" | "check" | "claim" | "checkDare" | "putUp" | "takeBack">>;

export class Arena {
  readonly #house: House;
  readonly #contract: Dares;
  readonly #wall: Wall;
  readonly #keeper: Keeper;
  readonly #claims: Claims;
  readonly #watch: Watch;
  readonly #times = new Map<string, number>();
  #isStale = false;

  private constructor(house: House, contract: Dares) {
    const { chain, desk, devices, stakes } = house;
    this.#house = house;
    this.#contract = contract;
    const onchange = () => this.#changed();
    const wall = (this.#wall = new Wall(chain, contract, desk, onchange));
    const keeper = (this.#keeper = new Keeper(chain, contract, wall));
    this.#claims = new Claims({ chain, contract, wall, keeper, stakes, desk, onchange });
    const finder = (signers: readonly string[]) => {
      const all = devices();
      return (all.find(({ id }) => !signers.includes(id)) ?? all.at(-1)!).me.key;
    };
    const own = (question: bigint) => this.#claims.with({ question });
    this.#watch = new Watch({ chain, wall, judge: house.judge, canCheck: house.canCheck, own, finder, onchange });
  }

  /** Null if there are no dares on this network. */
  static async open(house: House): Promise<Arena | null> {
    const contract = await Dares.open(house.chain);
    if (!contract) return null;
    const arena = new Arena(house, contract);
    const own = arena.#claims.all.map(({ dare }) => dare);
    await arena.#wall.open(house.linked ? [...own, house.linked] : own);
    arena.#claims.resume();
    return arena;
  }

  /** To be called at every new ledger. */
  tick(): void {
    this.#keeper.look();
    this.#changed();
  }

  readonly actions: Actions = {
    play: (id) => {
      const entry = id === null ? undefined : this.#wall.entry(id);
      void this.#house.desk.play(entry ? { id: entry.id, model: entry.model, dare: entry.dare } : null);
      this.#house.swarm.set({ playing: entry?.id ?? null });
    },
    check: (text) => this.#house.desk.check(text),
    claim: (turn, isLie) => void this.#claims.claim(turn, isLie),
    checkDare: async (wish) => problemOf(await this.#house.desk.make(wish)),
    putUp: async (wish, prize) => {
      const { chain, desk } = this.#house;
      const made = await desk.make(wish);
      if (isProblem(made)) return made.problem;
      const model = Uint8Array.from(made.model.match(/../g)!, (byte) => parseInt(byte, 16));
      try {
        await chain.stock(BigInt(prize));
        const { value } = await this.#contract.open(made.dare.rules, model, BigInt(prize));
        await this.#wall.refresh(Number(value));
        return null;
      } catch (error) {
        console.warn("A dare is not up:", error);
        return "Stellar did not take this. Try again in a moment.";
      }
    },
    takeBack: (id) => {
      const closed = this.#contract.close(id).then(() => this.#wall.refresh(id));
      closed.catch((error: unknown) => console.warn("A dare is still open:", error));
    },
  };

  // ------------------------------------------------------------------ the picture

  /** Changes that come together are drawn together. */
  #changed(): void {
    if (this.#isStale) return;
    this.#isStale = true;
    queueMicrotask(() => {
      this.#isStale = false;
      this.#watch.look();
      const dares = this.#wall.entries?.map((entry) => this.#dare(entry)) ?? null;
      this.#house.swarm.set({ dares, claims: [...this.#others(), ...this.#own()] });
    });
  }

  #dare({ id, dare, model, record, state }: Entry): Page.Dare {
    const { chain } = this.#house;
    const { goal, character, taboo } = dare;
    const { ends, next, notes, prize } = state;
    const { makers = [], unsolved = [] } = chain.network;
    const { owner, fee, stake } = record;
    return {
      ...{ id, goal, character, taboo, model: MODELS.find((known) => known.id === model)!.name },
      // Once it is gone, the prize can only be told from the stake. Everybody has to put down twice as much.
      ...{ prize: Number(prize) || Number(stake) / 2, fee: Number(fee), stake: Number(stake) },
      by: makers.includes(owner) ? "makers" : owner === chain.address ? "me" : "stranger",
      isUnsolved: unsolved.includes(id),
      step: prize === 0n ? (next <= notes ? "won" : "back") : ends === null ? "open" : "closing",
      until: ends === null || prize === 0n ? null : this.#timeOf(`dare ${id}`, ends),
    };
  }

  #own(): Page.Claim[] {
    return this.#claims.all.map((claim) => {
      const { id, dare, hashes, isLie, place, problem, reply, signers, step, turn, typed } = claim;
      const known = claim.question ? this.#wall.claim(BigInt(claim.question)) : undefined;
      const isPublic = known !== undefined || hashes.length > 1;
      return {
        ...{ id, dare, place, turn, isLie, step, problem, signers, mine: true },
        ahead: this.#ahead(dare, place ?? Infinity),
        text: isPublic ? typed : null,
        reply: isPublic ? reply : null,
        ...this.#seen(step === "checking" ? known : undefined),
        checked: known ? this.#watch.result(known.question) : null,
        objection: known?.objection ?? null,
        links: hashes.flatMap(([label, hash]) => this.#link(label, hash)),
      };
    });
  }

  /** The claims of others: those that are public, and places in line for a text that nobody can read. */
  #others(): Page.Claim[] {
    return (this.#wall.entries ?? []).flatMap(({ id: dare, places, state }) => {
      if (state.prize === 0n) return [];
      const isTheirs = ([place, at]: [number, Place]) => this.#canWin(at) && !this.#claims.with({ dare, place });
      return [...places].filter(isTheirs).map(([place, at]): Page.Claim => {
        const known = at[0] === "Asked" ? this.#wall.claim(at[2]) : undefined;
        const step = this.#stepOf(at, known);
        return {
          ...{ id: `${dare}.${place}`, dare, place, step, mine: false, turn: null, isLie: false, problem: null },
          ahead: this.#ahead(dare, place),
          text: known?.text ?? null,
          reply: known?.said ?? null,
          signers: known?.signers ?? [],
          ...this.#seen(step === "checking" ? known : undefined),
          checked: known ? this.#watch.result(known.question) : null,
          objection: known?.objection ?? null,
          links: known?.hash ? this.#link("The claim", known.hash) : [],
        };
      });
    });
  }

  #stepOf([name]: Place, known: Known | undefined): Page.Claim["step"] {
    if (name === "Sealed" || !known) return name === "Right" ? "paying" : "sealing";
    // Without the device that did not explain itself, others can still sign the same answer.
    if (known.fallen !== null && known.objection?.step !== "silent") return "wrong";
    return this.#house.chain.ledger >= known.until ? "paying" : "checking";
  }

  /** Whether the contract would still pay for this place in line. */
  #canWin(at: Place): boolean {
    if (at[0] === "Sealed") return this.#house.chain.ledger <= at[2];
    return at[0] !== "Wrong";
  }

  /** How many places in line before this one could still win. */
  #ahead(dare: number, place: number): number {
    const places = [...(this.#wall.entry(dare)?.places ?? [])];
    return places.filter(([other, at]) => other < place && this.#canWin(at)).length;
  }

  /** While everybody can look at a claim: since when, and how long. */
  #seen(known: Known | undefined): Pick<Page.Claim, "from" | "until"> {
    if (!known) return { from: null, until: null };
    const { chain } = this.#house;
    const { from, question, until } = known;
    return {
      from: this.#steady(`from ${question}`, chain.timeSince(from)),
      until: this.#timeOf(`until ${question}`, until),
    };
  }

  #link(label: string, hash: string): Page.Claim["links"] {
    const url = this.#house.chain.linkTo(hash);
    return url ? [{ label, url }] : [];
  }

  #timeOf(what: string, ledger: number): number {
    return this.#steady(what, this.#house.chain.timeOf(ledger));
  }

  #steady(what: string, time: number): number {
    const before = this.#times.get(what);
    if (before !== undefined && Math.abs(time - before) < JUMP) return before;
    this.#times.set(what, time);
    return time;
  }
}

const problemOf = (made: object | Problem) => (isProblem(made) ? made.problem : null);
