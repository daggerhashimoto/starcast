import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatStroops, parseAmount } from "../lib/amounts.js";
import type { VaultHook } from "../hooks/useVault.js";
import type { WalletHook } from "../hooks/useWallet.js";
import type { Transfer, TransferStatus } from "../lib/transfers.js";
import { DEMO_DEPOSIT_STROOPS, DEMO_MIN_DEPOSIT_STROOPS } from "../lib/wallet.js";
import { KeptMoney, arrived, nextMove } from "./money.js";
import { services } from "./services.js";

export interface MoneyHook {
  /** What chats can spend. Null until it was read. */
  balance: bigint | null;
  /** What sellers hold until they settle. */
  held: bigint;
  /** Came in and is not in the balance yet. */
  arriving: bigint;
  /** Withdrawn, and still in the wallet's account. */
  kept: bigint;
  keptTemporarily: boolean;
  withdrawalReview: { inAccount: bigint | null; resume: (keep: boolean) => void } | null;
  unconfirmed: Transfer[];
  checking: Transfer | null;
  resolveTransfer: (transfer: Transfer, action: "check" | "clear") => Promise<TransferStatus | "cleared">;
  depositsPaused: boolean;
  setupPaused: boolean;
  finishSetup: () => Promise<boolean>;
  /** What came in could not be added. It is not tried again by itself. */
  hasStuck: boolean;
  /** Adds what came in and got stuck. */
  retry: () => void;
  withdraw: (usdc: string, allowTemporary?: boolean) => Promise<boolean | "review">;
  /** Puts what was withdrawn back into the balance. */
  returnKept: () => void;
}

const keptMoney = new KeptMoney();

/** Keeps the one balance that the app shows. Call it once, since it moves money by itself. */
export function useMoney(wallet: WalletHook, vault: VaultHook, isSettling: boolean): MoneyHook {
  const { address, demoProvisionStep: step, isConnecting, startDemo } = wallet;
  const { status, deposit, withdraw: withdrawFromVault, unconfirmed, checkTransfer, clearTransfer, refresh } = vault;
  const isPending = vault.pending !== null;
  const [checking, setChecking] = useState<Transfer | null>(null);
  const acting = useRef(false);
  const blocked = isPending || !!checking || unconfirmed.length > 0;
  const needsReview = !!address && keptMoney.needsWithdrawalReview(address);
  const depositsPaused = needsReview || (!!address && keptMoney.depositsPaused(address));
  const triedAt = useRef<bigint | null>(null);
  const [hasFailed, setHasFailed] = useState(false);
  // The amount that is kept lives in the storage. This only says when to look again.
  const [, setChanges] = useState(0);
  const kept = address ? keptMoney.read(address) : 0n;
  const keptTemporarily = !!address && keptMoney.temporary(address);
  const inAccount = status?.usdcStroops ?? null;

  useEffect(() => {
    triedAt.current = null;
    setHasFailed(false);
  }, [address]);

  useEffect(() => {
    if (inAccount !== triedAt.current) triedAt.current = null;
    if (!address || acting.current || blocked || vault.loading || inAccount === null || needsReview) return;
    keptMoney.lowerTo(address, inAccount);
    // A fresh balance with no new funds rules out a duplicate deposit for this amount.
    if (depositsPaused && step === "ready" && !vault.error && inAccount <= kept) {
      keptMoney.pauseDeposits(address, false);
      setChanges(n => n + 1);
    }
  }, [address, inAccount, blocked, needsReview, depositsPaused, kept, step, vault.loading, vault.error]);

  const move = nextMove({
    status, step, isConnecting, isPending: blocked || vault.loading, depositsPaused,
    isSettling, keptStroops: kept, triedAtStroops: triedAt.current,
  });
  const goOn = move?.type;
  const stroops = move?.type === "deposit" ? move.stroops : 0n;
  useEffect(() => {
    if (!goOn || acting.current) return;
    triedAt.current = inAccount;
    if (goOn === "finish-setup") void startDemo();
    else void deposit(formatStroops(stroops)).then((isDone) => setHasFailed(!isDone));
  }, [goOn, stroops, inAccount, startDemo, deposit]);

  const retry = useCallback(() => {
    if (!address || blocked || acting.current || needsReview) return;
    keptMoney.pauseDeposits(address, false);
    triedAt.current = null;
    setHasFailed(false);
    setChanges((n) => n + 1);
  }, [address, blocked, needsReview]);

  const withdrawalReview = useMemo(() => {
    if (!needsReview || !address) return null;
    const balance = vault.loading || vault.error || blocked || !status ? null : (status.usdcStroops ?? 0n);
    return {
      inAccount: balance,
      resume(keep: boolean) {
        if (balance === null || acting.current) return;
        keptMoney.finishWithdrawalReview(address, keep ? balance : 0n);
        if (step !== "ready") keptMoney.pauseDeposits(address, true);
        triedAt.current = null;
        setHasFailed(false);
        setChanges(n => n + 1);
      },
    };
  }, [address, needsReview, blocked, vault.loading, vault.error, status, step]);

  // Checking a setup deposit is read-only. Only an explicit continuation can sign the
  // remaining approval or fund a wallet whose earlier payment is known to have failed.
  const finishSetup = useCallback(async () => {
    if (!address || blocked || acting.current || isConnecting || !depositsPaused || step === "ready" || needsReview) return false;
    // Setup may make a new deposit if there isn't enough in the vault. It must
    // never count the user's withdrawn funds toward that amount.
    const deposited = status?.account ? status.account.availableStroops + status.account.lockedStroops : 0n;
    if (kept > 0n && deposited < DEMO_MIN_DEPOSIT_STROOPS && (inAccount ?? 0n) - kept < DEMO_DEPOSIT_STROOPS) return false;
    acting.current = true;
    try {
      if (!await startDemo()) return false;
      await refresh();
      keptMoney.pauseDeposits(address, false);
      triedAt.current = null;
      setHasFailed(false);
      return true;
    } finally {
      acting.current = false;
      setChanges(n => n + 1);
    }
  }, [address, blocked, isConnecting, depositsPaused, needsReview, step, status, kept, inAccount, startDemo, refresh]);

  const resolveTransfer = useCallback<MoneyHook["resolveTransfer"]>(async (item, action) => {
    if (!address || isPending || acting.current || !unconfirmed.some(t => t.hash === item.hash && t.move === item.move)) {
      return "unknown";
    }
    // The vault can remove the marker before it finishes refreshing. Hold automatic moves
    // until both the refreshed balance and the outcome of this exact transaction are known.
    acting.current = true;
    setChecking(item);
    try {
      if (item.move === "deposit") keptMoney.pauseDeposits(address, true);
      else keptMoney.recoverWithdrawal(address);
      if (action === "clear") {
        clearTransfer(item);
        return "cleared";
      }
      const result = await checkTransfer(item);
      if (result === "failed" && item.move === "withdraw") keptMoney.failedWithdrawal(address);
      return result;
    } catch {
      return "unknown";
    } finally {
      acting.current = false;
      setChecking(null);
      setChanges(n => n + 1);
    }
  }, [address, isPending, unconfirmed, checkTransfer, clearTransfer]);

  const withdraw = useCallback<MoneyHook["withdraw"]>(
    async (usdc, allowTemporary = false) => {
      if (!address || isPending || acting.current || unconfirmed.some(t => t.move === "withdraw")) return false;
      keptMoney.beginWithdrawal(address, parseAmount(usdc));
      if (keptMoney.temporary(address) && !allowTemporary) {
        keptMoney.failedWithdrawal(address);
        return "review";
      }
      acting.current = true;
      try {
        const isDone = await withdrawFromVault(usdc);
        // The callback's VaultHook snapshot predates the send. Read the same ledger's live
        // reminders before treating a negative result as a definitive refusal.
        if (!isDone && !services().ledger.transfers?.list(address).some(t => t.move === "withdraw")) {
          keptMoney.failedWithdrawal(address);
        }
        return isDone;
      } finally {
        acting.current = false;
        setChanges(n => n + 1);
      }
    },
    [address, isPending, unconfirmed, withdrawFromVault],
  );

  const returnKept = useCallback(() => {
    if (!address || blocked || acting.current || depositsPaused) return;
    keptMoney.set(address, 0n);
    retry();
  }, [address, blocked, depositsPaused, retry]);

  const arriving = step === "ready" && !unconfirmed.length ? arrived({ status, keptStroops: kept }) : 0n;
  return useMemo(
    () => ({
      balance: status ? (status.account?.availableStroops ?? 0n) : null,
      held: status?.account?.lockedStroops ?? 0n,
      arriving,
      kept: inAccount !== null && inAccount < kept ? inAccount : kept,
      hasStuck: !isPending && (unconfirmed.length > 0 || needsReview || ((hasFailed || depositsPaused) && arriving > 0n)),
      keptTemporarily, withdrawalReview, unconfirmed: isPending || isConnecting ? [] : unconfirmed, checking, resolveTransfer, depositsPaused,
      setupPaused: depositsPaused && step !== "ready", finishSetup,
      retry,
      withdraw,
      returnKept,
    }),
    [status, arriving, inAccount, kept, hasFailed, isPending, retry, withdraw, returnKept,
      keptTemporarily, withdrawalReview, needsReview, unconfirmed, checking, resolveTransfer, depositsPaused, step, isConnecting, finishSetup],
  );
}
