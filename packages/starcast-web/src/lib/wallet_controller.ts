/** What `useWallet` shows and does: which wallet is connected, and how far the demo wallet has come. */

import type { StarcastConfig } from "./config.js";
import type { DirectoryClient } from "./directory.js";
import type { FetchLike } from "./seller_connection.js";
import type { StarcastLedger } from "./soroban.js";
import { type KeyValueStorage, browserStorage } from "./storage.js";
import { Store } from "./store.js";
import { errorText } from "./validate.js";
import {
  type ActiveWallet,
  type DemoProvisionStep,
  type DemoWalletStore,
  WalletError,
  authorizeSession,
  connectFreighter,
  provisionDemoWallet,
  watchFreighter,
} from "./wallet.js";

export type WalletMode = "none" | "demo" | "freighter";

export interface WalletSnapshot {
  mode: WalletMode;
  /** The connected account, `G...`. */
  address: string | null;
  /** Public half of the key that signs requests and vouchers, as hex. */
  sessionPkHex: string | null;
  demoProvisionStep: DemoProvisionStep;
  /** Set at the step `needs_manual_faucet`: where the user gets Testnet USDC for `address`. */
  manualFaucetUrl: string | null;
  /** This browser keeps a demo wallet, connected or not. */
  hasDemoWallet: boolean;
  /** That demo wallet did not open. Until it does or is cleared, `startDemo` fails too. */
  isDemoUnreadable: boolean;
  isConnecting: boolean;
  /** Why the last action failed. */
  error: string | null;
  /** The wallet itself, for `useVault` and `useV2Chat`. */
  active: ActiveWallet | null;
}

export interface WalletControllerOptions {
  config: StarcastConfig;
  store: DemoWalletStore;
  ledger: StarcastLedger;
  directory: Pick<DirectoryClient, "requestTestnetUsdc">;
  storage?: KeyValueStorage;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
  connect?: typeof connectFreighter;
  watch?: typeof watchFreighter;
}

/** `unfinished` or `ready` while the demo wallet is connected, so that a page load connects it again. */
const DEMO_STATE_ITEM = "starcast.v2.demo_state";

const DISCONNECTED = {
  mode: "none",
  address: null,
  sessionPkHex: null,
  demoProvisionStep: "idle",
  manualFaucetUrl: null,
  isConnecting: false,
  error: null,
  active: null,
} as const satisfies Partial<WalletSnapshot>;

/** What a failure to open the demo wallet changes. */
const failure = (err: unknown) => ({
  error: errorText(err),
  ...(err instanceof WalletError && err.code === "unreadable" ? { isDemoUnreadable: true } : {}),
});

export class WalletController extends Store<WalletSnapshot> {
  readonly #options: WalletControllerOptions;
  readonly #storage: KeyValueStorage;
  /** Of whatever is going on. A newer action aborts it, and it may change nothing after that. */
  #current = new AbortController();
  #stopWatching = () => {};
  #demoRun: { signal: AbortSignal; result: Promise<boolean> } | null = null;

  constructor(options: WalletControllerOptions) {
    super({ ...DISCONNECTED, hasDemoWallet: false, isDemoUnreadable: false });
    this.#options = options;
    this.#storage = options.storage ?? browserStorage;
  }

  /** Connects the demo wallet again if it was connected before the page was loaded. It signs nothing. */
  async resume(): Promise<void> {
    try {
      const { store } = this.#options;
      this.set({ hasDemoWallet: store.exists() });
      const state = this.#storage.getItem(DEMO_STATE_ITEM);
      if (state === null || !store.exists() || this.state.active || this.state.isConnecting) return;
      const signal = this.#begin();
      const wallet = await store.load();
      if (signal.aborted || !wallet) return;
      this.#activate(wallet);
      this.set({ isConnecting: false, demoProvisionStep: state === "ready" ? "ready" : "idle" });
    } catch (err) {
      this.set({ isConnecting: false, ...failure(err) });
    }
  }

  /** Makes the demo wallet ready to chat, or goes on where that stopped. A second call joins the first. */
  startDemo(): Promise<boolean> {
    if (this.#demoRun && !this.#demoRun.signal.aborted) return this.#demoRun.result;
    const signal = this.#begin();
    // One that was given up may still wait for a transaction, and must not end up beside a second deposit.
    const result = (this.#demoRun?.result ?? Promise.resolve()).then(() => !signal.aborted && this.#provision(signal));
    const run = { signal, result };
    this.#demoRun = run;
    void result.finally(() => {
      if (this.#demoRun === run) this.#demoRun = null;
    });
    return result;
  }

  async #provision(signal: AbortSignal): Promise<boolean> {
    const { store, ledger, directory, config, fetch, sleep } = this.#options;
    this.#stopWatching();
    if (this.state.mode === "freighter") this.set(DISCONNECTED);
    this.set({ isConnecting: true, error: null, manualFaucetUrl: null });
    try {
      const result = await provisionDemoWallet({
        store,
        ledger,
        directory,
        config,
        signal,
        ...(fetch ? { fetch } : {}),
        ...(sleep ? { sleep } : {}),
        onStep: (demoProvisionStep) => this.set({ demoProvisionStep }),
        onWallet: (wallet) => {
          this.#activate(wallet);
          if (this.#storage.getItem(DEMO_STATE_ITEM) === null) this.#storage.setItem(DEMO_STATE_ITEM, "unfinished");
        },
      });
      if (signal.aborted) return false;
      if (result.status === "ready") this.#storage.setItem(DEMO_STATE_ITEM, "ready");
      this.set({
        isConnecting: false,
        ...(result.status === "ready" ? {} : { manualFaucetUrl: result.faucetUrl, error: result.reason }),
      });
      return result.status === "ready";
    } catch (err) {
      if (!signal.aborted) this.set({ isConnecting: false, demoProvisionStep: "error", ...failure(err) });
      return false;
    }
  }

  /**
   * Connects Freighter. With a deposit, Freighter is asked right away to let this page's session key
   * spend it. If the user says no, the wallet stays connected and `useVault` can ask again. Without
   * access to Freighter, the wallet that was connected before stays.
   */
  async connectFreighter(): Promise<boolean> {
    const { config, ledger, connect = connectFreighter, watch = watchFreighter } = this.#options;
    // This ends the setup of a demo wallet, which `startDemo` can take up again.
    if (this.#demoRun) this.set({ demoProvisionStep: "idle" });
    const signal = this.#begin();
    this.set({ isConnecting: true, error: null });
    try {
      const wallet = await connect(config);
      if (signal.aborted) return false;
      this.#stopWatching();
      this.#forgetState();
      this.set({ ...DISCONNECTED, isConnecting: true });
      this.#activate(wallet);
      const stop = await watch(wallet.address, config, () => {
        if (this.state.active !== wallet) return;
        this.disconnect();
        this.set({ error: "Freighter shows another account or network now. Connect it again." });
      });
      if (this.state.active !== wallet) {
        stop();
        return false;
      }
      this.#stopWatching = stop;
      await authorizeSession(ledger, wallet);
      if (this.state.active === wallet) this.set({ isConnecting: false });
      return this.state.active === wallet;
    } catch (err) {
      if (!signal.aborted) this.set({ isConnecting: false, error: errorText(err) });
      return false;
    }
  }

  /**
   * Forgets the connection. The demo wallet stays in this browser. The session key of Freighter is
   * gone for good, so settle open channels first: otherwise their sellers do it once they are idle.
   */
  disconnect(): void {
    this.#begin();
    this.#stopWatching();
    this.#stopWatching = () => {};
    this.#forgetState();
    this.set(DISCONNECTED);
  }

  /** Deletes the demo wallet from this browser. Without its exported secret, what it holds is lost. */
  async clearDemoWallet(): Promise<boolean> {
    try {
      await this.#options.store.clear();
    } catch (err) {
      this.set({ error: errorText(err) });
      return false;
    }
    if (this.state.mode === "freighter") this.#forgetState();
    else this.disconnect();
    this.set({ hasDemoWallet: false, isDemoUnreadable: false });
    return true;
  }

  /** The demo wallet's secret key, `S...`, or null with an `error`. Show it, and never store it. */
  async exportDemoSecret(): Promise<string | null> {
    try {
      return await this.#options.store.exportSecret();
    } catch (err) {
      this.set(failure(err));
      return null;
    }
  }

  #begin(): AbortSignal {
    this.#current.abort();
    this.#current = new AbortController();
    return this.#current.signal;
  }

  #activate(wallet: ActiveWallet): void {
    // A second start opens the same demo wallet, and whoever uses the first must not start over.
    if (this.state.address === wallet.address && this.state.mode === "demo" && wallet.mode === "demo") return;
    this.set({
      mode: wallet.mode,
      address: wallet.address,
      sessionPkHex: wallet.session.publicKeyHex,
      active: wallet,
      ...(wallet.mode === "demo" ? { hasDemoWallet: true, isDemoUnreadable: false } : {}),
    });
  }

  #forgetState(): void {
    try {
      this.#storage.removeItem(DEMO_STATE_ITEM);
    } catch {
      // Then nothing was stored either.
    }
  }
}

