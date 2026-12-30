import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { ReclaimIntent, ReclaimResult } from "../lib/soroban.js";
import type { Transfer, TransferStatus } from "../lib/transfers.js";
import { VaultController, type VaultSnapshot } from "../lib/vault_controller.js";
import { services } from "./services.js";
import type { WalletHook } from "./useWallet.js";
import { usePolling } from "./usePolling.js";

/**
 * `useVault(wallet)`: the money of the connected account, read from the ledger. Call it once and pass
 * it on, since each call reads for itself.
 *
 * State (`VaultSnapshot`): `availableUsdc` and `lockedUsdc` are in the vault, `walletUsdc` and
 * `walletXlm` in the account. Each is null until it was read. Chats need `moduleApproved` and
 * `sessionAuthorized`; if one is false although there is a deposit, offer `approveModule()`. `status`
 * has the same amounts as exact bigints.
 *
 * Every action signs a transaction, with a window of Freighter if that is the wallet, and waits until
 * it is confirmed. Meanwhile `pending` names it. It resolves to false (or null) if it failed, and then
 * `error` says why. Amounts are USDC, as a number or as the text of an input.
 *
 * It refreshes itself every 20 seconds, after each action, and when `wallet` has finished connecting.
 */
export interface VaultHook extends VaultSnapshot {
  checkTransfer: (transfer: Transfer) => Promise<TransferStatus>;
  clearTransfer: (transfer: Transfer) => void;
  /** From the account into the vault. The first one approves the channels contract as well. */
  deposit: (usdc: number | string) => Promise<boolean>;
  /** From the vault back to the account, up to `availableUsdc`. */
  withdraw: (usdc: number | string) => Promise<boolean>;
  /** Lets this page's session key and the channels contract spend the deposit. */
  approveModule: () => Promise<boolean>;
  /** Confirm a close request and a timeout refund separately, with a fresh review of each. */
  reclaimChannel: (intent: ReclaimIntent) => Promise<ReclaimResult | null>;
  refresh: () => Promise<void>;
}

const REFRESH_MS = 20_000;

export function useVault(wallet: Pick<WalletHook, "active" | "isConnecting">): VaultHook {
  const { active, isConnecting } = wallet;
  const vault = useMemo(() => new VaultController(services().ledger, active), [active]);
  const state = useSyncExternalStore(vault.subscribe, vault.getSnapshot);
  const actions = useMemo(
    () => ({
      checkTransfer: (transfer: Transfer) => vault.checkTransfer(transfer),
      clearTransfer: (transfer: Transfer) => vault.clearTransfer(transfer),
      deposit: (usdc: number | string) => vault.deposit(usdc),
      withdraw: (usdc: number | string) => vault.withdraw(usdc),
      approveModule: () => vault.approveModule(),
      reclaimChannel: async (intent: ReclaimIntent) => {
        const result = await vault.reclaimChannel(intent);
        if (result?.status === "returned" || result?.status === "closed") services().activity.resolved(intent.channelId);
        return result;
      },
      refresh: () => vault.refresh(),
    }),
    [vault],
  );
  usePolling(actions.refresh, REFRESH_MS);
  // Setting up a wallet moves money too, and the account is known before that is over.
  const wasConnecting = useRef(false);
  useEffect(() => {
    if (wasConnecting.current && !isConnecting) void vault.refresh();
    wasConnecting.current = isConnecting;
  }, [vault, isConnecting]);
  return useMemo(() => ({ ...state, ...actions }), [state, actions]);
}
