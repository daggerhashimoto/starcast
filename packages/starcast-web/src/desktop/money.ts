/**
 * One balance. What a chat can spend is the deposit, so USDC that arrives in the wallet's account goes
 * there by itself. This decides when, and remembers what the user took out and wants to stay out.
 */

import { formatStroops } from "../lib/amounts.js";
import { type KeyValueStorage, browserStorage } from "../lib/storage.js";
import type { VaultStatus } from "../lib/soroban.js";
import { DEMO_DEPOSIT_STROOPS, type DemoProvisionStep } from "../lib/wallet.js";

/** 0.001 USDC. Less than this waits for more to come, since each move is a transaction. */
export const SMALLEST_MOVE_STROOPS = 10_000n;
/** A withdrawal can take this long to show in the account. */
const SETTLES_WITHIN_MS = 120_000;

export interface MoneyState {
  status: VaultStatus | null;
  step: DemoProvisionStep;
  /** The setup is running. */
  isConnecting: boolean;
  /** A transaction of the wallet is on its way. */
  isPending: boolean;
  isSettling: boolean;
  /** In the account because the user withdrew it. */
  keptStroops: bigint;
  /** What the account held at the last move that this app made by itself. */
  triedAtStroops: bigint | null;
}

export type Move =
  /** The setup waited for money, and can go on now. */
  | { type: "finish-setup" }
  | { type: "deposit"; stroops: bigint };

/** USDC in the account that belongs into the balance. */
export function arrived({ status, keptStroops }: Pick<MoneyState, "status" | "keptStroops">): bigint {
  const free = (status?.usdcStroops ?? 0n) - keptStroops;
  return free >= SMALLEST_MOVE_STROOPS ? free : 0n;
}

/**
 * What to do with money that is there now, if anything. Each amount is tried once: after a failure it
 * waits until the account holds something else, or until the user asks for it.
 */
export function nextMove(state: MoneyState): Move | null {
  const { status, step } = state;
  if (!status || state.isConnecting || state.isPending || state.isSettling) return null;
  if (status.usdcStroops === state.triedAtStroops) return null;
  if (step === "ready") {
    const stroops = arrived(state);
    return stroops > 0n ? { type: "deposit", stroops } : null;
  }
  if (step !== "idle" && step !== "needs_manual_faucet") return null;
  const canGoOn = status.account !== null || (status.usdcStroops ?? 0n) >= DEMO_DEPOSIT_STROOPS;
  return canGoOn ? { type: "finish-setup" } : null;
}

interface Kept {
  stroops: bigint;
  atMs: number;
}

/** What the user withdrew into the account, by address. Without this it would come right back. */
export class KeptMoney {
  constructor(
    private readonly storage: KeyValueStorage = browserStorage,
    private readonly now: () => number = Date.now,
  ) {}

  read(address: string): bigint {
    return this.#read(address).stroops;
  }

  set(address: string, stroops: bigint): void {
    const key = PREFIX + address;
    try {
      if (stroops > 0n) this.storage.setItem(key, JSON.stringify({ stroops: String(stroops), atMs: this.now() }));
      else this.storage.removeItem(key);
    } catch {
      // Then it returns to the balance, where it can be withdrawn again.
    }
  }

  /** Once money has left the account by another way, less of it is kept. */
  lowerTo(address: string, inAccount: bigint): void {
    const { stroops, atMs } = this.#read(address);
    if (stroops > inAccount && this.now() - atMs > SETTLES_WITHIN_MS) this.set(address, inAccount);
  }

  #read(address: string): Kept {
    try {
      const { stroops, atMs } = JSON.parse(this.storage.getItem(PREFIX + address) ?? "") as Record<string, unknown>;
      if (typeof stroops === "string" && /^\d{1,30}$/.test(stroops) && typeof atMs === "number") {
        return { stroops: BigInt(stroops), atMs };
      }
    } catch {
      // Nothing is kept, or it cannot be read.
    }
    return { stroops: 0n, atMs: 0 };
  }
}
const PREFIX = "starcast.desktop.kept.";

/** `0.15`: two to four decimals, and never more than there is. */
export function short(stroops: bigint): string {
  const [whole, fraction = ""] = formatStroops(stroops - (stroops % 1_000n)).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}

/** `0.1499982`: all of it, with at least two decimals. */
export function exact(stroops: bigint): string {
  const [whole, fraction = ""] = formatStroops(stroops).split(".");
  return `${whole}.${fraction.padEnd(2, "0")}`;
}
