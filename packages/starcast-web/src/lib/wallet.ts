/**
 * The two wallets of the web app.
 *
 * - Demo: a Testnet account made in this browser. Its seed is kept in `localStorage`, encrypted with
 *   an AES key in IndexedDB that no script can read out. The account's key also signs vouchers.
 * - Freighter: the user's own account. Freighter signs transactions, and a second key made for this
 *   page load signs requests and vouchers without asking. That key is never stored: once the page is
 *   closed it is gone, and the next page load names a new one.
 *
 * No seed is ever written in plain text, and none leaves this module except through `exportSecret`.
 */

import { fromBase64, randomBytes, subtle, toBase64, utf8 } from "./bytes.js";
import type { StarcastConfig } from "./config.js";
import type { DirectoryClient } from "./directory.js";
import { Ed25519Signer, type MessageSigner, randomSeed } from "./ed25519.js";
import type { FetchLike } from "./seller_connection.js";
import { LedgerError, type StarcastLedger, type TransactionSigner } from "./soroban.js";
import { type FreighterApi, loadFreighterApi, loadStellarSdk } from "./stellarSdk.js";
import { type KeyValueStorage, browserStorage } from "./storage.js";
import { encodeSeed, isAccount } from "./strkey.js";

export class WalletError extends Error {
  constructor(
    /**
     * - `unreadable`: there is a demo wallet, but this browser lost the key that decrypts it.
     * - `storage_blocked`: the browser does not let this page keep anything.
     * - `not_installed`, `rejected`, `wrong_network`, `wrong_account`: from Freighter.
     */
    readonly code: "unreadable" | "storage_blocked" | "not_installed" | "rejected" | "wrong_network" | "wrong_account",
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "WalletError";
  }
}

/** A connected wallet. It holds keys that cannot be read out of it. */
export interface ActiveWallet extends TransactionSigner {
  readonly mode: "demo" | "freighter";
  /** Signs reserves, requests and vouchers. The deposit has to name its public key. */
  readonly session: MessageSigner;
}

// ---------------------------------------------------------------------------
// Demo wallet
// ---------------------------------------------------------------------------

/** Where the wallet of this device is kept. The desktop app has one of its own. */
export interface WalletStore {
  /** Whether there is a wallet, as far as that is known. It does not say that it can be read. */
  exists(): boolean;
  /** Null if there is none. */
  load(): Promise<ActiveWallet | null>;
  /** The wallet that is there, or a new one. It never takes the place of one that cannot be read. */
  loadOrCreate(): Promise<ActiveWallet>;
  /** The secret key as `S...`, for the user to keep. */
  exportSecret(): Promise<string>;
  /** Forgets the wallet for good. */
  clear(): Promise<void>;
}

/** What the demo wallet needs of IndexedDB, whose transactions also hold between tabs. */
export interface DemoWalletDatabase {
  getKey(): Promise<CryptoKey | null>;
  /** The one AES key that the seed is encrypted with. Tabs that call it at once get the same one. */
  getOrCreateKey(): Promise<CryptoKey>;
  /**
   * Makes `sealed` the demo wallet of this browser, unless there is one. Returns the one that counts.
   * `localStorage` could not decide that: a tab may not see yet what another one has just written.
   */
  claim(sealed: string): Promise<string>;
  /** Forgets the wallet, but not the key. */
  release(): Promise<void>;
}

const DEMO_WALLET_ITEM = "starcast.v2.demo_wallet";
const SEALED_PREFIX = "enc.v1.";
const AES_NONCE_LEN = 12;

export class DemoWalletStore implements WalletStore {
  constructor(
    private readonly storage: KeyValueStorage = browserStorage,
    private readonly database: DemoWalletDatabase = new IndexedDbDemoWallet(),
    private readonly networkPassphrase = "Test SDF Network ; September 2015",
  ) {}

  /** Whether this browser has a demo wallet. It does not say that it can be read. */
  exists(): boolean {
    return this.#sealed() !== null;
  }

  /** Null if there is none. */
  async load(): Promise<ActiveWallet | null> {
    const seed = await this.#openSeed();
    return seed && this.#activate(seed);
  }

  /** The wallet of this browser, or a new one. It never takes the place of one that cannot be read. */
  async loadOrCreate(): Promise<ActiveWallet> {
    const existing = await this.load();
    if (existing) return existing;
    const seed = randomSeed();
    const own = await this.#seal(seed);
    const claimed = await this.database.claim(own);
    try {
      this.storage.setItem(DEMO_WALLET_ITEM, claimed);
    } catch (cause) {
      throw new WalletError("storage_blocked", "This browser does not let the page keep a demo wallet", { cause });
    }
    if (claimed === own) return this.#activate(seed);
    seed.fill(0);
    return (await this.load())!;
  }

  /** The seed as `S...`, for the user to keep. Whoever has it has the money. */
  async exportSecret(): Promise<string> {
    const seed = await this.#openSeed();
    if (!seed) throw new WalletError("unreadable", "There is no demo wallet in this browser");
    const secret = encodeSeed(seed);
    seed.fill(0);
    return secret;
  }

  /** Forgets the wallet for good. What is left in it is lost unless its secret was exported. */
  async clear(): Promise<void> {
    await this.database.release();
    this.storage.removeItem(DEMO_WALLET_ITEM);
  }

  #sealed(): string | null {
    try {
      return this.storage.getItem(DEMO_WALLET_ITEM);
    } catch (cause) {
      throw new WalletError("storage_blocked", "This browser does not let the page read its storage", { cause });
    }
  }

  async #activate(seed: Uint8Array): Promise<ActiveWallet> {
    const session = await Ed25519Signer.fromSeed(seed);
    seed.fill(0);
    const { networkPassphrase } = this;
    return {
      mode: "demo",
      address: session.stellarAddress,
      session,
      async signTransaction(xdr) {
        const sdk = await loadStellarSdk();
        const transaction = sdk.TransactionBuilder.fromXDR(xdr, networkPassphrase);
        transaction.addSignature(session.stellarAddress, toBase64(await session.sign(transaction.hash())));
        return transaction.toXDR();
      },
    };
  }

  async #seal(seed: Uint8Array): Promise<string> {
    const key = await this.database.getOrCreateKey();
    const nonce = randomBytes(AES_NONCE_LEN);
    const sealed = new Uint8Array(await subtle().encrypt(aesGcm(nonce), key, seed));
    return `${SEALED_PREFIX}${toBase64(nonce)}.${toBase64(sealed)}`;
  }

  async #openSeed(): Promise<Uint8Array | null> {
    const sealed = this.#sealed();
    if (sealed === null) return null;
    try {
      const [nonce, data] = sealed.slice(SEALED_PREFIX.length).split(".").map(fromBase64);
      const key = await this.database.getKey();
      if (!sealed.startsWith(SEALED_PREFIX) || !nonce || !data || !key) throw new Error("Incomplete");
      return new Uint8Array(await subtle().decrypt(aesGcm(nonce), key, data));
    } catch (cause) {
      throw new WalletError(
        "unreadable",
        "This browser can no longer open its demo wallet.",
        { cause },
      );
    }
  }
}

const aesGcm = (iv: Uint8Array) => ({ name: "AES-GCM", iv, additionalData: utf8(DEMO_WALLET_ITEM) });

const DB_NAME = "starcast-v2";
const DB_STORE = "demo-wallet";
const KEY_ENTRY = "key";
const WALLET_ENTRY = "wallet";

export class IndexedDbDemoWallet implements DemoWalletDatabase {
  getKey(): Promise<CryptoKey | null> {
    return this.#use("readonly", async (store) => (await settled<CryptoKey | undefined>(store.get(KEY_ENTRY))) ?? null);
  }

  async getOrCreateKey(): Promise<CryptoKey> {
    // Made first, since a transaction ends as soon as it waits for anything but its own requests.
    const candidate = await subtle().generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    return this.#getOrAdd(KEY_ENTRY, candidate);
  }

  claim(sealed: string): Promise<string> {
    return this.#getOrAdd(WALLET_ENTRY, sealed);
  }

  release(): Promise<void> {
    return this.#use("readwrite", async (store) => void (await settled(store.delete(WALLET_ENTRY))));
  }

  #getOrAdd<T>(entry: string, candidate: T): Promise<T> {
    return this.#use("readwrite", async (store) => {
      const existing = await settled<T | undefined>(store.get(entry));
      if (existing !== undefined) return existing;
      await settled(store.add(candidate, entry));
      return candidate;
    });
  }

  async #use<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => Promise<T>): Promise<T> {
    let db: IDBDatabase | undefined;
    try {
      const request = indexedDB.open(DB_NAME, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(DB_STORE);
      db = await settled(request);
      const transaction = db.transaction(DB_STORE, mode);
      const isStored = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB failed"));
      });
      // Only then is it on the disk: no seed may depend on a key that is not.
      const [result] = await Promise.all([run(transaction.objectStore(DB_STORE)), isStored]);
      return result;
    } catch (cause) {
      throw new WalletError("storage_blocked", "This browser does not let the page keep a demo wallet", { cause });
    } finally {
      db?.close();
    }
  }
}

function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB failed"));
  });
}

// ---------------------------------------------------------------------------
// Freighter
// ---------------------------------------------------------------------------

type LoadFreighter = () => Promise<Pick<FreighterApi, "isConnected" | "requestAccess" | "getNetwork" | "signTransaction">>;

/** Asks Freighter for the account, and makes the key that signs in its place until the page is closed. */
export async function connectFreighter(
  config: Pick<StarcastConfig, "networkPassphrase">,
  load: LoadFreighter = loadFreighterApi,
): Promise<ActiveWallet> {
  const { networkPassphrase } = config;
  const freighter = await load();
  const { isConnected } = await freighter.isConnected();
  if (!isConnected) {
    throw new WalletError("not_installed", "Freighter was not found. Install the extension and load the page again.");
  }
  const { address, error } = await freighter.requestAccess();
  if (error || !isAccount(address)) {
    throw new WalletError("rejected", error?.message ?? "Freighter did not give access to an account");
  }
  const network = await freighter.getNetwork();
  if (network.error || network.networkPassphrase !== networkPassphrase) {
    throw new WalletError("wrong_network", "Freighter is on another network. Switch it to Testnet and connect again.");
  }
  return {
    mode: "freighter",
    address,
    session: await Ed25519Signer.random(),
    async signTransaction(xdr) {
      const signed = await freighter.signTransaction(xdr, { networkPassphrase, address });
      if (signed.error || !signed.signedTxXdr) {
        throw new WalletError("rejected", signed.error?.message ?? "Freighter did not sign the transaction");
      }
      if (signed.signerAddress && signed.signerAddress !== address) {
        throw new WalletError("wrong_account", "Freighter signed with another account. Connect it again.");
      }
      return signed.signedTxXdr;
    },
  };
}

/** Calls `onChange` once Freighter shows another account or network. Returns what stops the watching. */
export async function watchFreighter(
  address: string,
  config: Pick<StarcastConfig, "networkPassphrase">,
  onChange: () => void,
): Promise<() => void> {
  const { WatchWalletChanges } = await loadFreighterApi();
  const watcher = new WatchWalletChanges(3_000);
  watcher.watch((now) => {
    // Empty while Freighter is locked, which changes nothing.
    if (!now.address) return;
    if (now.address === address && now.networkPassphrase === config.networkPassphrase) return;
    watcher.stop();
    onChange();
  });
  return () => watcher.stop();
}

// ---------------------------------------------------------------------------
// The deposit
// ---------------------------------------------------------------------------

/**
 * Makes an existing deposit follow this wallet's session key, and lets the channels contract reserve
 * parts of it. Signs up to two transactions, and none if nothing is missing. Without a deposit there
 * is nothing to do yet: `depositAndAuthorize` does it along with the first one.
 */
export async function authorizeSession(ledger: StarcastLedger, wallet: ActiveWallet): Promise<void> {
  const [account, isApproved] = await Promise.all([
    ledger.getBuyer(wallet.address),
    ledger.isModuleApproved(wallet.address),
  ]);
  if (!account) return;
  if (account.signingKeyHex !== wallet.session.publicKeyHex) {
    await ledger.rotateSigningKey(wallet, wallet.session.publicKeyHex);
  }
  if (!isApproved) await ledger.approveModule(wallet);
}

/** Deposits USDC, and makes sure that it can be spent afterwards. */
export async function depositAndAuthorize(
  ledger: StarcastLedger,
  wallet: ActiveWallet,
  stroops: bigint,
  onStep: (step: "depositing" | "approving") => void = () => {},
): Promise<void> {
  const [account, isApproved] = await Promise.all([
    ledger.getBuyer(wallet.address),
    ledger.isModuleApproved(wallet.address),
  ]);
  onStep("depositing");
  // `deposit` itself brings the new key, but only while no channel is open.
  if (account && account.activeChannels > 0 && account.signingKeyHex !== wallet.session.publicKeyHex) {
    await ledger.rotateSigningKey(wallet, wallet.session.publicKeyHex);
  }
  await ledger.deposit(wallet, wallet.session.publicKeyHex, stroops);
  onStep("approving");
  if (!isApproved) await ledger.approveModule(wallet);
}

// ---------------------------------------------------------------------------
// From nothing to a demo wallet that can chat
// ---------------------------------------------------------------------------

export type DemoProvisionStep =
  | "idle"
  | "creating"
  | "friendbot"
  | "trustline"
  | "faucet"
  /** The user has to get USDC by hand. Provisioning goes on from there when it is started again. */
  | "needs_manual_faucet"
  | "depositing"
  | "approving"
  | "ready"
  | "error";

export interface ProvisionOptions {
  store: WalletStore;
  ledger: StarcastLedger;
  directory: Pick<DirectoryClient, "requestTestnetUsdc">;
  config: Pick<StarcastConfig, "friendbotUrl" | "manualFaucetUrl">;
  onStep?: (step: DemoProvisionStep) => void;
  /** Called as soon as there is a wallet, long before it is ready. */
  onWallet?: (wallet: ActiveWallet) => void;
  /** Stops before the next step. A transaction that was sent already stays sent. */
  signal?: AbortSignal;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export type ProvisionResult =
  | { status: "ready"; wallet: ActiveWallet }
  | { status: "needs_manual_faucet"; wallet: ActiveWallet; faucetUrl: string; reason: string };

/** 0.20 USDC, out of the 0.25 that the faucet gives. */
export const DEMO_DEPOSIT_STROOPS = 2_000_000n;
/** 0.05 USDC: a deposit with less than this is as good as none. */
export const DEMO_MIN_DEPOSIT_STROOPS = 500_000n;
const APPEAR_ATTEMPTS = 20;
const APPEAR_POLL_MS = 1_500;

/**
 * Creates or unlocks the demo wallet, funds it with Testnet XLM and USDC, deposits 0.20 USDC and
 * approves the channels contract. Each step looks at the ledger first and does only what is missing, so
 * after an error, or after getting USDC by hand, it can simply be called again.
 */
export async function provisionDemoWallet(options: ProvisionOptions): Promise<ProvisionResult> {
  const { store, ledger, directory, config, signal, onWallet = () => {} } = options;
  const onStep = (step: DemoProvisionStep) => {
    signal?.throwIfAborted();
    options.onStep?.(step);
  };
  const fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const sleep = options.sleep ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));

  onStep("creating");
  const wallet = await store.loadOrCreate();
  signal?.throwIfAborted();
  const { address } = wallet;
  onWallet(wallet);

  /** Horizon shows a payment a moment after it was made. */
  const waitForBalances = async (isThere: (b: Awaited<ReturnType<StarcastLedger["getBalances"]>>) => boolean) => {
    let balances = await ledger.getBalances(address);
    for (let i = 0; i < APPEAR_ATTEMPTS && !isThere(balances); i++) {
      await sleep(APPEAR_POLL_MS);
      signal?.throwIfAborted();
      balances = await ledger.getBalances(address);
    }
    return balances;
  };

  let balances = await ledger.getBalances(address);
  if (!balances.exists) {
    onStep("friendbot");
    // An answer that says no may only mean that another tab was faster, so the ledger decides.
    const response = await fetch(`${config.friendbotUrl}/?addr=${encodeURIComponent(address)}`).catch(() => null);
    balances = response?.ok ? await waitForBalances((b) => b.exists) : await ledger.getBalances(address);
    if (!balances.exists) {
      throw new LedgerError("friendbot_failed", "Friendbot did not fund the new account. Try again in a moment.", true);
    }
  }
  if (balances.usdcStroops === null) {
    onStep("trustline");
    await ledger.addUsdcTrustline(wallet);
    balances = await waitForBalances((b) => b.usdcStroops !== null);
  }

  const account = await ledger.getBuyer(address);
  const deposited = account ? account.availableStroops + account.lockedStroops : 0n;
  if (deposited < DEMO_MIN_DEPOSIT_STROOPS) {
    const hasEnough = (b: typeof balances) => (b.usdcStroops ?? 0n) >= DEMO_DEPOSIT_STROOPS;
    let reason = "";
    if (!hasEnough(balances)) {
      onStep("faucet");
      const outcome = await directory.requestTestnetUsdc(address);
      if (outcome.status === "sent" || outcome.status === "pending") balances = await waitForBalances(hasEnough);
      reason = "message" in outcome ? outcome.message : "The wallet has too little USDC";
    }
    if (!hasEnough(balances)) {
      onStep("needs_manual_faucet");
      return { status: "needs_manual_faucet", wallet, faucetUrl: config.manualFaucetUrl, reason };
    }
    await depositAndAuthorize(ledger, wallet, DEMO_DEPOSIT_STROOPS, onStep);
  } else {
    onStep("approving");
    await authorizeSession(ledger, wallet);
  }
  onStep("ready");
  return { status: "ready", wallet };
}
