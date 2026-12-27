import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { formatStroops, parseAmount } from "../lib/amounts.js";
import type { VaultHook } from "../hooks/useVault.js";
import type { WalletHook } from "../hooks/useWallet.js";
import { KeptMoney, arrived, nextMove } from "./money.js";

export interface MoneyHook {
  /** What chats can spend. Null until it was read. */
  balance: bigint | null;
  /** What sellers hold until they settle. */
  held: bigint;
  /** Came in and is not in the balance yet. */
  arriving: bigint;
  /** Withdrawn, and still in the wallet's account. */
  kept: bigint;
  /** What came in could not be added. It is not tried again by itself. */
  hasStuck: boolean;
  /** Adds what came in and got stuck. */
  retry: () => void;
  withdraw: (usdc: string) => Promise<boolean>;
  /** Puts what was withdrawn back into the balance. */
  returnKept: () => void;
}

const keptMoney = new KeptMoney();

/** Keeps the one balance that the app shows. Call it once, since it moves money by itself. */
export function useMoney(wallet: WalletHook, vault: VaultHook, isSettling: boolean): MoneyHook {
  const { address, demoProvisionStep: step, isConnecting, startDemo } = wallet;
  const { status, deposit, withdraw: withdrawFromVault } = vault;
  const isPending = vault.pending !== null;
  const vaultIsBusy = useRef(false);
  vaultIsBusy.current = isPending;
  const triedAt = useRef<bigint | null>(null);
  const [hasFailed, setHasFailed] = useState(false);
  // The amount that is kept lives in the storage. This only says when to look again.
  const [, setChanges] = useState(0);
  const kept = address ? keptMoney.read(address) : 0n;
  const inAccount = status?.usdcStroops ?? null;

  useEffect(() => {
    triedAt.current = null;
    setHasFailed(false);
  }, [address]);

  useEffect(() => {
    if (inAccount !== triedAt.current) triedAt.current = null;
    if (address && inAccount !== null && !isPending) keptMoney.lowerTo(address, inAccount);
  }, [address, inAccount, isPending]);

  const move = nextMove({
    status, step, isConnecting, isPending, isSettling, keptStroops: kept, triedAtStroops: triedAt.current,
  });
  const goOn = move?.type;
  const stroops = move?.type === "deposit" ? move.stroops : 0n;
  useEffect(() => {
    if (!goOn) return;
    triedAt.current = inAccount;
    if (goOn === "finish-setup") void startDemo();
    else void deposit(formatStroops(stroops)).then((isDone) => setHasFailed(!isDone));
  }, [goOn, stroops, inAccount, startDemo, deposit]);

  const retry = useCallback(() => {
    triedAt.current = null;
    setHasFailed(false);
    setChanges((n) => n + 1);
  }, []);

  const withdraw = useCallback(
    async (usdc: string) => {
      if (!address || vaultIsBusy.current) return false;
      const before = keptMoney.read(address);
      // Before the money moves, so that no refresh in between takes it for new.
      keptMoney.set(address, before + parseAmount(usdc));
      const isDone = await withdrawFromVault(usdc);
      if (!isDone) keptMoney.set(address, before);
      setChanges((n) => n + 1);
      return isDone;
    },
    [address, withdrawFromVault],
  );

  const returnKept = useCallback(() => {
    if (address) keptMoney.set(address, 0n);
    retry();
  }, [address, retry]);

  const arriving = step === "ready" ? arrived({ status, keptStroops: kept }) : 0n;
  return useMemo(
    () => ({
      balance: status ? (status.account?.availableStroops ?? 0n) : null,
      held: status?.account?.lockedStroops ?? 0n,
      arriving,
      kept: inAccount !== null && inAccount < kept ? inAccount : kept,
      hasStuck: hasFailed && arriving > 0n && !isPending,
      retry,
      withdraw,
      returnKept,
    }),
    [status, arriving, inAccount, kept, hasFailed, isPending, retry, withdraw, returnKept],
  );
}
