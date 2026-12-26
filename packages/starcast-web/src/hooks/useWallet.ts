import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { WalletSnapshot } from "../lib/wallet_controller.js";
import { services } from "./services.js";

/**
 * `useWallet()`: which account pays. All components share one wallet.
 *
 * State (`WalletSnapshot`): `mode` is `"none" | "demo" | "freighter"`, `address` the account, and
 * `sessionPkHex` the public key that signs chats without asking. `error` says why the last action
 * failed. Pass the whole hook to `useVault` and `useV2Chat`.
 *
 * The demo wallet goes through these steps, shown in `demoProvisionStep`:
 *
 *     idle -> creating -> friendbot -> trustline -> faucet -> depositing -> approving -> ready
 *
 * Steps that are not needed are skipped. Two more can come:
 *
 * - `needs_manual_faucet`: the faucet gave nothing. Show `address` and a link to `manualFaucetUrl`, and
 *   call `startDemo()` again once the user has the USDC.
 * - `error`: see `error`. `startDemo()` goes on from where it stopped.
 *
 * With `isDemoUnreadable` starting again does not help. Offer to replace the wallet, which is
 * `clearDemoWallet()` and then `startDemo()`.
 *
 * After a page load the demo wallet connects itself again, with the step `ready`, or `idle` if it was
 * not finished. Freighter has to be connected anew, since its session key was never stored.
 */
export interface WalletHook extends WalletSnapshot {
  /** Creates or unlocks the demo wallet and gets it ready to chat. True once it is. */
  startDemo: () => Promise<boolean>;
  /** Asks Freighter for the account and, if there is a deposit, to sign for this page's session key. */
  connectFreighter: () => Promise<boolean>;
  /** Settle open channels first: with Freighter, the session key is gone afterwards. */
  disconnect: () => void;
  /** Deletes the demo wallet. Ask the user first: without the exported secret its money is lost. */
  clearDemoWallet: () => Promise<boolean>;
  /** The demo wallet's `S...` key for the user to keep. Never store it, and never log it. */
  exportDemoSecret: () => Promise<string | null>;
}

export function useWallet(): WalletHook {
  const { wallet } = services();
  const state = useSyncExternalStore(wallet.subscribe, wallet.getSnapshot);
  useEffect(() => void wallet.resume(), [wallet]);
  const actions = useMemo(
    () => ({
      startDemo: () => wallet.startDemo(),
      connectFreighter: () => wallet.connectFreighter(),
      disconnect: () => wallet.disconnect(),
      clearDemoWallet: () => wallet.clearDemoWallet(),
      exportDemoSecret: () => wallet.exportDemoSecret(),
    }),
    [wallet],
  );
  return useMemo(() => ({ ...state, ...actions }), [state, actions]);
}
