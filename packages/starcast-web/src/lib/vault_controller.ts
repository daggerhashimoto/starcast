/** What `useVault` shows and does: the account's money on the ledger, and the ways in and out. */

import { parseAmount, stroopsToNumber } from "./amounts.js";
import type { ReclaimResult, StarcastLedger, VaultStatus } from "./soroban.js";
import { Store } from "./store.js";
import { ValidationError, errorText } from "./validate.js";
import { type ActiveWallet, authorizeSession, depositAndAuthorize } from "./wallet.js";

export type VaultAction = "deposit" | "withdraw" | "approve" | "reclaim";

export interface VaultSnapshot {
  /** In the vault and free to spend or withdraw. Null until it was read, like the other amounts. */
  availableUsdc: number | null;
  /** In the vault and reserved by open channels. What they do not spend comes back. */
  lockedUsdc: number | null;
  /** In the account itself. Null as well if it has no USDC trustline. */
  walletUsdc: number | null;
  walletXlm: number | null;
  /** The channels contract may lock parts of the deposit. */
  moduleApproved: boolean;
  /** The deposit names this page's session key. If not, `approveModule` changes that. */
  sessionAuthorized: boolean;
  /** Channels that are open on the ledger. */
  activeChannels: number;
  /** The same as exact amounts in stroops. */
  status: VaultStatus | null;
  loading: boolean;
  /** The transaction that is going on. Another one has to wait for it. */
  pending: VaultAction | null;
  /** Why the last action or refresh failed. */
  error: string | null;
}

const EMPTY: VaultSnapshot = {
  availableUsdc: null,
  lockedUsdc: null,
  walletUsdc: null,
  walletXlm: null,
  moduleApproved: false,
  sessionAuthorized: false,
  activeChannels: 0,
  status: null,
  loading: false,
  pending: null,
  error: null,
};

export class VaultController extends Store<VaultSnapshot> {
  readonly #ledger: StarcastLedger;
  readonly #wallet: ActiveWallet | null;
  /** Number of the last read that was started. Older answers do not count. */
  #reads = 0;
  /** The `error` is about a read, so the next one that works takes it away. */
  #isReadError = false;

  /** Without a wallet it shows nothing and refuses everything. */
  constructor(ledger: StarcastLedger, wallet: ActiveWallet | null) {
    super(EMPTY);
    this.#ledger = ledger;
    this.#wallet = wallet;
  }

  async refresh(): Promise<void> {
    if (!this.#wallet) return;
    const read = ++this.#reads;
    this.set({ loading: true });
    try {
      const status = await this.#ledger.getVaultStatus(this.#wallet.address);
      if (read !== this.#reads) return;
      const { account, usdcStroops } = status;
      this.set({
        availableUsdc: stroopsToNumber(account?.availableStroops ?? 0n),
        lockedUsdc: stroopsToNumber(account?.lockedStroops ?? 0n),
        walletUsdc: usdcStroops === null ? null : stroopsToNumber(usdcStroops),
        walletXlm: stroopsToNumber(status.xlmStroops),
        moduleApproved: status.moduleApproved,
        sessionAuthorized: account?.signingKeyHex === this.#wallet.session.publicKeyHex,
        activeChannels: account?.activeChannels ?? 0,
        status,
        loading: false,
        ...(this.#isReadError ? { error: null } : {}),
      });
      this.#isReadError = false;
    } catch (err) {
      if (read !== this.#reads) return;
      this.#isReadError ||= this.state.error === null;
      this.set({ loading: false, error: this.state.error ?? errorText(err) });
    }
  }

  /** Moves USDC from the account into the vault, and approves this page's key and the channels contract if needed. */
  async deposit(usdc: number | string): Promise<boolean> {
    const done = await this.#run("deposit", (wallet) => depositAndAuthorize(this.#ledger, wallet, parseAmount(usdc)));
    return done !== null;
  }

  /** Moves USDC that no channel has reserved from the vault back to the account. */
  async withdraw(usdc: number | string): Promise<boolean> {
    return (await this.#run("withdraw", (wallet) => this.#ledger.withdraw(wallet, parseAmount(usdc)))) !== null;
  }

  /** Lets this page's session key and the channels contract spend the deposit. Signs only what is missing. */
  async approveModule(): Promise<boolean> {
    const done = await this.#run("approve", async (wallet) => {
      if (!(await this.#ledger.getBuyer(wallet.address))) throw new ValidationError("Deposit some USDC first");
      await authorizeSession(this.#ledger, wallet);
    });
    return done !== null;
  }

  /**
   * Gets a reserve back whose seller does not settle. The first call starts a waiting time of about 15
   * minutes, and a call after that returns the money. Null with an `error` if it failed.
   */
  reclaimChannel(channelId: string): Promise<ReclaimResult | null> {
    return this.#run("reclaim", (wallet) => this.#ledger.reclaimChannel(wallet, channelId));
  }

  async #run<T>(action: VaultAction, run: (wallet: ActiveWallet) => Promise<T>): Promise<T | null> {
    if (!this.#wallet) {
      this.set({ error: "Connect a wallet first" });
      return null;
    }
    if (this.state.pending) {
      this.set({ error: "Wait for the last transaction first" });
      return null;
    }
    this.#isReadError = false;
    this.set({ pending: action, error: null });
    try {
      return await run(this.#wallet);
    } catch (err) {
      this.set({ error: errorText(err) });
      return null;
    } finally {
      // Also after an error: some of it may have gone through.
      await this.refresh();
      this.set({ pending: null });
    }
  }
}
