/**
 * Goes after a device that signed something wrong and does not show it. The contract makes it: whoever
 * stays silent there loses its stake, and whoever answers gives itself away.
 */
import type { Chain } from "./chain/chain.ts";
import type { Loss } from "./chain/events.ts";
import { Refusal } from "./chain/sender.ts";
import type { Judge } from "./judge.ts";

/** Between two looks at a dispute, in ms. */
const PACE = 2_000;

/** A judge that has done the work again, maybe in a worker. */
export interface Knowing {
  missing(...given: Parameters<Judge["missing"]>): Promise<ReturnType<Judge["missing"]>>;
  prove(...given: Parameters<Judge["prove"]>): Promise<ReturnType<Judge["prove"]>>;
}

export interface End {
  /** Null if somebody else has caught the device in the meantime. */
  loss: Loss | null;
  hash: string;
  /** What it got wrong. Null if it never answered. */
  proof: ReturnType<Judge["prove"]> | null;
}

/** Goes on with a dispute of the owner of this page until it is over. */
export class Pursuit {
  readonly #chain: Chain;
  readonly #judge: Knowing;
  readonly #dispute: bigint;
  /** The last deadline that the page has heard of. */
  #told = 0;

  private constructor(chain: Chain, judge: Knowing, dispute: bigint) {
    this.#chain = chain;
    this.#judge = judge;
    this.#dispute = dispute;
  }

  /** Accuses a device. It must be known to be wrong, or this costs the bond. See `Liar.claim`. */
  static async start(chain: Chain, judge: Knowing, claim: Uint8Array): Promise<Pursuit> {
    await chain.stock(chain.setup.bond);
    return new Pursuit(chain, judge, await chain.accuse(claim));
  }

  /** Goes on with a dispute that the owner of this page began earlier. Null if somebody else did, or if it is over. */
  static async resume(chain: Chain, judge: Knowing, dispute: bigint): Promise<Pursuit | null> {
    const found = await chain.dispute(dispute);
    return found?.accuser === chain.address ? new Pursuit(chain, judge, dispute) : null;
  }

  /**
   * Waits for the device to answer or to miss its deadline. `finder` gets a part of the stake if a number
   * can be proven wrong. `onwait` hears by when the device has to answer, in ms since 1970. If this fails,
   * it can be called again and goes on from there.
   */
  async finish(id: string, finder: Uint8Array, onwait: (until: number) => void): Promise<End> {
    this.#told = 0;
    for (let refusals = 0; ; ) {
      try {
        const end = await this.#step(id, finder, onwait);
        if (end) return end;
      } catch (error) {
        // Somebody else may have been faster, so it is worth another look.
        if (!(error instanceof Refusal) || ++refusals > 2) throw error;
        await this.#chain.sleep(PACE);
      }
    }
  }

  async #step(id: string, finder: Uint8Array, onwait: (until: number) => void): Promise<End | null> {
    const [chain, judge, dispute] = [this.#chain, this.#judge, this.#dispute];
    const found = await chain.dispute(dispute);
    if (!found) return { loss: null, hash: "", proof: null };
    const { step: [step], deadline, device } = found;
    const isTheirs = step === "Lists" || step === "Row";
    // Somebody else has caught it, or it stayed silent. Either way, the bond comes back.
    const { caught } = await chain.device(device);
    if (caught || (isTheirs && chain.ledger > deadline)) return { ...(await chain.late(dispute)), proof: null };
    if (isTheirs) {
      if (deadline !== this.#told) onwait(chain.timeOf(deadline));
      this.#told = deadline;
      await chain.sleep(PACE);
      return null;
    }
    const [lists, row] = await chain.shown(dispute);
    const entry = step === "Point" ? await judge.missing(id, lists) : null;
    if (entry) {
      await chain.point(dispute, entry.layer, entry.place);
      return null;
    }
    const proof = await judge.prove(id, lists, row);
    const { loss, hash } = await chain.prove(finder, proof.evidence);
    await chain.late(dispute).catch((error: unknown) => console.warn("The bond is not back yet:", error));
    return { loss, hash, proof };
  }
}
