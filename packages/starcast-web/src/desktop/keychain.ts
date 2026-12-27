/**
 * The wallet of the desktop app. Its key lives in the system's keychain, where the app signs with it.
 * This page knows the public half, and hands over what is to be signed.
 */

import { hexToBytes, toBase64 } from "../lib/bytes.js";
import { loadStellarSdk } from "../lib/stellarSdk.js";
import { type KeyValueStorage, browserStorage } from "../lib/storage.js";
import { encodeAccount } from "../lib/strkey.js";
import { type ActiveWallet, WalletError, type WalletStore } from "../lib/wallet.js";
import type { DesktopKeys } from "./bridge.js";

/**
 * How far the setup of a key has come. The key is part of the name, so what another wallet has left in
 * this storage, such as the one of an earlier version, says nothing about this one.
 */
const PROGRESS_PREFIX = "starcast.desktop.setup.";

export class KeychainWallet implements WalletStore {
  /** What the keychain said. Asked once, since the system may put the question to the user. */
  #answer: Promise<string | null> | null = null;
  #publicKeyHex: string | null = null;
  #isUnreadable = false;

  constructor(
    private readonly keys: DesktopKeys,
    private readonly networkPassphrase: string,
    private readonly storage: KeyValueStorage = browserStorage,
  ) {}

  /** Asks the keychain. `exists` knows nothing before that. */
  async look(): Promise<void> {
    this.#answer ??= this.keys.publicKey();
    try {
      this.#publicKeyHex = await this.#answer;
      this.#isUnreadable = false;
    } catch {
      this.#isUnreadable = true;
    }
  }

  /** Has the next `load` ask again, if the wallet did not open. */
  retry(): void {
    if (this.#isUnreadable) this.#answer = null;
  }

  exists(): boolean {
    return this.#publicKeyHex !== null || this.#isUnreadable;
  }

  async load(): Promise<ActiveWallet | null> {
    await this.look();
    if (this.#isUnreadable) throw new WalletError("unreadable", "Your keychain did not open the wallet");
    return this.#publicKeyHex === null ? null : this.#activate(this.#publicKeyHex);
  }

  async loadOrCreate(): Promise<ActiveWallet> {
    const existing = await this.load();
    if (existing) return existing;
    const publicKeyHex = await this.keys.create();
    this.#answer = Promise.resolve(publicKeyHex);
    this.#publicKeyHex = publicKeyHex;
    return this.#activate(publicKeyHex);
  }

  /** The app shows the secret key in a window of its own. It never comes here. */
  exportSecret(): Promise<string> {
    return Promise.reject(new WalletError("unreadable", "The secret key does not leave the keychain"));
  }

  /** Has the app ask the user. False if they keep the wallet. */
  async remove(): Promise<boolean> {
    if (!(await this.keys.remove())) return false;
    await this.clear();
    return true;
  }

  /** Forgets what this page knows of the wallet. Only `remove` takes it out of the keychain. */
  async clear(): Promise<void> {
    if (this.#publicKeyHex !== null) this.storage.removeItem(PROGRESS_PREFIX + this.#publicKeyHex);
    this.#answer = Promise.resolve(null);
    this.#publicKeyHex = null;
    this.#isUnreadable = false;
  }

  /** For `WalletController`, which keeps one item. A wallet that it knows nothing of counts as unfinished. */
  readonly progress: KeyValueStorage = {
    getItem: () => {
      if (!this.exists()) return null;
      return (this.#publicKeyHex && this.storage.getItem(PROGRESS_PREFIX + this.#publicKeyHex)) ?? "unfinished";
    },
    setItem: (_key, value) => {
      if (this.#publicKeyHex !== null) this.storage.setItem(PROGRESS_PREFIX + this.#publicKeyHex, value);
    },
    removeItem: () => {
      if (this.#publicKeyHex !== null) this.storage.removeItem(PROGRESS_PREFIX + this.#publicKeyHex);
    },
    keys: () => [],
  };

  #activate(publicKeyHex: string): ActiveWallet {
    const { keys, networkPassphrase } = this;
    const address = encodeAccount(hexToBytes(publicKeyHex, 32, "public key"));
    return {
      mode: "demo",
      address,
      session: { publicKeyHex, signHex: (message) => keys.signMessage(message) },
      async signTransaction(xdr) {
        const sdk = await loadStellarSdk();
        const transaction = sdk.TransactionBuilder.fromXDR(xdr, networkPassphrase);
        const signatureHex = await keys.signTransaction(new Uint8Array(transaction.signatureBase()));
        // Throws if the signature does not hold.
        transaction.addSignature(address, toBase64(hexToBytes(signatureHex, 64, "signature")));
        return transaction.toXDR();
      },
    };
  }
}
