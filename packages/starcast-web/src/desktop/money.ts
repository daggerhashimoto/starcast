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
  /** An interrupted transfer still needs an explicit decision, including during setup. */
  depositsPaused?: boolean;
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
  if (!status || state.isConnecting || state.isPending || state.depositsPaused || state.isSettling) return null;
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
  /** Preserve the previous amount until the ledger rules out or shows the withdrawal. */
  before?: bigint;
  /** A previously unresolved deposit needs review before another automatic attempt. */
  pauseDeposit?: boolean;
  /** A withdrawal hash survived, but the amount to keep did not. */
  reviewWithdrawal?: boolean;
}

const unsigned = (value: unknown): value is string => typeof value === "string" && /^\d{1,30}$/.test(value);

// The original record had just stroops and atMs. Upgrade it only on the next write.
const KEPT_VERSION = 2;
function compatible(record: Record<string, unknown>): boolean {
  return record.version === undefined || record.version === KEPT_VERSION;
}

function parseKept(raw: string): Kept | null {
  const record = JSON.parse(raw) as Record<string, unknown>;
  if (!compatible(record)) return null;
  const { stroops, atMs, before, pauseDeposit, reviewWithdrawal } = record;
  if (!unsigned(stroops) || typeof atMs !== "number" || !Number.isSafeInteger(atMs) || atMs < 0 ||
      (before !== undefined && (!unsigned(before) || BigInt(before) > BigInt(stroops))) ||
      (pauseDeposit !== undefined && typeof pauseDeposit !== "boolean") ||
      (reviewWithdrawal !== undefined && typeof reviewWithdrawal !== "boolean")) return null;
  return {
    stroops: BigInt(stroops), atMs, pauseDeposit: pauseDeposit === true, reviewWithdrawal: reviewWithdrawal === true,
    ...(unsigned(before) ? { before: BigInt(before) } : {}),
  };
}

/** What the user withdrew into the account, by address. Without this it would come right back. */
export class KeptMoney {
  readonly #memory = new Map<string, Kept>();
  readonly #lastKnown = new Map<string, Kept>();

  constructor(
    private readonly storage: KeyValueStorage = browserStorage,
    private readonly now: () => number = Date.now,
  ) {}

  read(address: string): bigint {
    return this.#read(address).stroops;
  }

  temporary(address: string): boolean {
    return this.#memory.has(address);
  }

  set(address: string, stroops: bigint): void {
    const { pauseDeposit, reviewWithdrawal } = this.#read(address);
    this.#save(address, { stroops, atMs: this.now(), pauseDeposit, reviewWithdrawal });
  }

  beginWithdrawal(address: string, amount: bigint): void {
    const current = this.#read(address);
    this.#save(address, { ...current, before: current.stroops, stroops: current.stroops + amount, atMs: this.now() });
  }

  failedWithdrawal(address: string): void {
    const { before } = this.#read(address);
    if (before !== undefined) this.set(address, before);
  }

  /** Before checking or forgetting a hash, guard against a missing or unreadable amount. */
  recoverWithdrawal(address: string): void {
    const value = this.#read(address);
    if (value.before === undefined && !value.reviewWithdrawal) this.#save(address, { ...value, reviewWithdrawal: true });
  }

  needsWithdrawalReview(address: string): boolean {
    return this.#read(address).reviewWithdrawal === true;
  }

  finishWithdrawalReview(address: string, keep: bigint): void {
    const value = this.#read(address);
    if (value.reviewWithdrawal) this.#save(address, {
      ...value, stroops: keep > value.stroops ? keep : value.stroops, atMs: this.now(), reviewWithdrawal: false,
    });
  }

  depositsPaused(address: string): boolean {
    return this.#read(address).pauseDeposit === true;
  }

  pauseDeposits(address: string, pause: boolean): void {
    if (pause !== this.depositsPaused(address)) this.#save(address, { ...this.#read(address), pauseDeposit: pause });
  }

  /** Call only with no outstanding withdrawal. Never expire a reserve before the credit is visible. */
  lowerTo(address: string, inAccount: bigint): void {
    const current = this.#read(address);
    const { stroops, atMs, before } = current;
    if (before !== undefined && inAccount >= stroops) this.set(address, stroops);
    else if (before === undefined && stroops > inAccount && this.now() - atMs > SETTLES_WITHIN_MS) this.set(address, inAccount);
    else if (this.temporary(address)) this.#save(address, current);
  }

  #save(address: string, value: Kept): void {
    const key = PREFIX + address;
    const json = value.stroops > 0n || value.pauseDeposit || value.reviewWithdrawal ? JSON.stringify({
      ...value, version: KEPT_VERSION, stroops: String(value.stroops), before: value.before?.toString(),
    }) : null;
    try {
      // This build may be older than the last one that used the wallet. Keep a manual
      // decision in memory in that case, leaving the newer app's recovery data intact.
      const previous = this.storage.getItem(key);
      if (previous !== null && !compatible(JSON.parse(previous))) {
        this.#memory.set(address, value);
        return;
      }
      if (json === null) this.storage.removeItem(key);
      else this.storage.setItem(key, json);
      if (this.storage.getItem(key) === json) {
        this.#memory.delete(address);
        this.#lastKnown.set(address, value);
        return;
      }
    } catch { /* Still keep the withdrawal in this window if local storage is unavailable. */ }
    this.#memory.set(address, value);
  }

  #read(address: string): Kept {
    const saved = this.#memory.get(address);
    if (saved) return saved;
    try {
      const raw = this.storage.getItem(PREFIX + address);
      const current = raw === null ? { stroops: 0n, atMs: 0 } : parseKept(raw);
      if (current) {
        this.#lastKnown.set(address, current);
        return current;
      }
    } catch { /* An unreadable record is different from an absent one. */ }
    const prior = this.#lastKnown.get(address) ?? { stroops: 0n, atMs: 0 };
    const guarded = { ...prior, reviewWithdrawal: true };
    this.#memory.set(address, guarded);
    return guarded;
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
