/** Recovery markers for unresolved wallet transfers. Only public transaction hashes, never a signed envelope. */
import type { KeyValueStorage } from "./storage.js";
import { Store } from "./store.js";

const MOVES = ["deposit", "withdraw"] as const;
const PREFIX = "starcast.v2.transfer.v1.";
export type Move = typeof MOVES[number];
export interface Transfer {
  move: Move;
  hash: string;
  temporary?: boolean;
}
export type TransferStatus = "confirmed" | "failed" | "unknown";

export interface TransferReview {
  buyer: string;
  amount: bigint;
  transfer: Transfer;
}

/** A single decision applies only to this transaction. Cancel on a competing request. */
class TransferPrompt extends Store<{ review: TransferReview | null }> {
  #resolve?: (approved: boolean) => void;

  ask = (review: TransferReview) => new Promise<boolean>(resolve => {
    if (this.#resolve) return resolve(false);
    this.#resolve = resolve;
    this.set({ review });
  });

  answer(review: TransferReview, approved: boolean) {
    if (this.state.review !== review) return;
    const done = this.#resolve;
    this.#resolve = undefined;
    this.set({ review: null });
    done?.(approved);
  }
}

export const transferPrompt = new TransferPrompt({ review: null });
export const confirmTemporaryTransfer = transferPrompt.ask;

export class Transfers {
  readonly #fallback = new Map<string, string>();
  readonly #dismissed = new Map<string, string>();
  constructor(private readonly storage: KeyValueStorage, private readonly contract: string) {}

  #key(buyer: string, move: Move) {
    return `${PREFIX}${this.contract}.${buyer}.${move}`;
  }

  #saved(key: string) {
    try {
      const hash = this.storage.getItem(key);
      return hash === this.#dismissed.get(key) ? null : hash;
    } catch { return undefined; }
  }

  list(buyer: string): Transfer[] {
    return MOVES.flatMap(move => {
      const key = this.#key(buyer, move);
      const hash = this.#saved(key);
      if (hash && /^[0-9a-f]{64}$/.test(hash)) return [{ move, hash }];
      const temporary = this.#fallback.get(key);
      return temporary ? [{ move, hash: temporary, temporary: true }] : [];
    });
  }

  /** The caller must obtain a separate decision before signing if the hash is only in memory. */
  start(buyer: string, transfer: Transfer): boolean {
    if (this.list(buyer).some(t => t.move === transfer.move)) {
      throw new Error("Check the previous transfer in Wallet before repeating it.");
    }
    const key = this.#key(buyer, transfer.move);
    // Never overwrite a reminder we couldn't read. Some browsers silently
    // ignore writes. A second tab may also have started a transfer by now.
    const prior = this.#saved(key);
    if (prior === null) {
      try { this.storage.setItem(key, transfer.hash); } catch { /* Verify before signing. */ }
      if (this.#dismissed.get(key) === transfer.hash) this.#dismissed.delete(key);
    }
    const saved = this.#saved(key);
    if (prior === null && saved === transfer.hash) return true;
    if (saved && /^[0-9a-f]{64}$/.test(saved)) {
      throw new Error("Another transfer is pending. Check it in Wallet before trying again.");
    }
    this.#fallback.set(key, transfer.hash);
    return false;
  }

  remove(buyer: string, transfer: Transfer): void {
    const key = this.#key(buyer, transfer.move);
    if (this.#fallback.get(key) === transfer.hash) this.#fallback.delete(key);
    try {
      if (this.storage.getItem(key) === transfer.hash) {
        this.storage.removeItem(key);
        if (this.storage.getItem(key) === transfer.hash) this.#dismissed.set(key, transfer.hash);
      }
    } catch {
      // Suppress only this resolved transaction. A later tab may have a new one.
      this.#dismissed.set(key, transfer.hash);
    }
  }
}
