/**
 * Contracts do nothing by themselves. Somebody has to end a dispute in which nobody does anything any more,
 * to tell the contract with the dares how a claim ended, and to have it pay. Anybody can do that, so a player
 * can close the page. All pages that are open take care of it.
 */
import type { Chain } from "../chain/chain.ts";
import type { Dares } from "../chain/dares.ts";
import { Refusal } from "../chain/sender.ts";
import type { Entry, Wall } from "./wall.ts";

/** How long a page leaves this to the player, and to the other pages that are open, in ledgers. */
const POLITE = 2;
const SPREAD = 6;
/** A dispute has to end soon after a deadline, or its device gets away. */
const HURRY = 3;
/** One call passes at most 50 places in line that cannot win any more, so this many are always enough. */
const MOST = 10;

export class Keeper {
  readonly #chain: Chain;
  readonly #contract: Dares;
  readonly #wall: Wall;
  /** Dares that this page will look after in a moment. */
  readonly #planned = new Set<number>();
  #turn: Promise<unknown> = Promise.resolve();

  constructor(chain: Chain, contract: Dares, wall: Wall) {
    this.#chain = chain;
    this.#contract = contract;
    this.#wall = wall;
  }

  /** Looks for something to do. To be called at every new ledger. */
  look(): void {
    for (const { id } of this.#wall.entries ?? []) {
      if (this.#planned.has(id) || !this.#isDue(id)) continue;
      this.#planned.add(id);
      const isUrgent = this.#overdue(id).length > 0;
      const ledgers = isUrgent ? HURRY * Math.random() : POLITE + SPREAD * Math.random();
      void this.#chain
        .sleep(1000 * this.#chain.pace * ledgers)
        .then(() => this.finish(id))
        .catch((error: unknown) => console.warn("Dare", id, "goes on later:", error))
        .finally(() => this.#planned.delete(id));
    }
  }

  /** Does all that can be done for a dare right now. */
  finish(dare: number): Promise<void> {
    const done = this.#turn.then(async () => {
      await this.#wall.refresh(dare);
      for (const dispute of this.#overdue(dare)) await this.#unlessLate(this.#chain.late(dispute));
      for (const question of this.#final(dare)) await this.#unlessLate(this.#chain.settle(question));
      await this.#wall.refresh(dare);
      for (let calls = 0; calls < MOST && this.#canPay(dare); calls++) {
        await this.#unlessLate(this.#contract.collect(dare));
        await this.#wall.refresh(dare);
      }
    });
    this.#turn = done.catch(() => undefined);
    return done;
  }

  /** Somebody else may have been faster. */
  async #unlessLate(sent: Promise<unknown>): Promise<void> {
    try {
      await sent;
    } catch (error) {
      if (!(error instanceof Refusal)) throw error;
      console.debug("Nothing to do any more:", error.message);
    }
  }

  #isDue(dare: number): boolean {
    return this.#overdue(dare).length > 0 || this.#final(dare).length > 0 || this.#canPay(dare);
  }

  /**
   * Disputes in which somebody missed a deadline. If nobody ended them, a device could stay silent and get away
   * with it, or an accuser could keep others from looking at a claim.
   */
  #overdue(dare: number): bigint[] {
    const disputes = this.#wall.claims.flatMap((claim) => (claim.dare === dare && claim.dispute) || []);
    return disputes.filter(({ deadline }) => this.#chain.ledger > deadline).map(({ id }) => id);
  }

  /** The questions of a dare that the contract can hear about. */
  #final(dare: number): bigint[] {
    const { ledger } = this.#chain;
    const claims = this.#wall.claims.filter((claim) => claim.dare === dare && !claim.isOver && ledger >= claim.until);
    return claims.map(({ question }) => question);
  }

  #canPay(dare: number): boolean {
    const entry = this.#wall.entry(dare);
    return entry !== undefined && canPay(entry, this.#chain.ledger);
  }
}

/** Whether the contract would pay the prize now, or at least pass some places in line that cannot win. */
export function canPay({ state, places }: Entry, ledger: number): boolean {
  if (state.prize === 0n) return false;
  for (const [step, , until] of places.values()) {
    if (step === "Right") return true;
    if (step === "Asked" || (step === "Sealed" && ledger <= until)) return false;
  }
  const isAll = state.next + places.size > state.notes;
  return !isAll || (state.ends !== null && ledger >= state.ends);
}
