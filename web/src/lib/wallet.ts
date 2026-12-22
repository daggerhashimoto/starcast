import type { Keypair } from "@stellar/stellar-sdk";
import { DEFAULT_NETWORK_PASSPHRASE, formatBalanceXlm } from "../config/contracts";
import type { ContractConfig, WalletSigner } from "../types/soroban";
import { loadFreighterApi, loadStellarSdk } from "./stellarSdk";

const SESSION_SECRET_STORAGE_KEY = "bitsoroban_testnet_session_secret_v1";
const PROVIDER_DEMO_SECRET_STORAGE_KEY =
  "bitsoroban_testnet_provider_demo_secret_v1";
const VARIAL_VOUCHER_SECRET_STORAGE_KEY =
  "bitsoroban_varial_voucher_session_secret_v1";

const KEY_DB_NAME = "starcast.keys";
const KEY_STORE_NAME = "keys";
const WRAP_KEY_ID = "wrap";
const ENC_PREFIX = "enc.v1.";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

let memorySessionKeypair: Keypair | null = null;
let memoryProviderKeypair: Keypair | null = null;
let memoryVarialVoucherKeypair: Keypair | null = null;

function bytesToBase64(data: Uint8Array): string {
  let out = "";
  for (let i = 0; i < data.length; i += 16384) {
    out += String.fromCharCode(...data.subarray(i, i + 16384));
  }
  return btoa(out);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function getOrCreateWrapKey(): Promise<CryptoKey> {
  if (typeof indexedDB === "undefined" || !globalThis.crypto?.subtle) {
    throw new Error("Encrypted browser key storage unavailable.");
  }
  const open = indexedDB.open(KEY_DB_NAME, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(KEY_STORE_NAME)) {
      open.result.createObjectStore(KEY_STORE_NAME);
    }
  };
  const db = await idbRequest(open);
  try {
    const candidate = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    const store = db.transaction(KEY_STORE_NAME, "readwrite").objectStore(KEY_STORE_NAME);
    const existing = await idbRequest<CryptoKey | undefined>(store.get(WRAP_KEY_ID));
    if (existing) return existing;
    await idbRequest(store.add(candidate, WRAP_KEY_ID));
    return candidate;
  } finally {
    db.close();
  }
}

async function sealSecret(secret: string, scope: string, wrapKey: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: textEncoder.encode(scope) },
    wrapKey,
    textEncoder.encode(secret),
  );
  return `${ENC_PREFIX}${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(cipher))}`;
}

async function unsealSecret(blob: string, scope: string, wrapKey: CryptoKey): Promise<string> {
  if (!blob.startsWith(ENC_PREFIX)) {
    throw new Error("Not an encrypted key payload");
  }
  const body = blob.slice(ENC_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0) throw new Error("Malformed encrypted key payload");
  const iv = base64ToBytes(body.slice(0, dot));
  const data = base64ToBytes(body.slice(dot + 1));
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: textEncoder.encode(scope) },
    wrapKey,
    data,
  );
  return textDecoder.decode(plain);
}

async function loadOrCreateEncryptedKeypair(storageKey: string): Promise<Keypair> {
  const { Keypair } = await loadStellarSdk();
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(storageKey);
  } catch {
    raw = null;
  }

  let wrapKey: CryptoKey | null = null;
  try {
    wrapKey = await getOrCreateWrapKey();
  } catch {
    wrapKey = null;
  }

  if (raw && wrapKey) {
    if (raw.startsWith(ENC_PREFIX)) {
      try {
        const secret = await unsealSecret(raw, storageKey, wrapKey);
        return Keypair.fromSecret(secret);
      } catch {
        // Key/ciphertext mismatch or corruption — rotate cleanly below.
      }
    } else {
      // One-time migration from legacy plaintext S... seed -> encrypted ciphertext.
      try {
        const migrated = Keypair.fromSecret(raw);
        const sealed = await sealSecret(migrated.secret(), storageKey, wrapKey);
        try {
          window.localStorage.setItem(storageKey, sealed);
        } catch {
          // Ignore storage quota errors
        }
        return migrated;
      } catch {
        // Invalid legacy value — regenerate below.
      }
    }
  }

  const fresh = Keypair.random();
  if (wrapKey) {
    try {
      const sealed = await sealSecret(fresh.secret(), storageKey, wrapKey);
      window.localStorage.setItem(storageKey, sealed);
    } catch {
      // Memory-only fallback; never write raw secrets to Web Storage.
    }
  }
  return fresh;
}

async function rotateEncryptedKeypair(storageKey: string): Promise<Keypair> {
  const { Keypair } = await loadStellarSdk();
  const fresh = Keypair.random();
  try {
    const wrapKey = await getOrCreateWrapKey();
    const sealed = await sealSecret(fresh.secret(), storageKey, wrapKey);
    window.localStorage.setItem(storageKey, sealed);
  } catch {
    try {
      window.localStorage.removeItem(storageKey);
    } catch {
      // Ignore
    }
  }
  return fresh;
}

/**
 * Initializes the browser session and demo provider keypairs using a non-extractable
 * WebCrypto AES-GCM wrapping key in IndexedDB (never storing raw `S...` seeds in Web Storage).
 * Also purges any legacy plaintext Freighter voucher secret from `sessionStorage`.
 */
export async function initBrowserKeypairs(): Promise<{
  session: Keypair;
  provider: Keypair;
  voucher: Keypair;
}> {
  try {
    window.sessionStorage.removeItem(VARIAL_VOUCHER_SECRET_STORAGE_KEY);
  } catch {
    // Ignore restricted storage modes
  }
  const [{ Keypair }, [session, provider]] = await Promise.all([
    loadStellarSdk(),
    Promise.all([
      loadOrCreateEncryptedKeypair(SESSION_SECRET_STORAGE_KEY),
      loadOrCreateEncryptedKeypair(PROVIDER_DEMO_SECRET_STORAGE_KEY),
    ]),
  ]);
  memorySessionKeypair = session;
  memoryProviderKeypair = provider;
  if (!memoryVarialVoucherKeypair) {
    memoryVarialVoucherKeypair = Keypair.random();
  }
  const voucher = memoryVarialVoucherKeypair;
  return { session, provider, voucher };
}

export function getOrCreateSessionKeypair(): Keypair {
  if (!memorySessionKeypair) {
    throw new Error("Session keypair requested before initBrowserKeypairs() completed.");
  }
  return memorySessionKeypair;
}

export async function rotateSessionKeypair(): Promise<Keypair> {
  const kp = await rotateEncryptedKeypair(SESSION_SECRET_STORAGE_KEY);
  memorySessionKeypair = kp;
  return kp;
}

/**
 * Ephemeral Ed25519 Voucher Keypair bound as `client_ed25519_pk` when a user connects via
 * Varial (Freighter). Held strictly in JS memory (never written to sessionStorage/localStorage)
 * so XSS/tab-duplication cannot exfiltrate or clone Freighter voucher signing material.
 */
export function getOrCreateVarialVoucherKeypair(): Keypair {
  if (!memoryVarialVoucherKeypair) {
    throw new Error("Voucher keypair requested before initBrowserKeypairs() completed.");
  }
  return memoryVarialVoucherKeypair;
}

export async function regenerateVarialVoucherKeypair(): Promise<Keypair> {
  const { Keypair } = await loadStellarSdk();
  memoryVarialVoucherKeypair = Keypair.random();
  return memoryVarialVoucherKeypair;
}

/**
 * Ephemeral Testnet Provider Demo Keypair (funded automatically via Friendbot).
 * Enables live end-to-end execution of `open_channel` (buyer), `submit_inference` +
 * `initiate_close` (provider), 5/6-round Poseidon2 bisection, and `settle_channel`
 * directly from the browser with zero server-held private keys.
 */
export function getOrCreateProviderDemoKeypair(): Keypair {
  if (!memoryProviderKeypair) {
    throw new Error("Provider demo keypair requested before initBrowserKeypairs() completed.");
  }
  return memoryProviderKeypair;
}

export async function regenerateProviderDemoKeypair(): Promise<Keypair> {
  const kp = await rotateEncryptedKeypair(PROVIDER_DEMO_SECRET_STORAGE_KEY);
  memoryProviderKeypair = kp;
  return kp;
}

export interface BalanceQueryResult {
  funded: boolean;
  balanceStroops: bigint | null;
  balanceXlm: string | null;
}

export async function fetchAccountBalance(
  address: string,
  rpcUrl: string,
): Promise<BalanceQueryResult> {
  const { rpc } = await loadStellarSdk();
  const server = new rpc.Server(rpcUrl);
  try {
    const entry = await server.getAccountEntry(address);
    const stroops = BigInt(entry.balance.toString());
    return {
      funded: true,
      balanceStroops: stroops,
      balanceXlm: formatBalanceXlm(stroops),
    };
  } catch {
    return {
      funded: false,
      balanceStroops: null,
      balanceXlm: null,
    };
  }
}

export async function fundWithFriendbot(
  address: string,
  config: ContractConfig,
): Promise<BalanceQueryResult> {
  const url = `${config.friendbotUrl}?addr=${encodeURIComponent(address)}`;
  const res = await fetch(url, { method: "GET" });

  if (!res.ok) {
    let detail = "";
    try {
      const body = (await res.json()) as { detail?: string; title?: string };
      detail = body.detail ?? body.title ?? "";
    } catch {
      detail = await res.text().catch(() => "");
    }

    const alreadyFunded =
      detail.toLowerCase().includes("already exist") ||
      detail.toLowerCase().includes("createaccountalreadyexist");
    if (!alreadyFunded) {
      throw new Error(
        `Friendbot request failed (${res.status}): ${detail || "Testnet faucet temporarily unavailable"}`,
      );
    }
  }

  // Brief retry loop because Soroban RPC ledger view may trail Friendbot by 1-2s
  for (let attempt = 0; attempt < 5; attempt++) {
    const bal = await fetchAccountBalance(address, config.rpcUrl);
    if (bal.funded) return bal;
    await new Promise((r) => setTimeout(r, 900));
  }

  return fetchAccountBalance(address, config.rpcUrl);
}

/**
 * The wallet's payment-token (USDC) balance in units of 1e-7, read from its trustline.
 * Null when the account has no trustline (or does not exist yet). RPC failures throw.
 */
export async function fetchPaymentBalance(
  address: string,
  config: ContractConfig,
): Promise<bigint | null> {
  const { rpc, xdr, Asset, Keypair } = await loadStellarSdk();
  const asset = new Asset(config.assetCode, config.assetIssuer);
  const key = xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({
      accountId: Keypair.fromPublicKey(address).xdrAccountId(),
      asset: asset.toTrustLineXDRObject(),
    }),
  );
  const res = await new rpc.Server(config.rpcUrl).getLedgerEntries(key);
  const entry = res.entries[0];
  if (!entry) return null;
  // SDK 17 XDR objects expose fields as properties, not methods.
  const val = entry.val;
  if (val.type !== "trustline") throw new Error(`Unexpected ledger entry ${val.type} for a trustline.`);
  return BigInt(val.trustLine.balance);
}

/** The account as a transaction source (current sequence number). */
export async function loadSourceAccount(address: string, config: ContractConfig) {
  const { rpc } = await loadStellarSdk();
  return new rpc.Server(config.rpcUrl).getAccount(address);
}

/** Why a classic transaction failed, e.g. `txFailed: pathPaymentStrictReceiveOverSendmax`. */
export function describeTransactionResult(result: import("@stellar/stellar-sdk").xdr.TransactionResult): string {
  const r = result.result;
  if (r.type !== "txFailed") return r.type;
  const ops = r.results.map((op) => {
    if (op.type !== "opInner") return op.type;
    const tr = op.tr;
    if (tr.type === "changeTrust") return tr.changeTrustResult.type;
    if (tr.type === "pathPaymentStrictReceive") return tr.pathPaymentStrictReceiveResult.type;
    return tr.type;
  });
  return `txFailed: ${ops.join(", ")}`;
}

/** Submit a signed classic transaction and wait for it. Returns its hash. */
export async function submitClassicTransaction(
  signedXdr: string,
  config: ContractConfig,
  label: string,
): Promise<string> {
  const { rpc, TransactionBuilder } = await loadStellarSdk();
  const server = new rpc.Server(config.rpcUrl);
  const tx = TransactionBuilder.fromXDR(signedXdr, config.networkPassphrase);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR" || sent.status === "TRY_AGAIN_LATER") {
    const why = sent.errorResult ? describeTransactionResult(sent.errorResult) : sent.status;
    throw new Error(`${label} was rejected (${why}). Nothing was sent.`);
  }
  for (let attempt = 0; attempt < 45; attempt++) {
    const got = await server.getTransaction(sent.hash);
    if (got.status === "SUCCESS") return sent.hash;
    if (got.status === "FAILED") {
      throw new Error(`${label} failed (${describeTransactionResult(got.resultXdr)}). Tx ${sent.hash}.`);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${label} is still pending (tx ${sent.hash}). Refresh your balance before retrying.`);
}

export function createSessionSigner(keypair: Keypair): WalletSigner {
  return {
    mode: "session",
    address: keypair.publicKey(),
    signTransactionXdr: async (txXdr: string, networkPassphrase: string) => {
      if (networkPassphrase !== DEFAULT_NETWORK_PASSPHRASE) {
        throw new Error("Refusing to sign with browser session key outside Stellar Testnet.");
      }
      const { TransactionBuilder } = await loadStellarSdk();
      const tx = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

export async function verifyFreighterStatus(
  expectedAddress: string,
  expectedPassphrase: string,
): Promise<{
  connected: boolean;
  addressMatch: boolean;
  networkMatch: boolean;
  network: string | null;
}> {
  const connected = await detectFreighter();
  if (!connected) {
    return { connected: false, addressMatch: false, networkMatch: false, network: null };
  }
  try {
    const freighter = await loadFreighterApi();
    const [addrRes, net] = await Promise.all([freighter.getAddress(), freighter.getNetwork()]);
    const network = net.network || null;
    const networkMatch = net.networkPassphrase === expectedPassphrase;
    const addressMatch = Boolean(addrRes.address && addrRes.address === expectedAddress);
    return { connected: true, addressMatch, networkMatch, network };
  } catch {
    return { connected: true, addressMatch: false, networkMatch: false, network: null };
  }
}

export async function detectFreighter(): Promise<boolean> {
  try {
    const freighter = await loadFreighterApi();
    const res = await freighter.isConnected();
    return Boolean(res?.isConnected && !res?.error);
  } catch {
    return false;
  }
}

export async function connectFreighter(expectedPassphrase: string): Promise<{
  address: string;
  network: string;
  networkMatch: boolean;
}> {
  const connected = await detectFreighter();
  if (!connected) {
    throw new Error(
      "Varial (Freighter) browser extension not detected. Install Varial or use the 1-Click Session Wallet (Friendbot).",
    );
  }

  const freighter = await loadFreighterApi();
  const access = await freighter.requestAccess();
  if (access.error) {
    const msg =
      typeof access.error === "string"
        ? access.error
        : access.error.message || "Varial (Freighter) access rejected";
    throw new Error(msg);
  }

  let address = access.address;
  if (!address) {
    const addrRes = await freighter.getAddress();
    address = addrRes.address;
  }
  if (!address) {
    throw new Error("Varial (Freighter) did not return a Stellar account address.");
  }

  const net = await freighter.getNetwork();
  const network = net.network || "UNKNOWN";
  const networkMatch = net.networkPassphrase === expectedPassphrase;

  return { address, network, networkMatch };
}

export function createFreighterSigner(address: string): WalletSigner {
  return {
    mode: "freighter",
    address,
    signTransactionXdr: async (txXdr: string, networkPassphrase: string) => {
      const freighter = await loadFreighterApi();
      const res = await freighter.signTransaction(txXdr, {
        networkPassphrase,
        address,
      });
      if (res.error) {
        const msg =
          typeof res.error === "string"
            ? res.error
            : res.error.message ||
              "Varial (Freighter) rejected transaction signature";
        throw new Error(msg);
      }
      if (!res.signedTxXdr) {
        throw new Error(
          "Varial (Freighter) returned an empty signed transaction XDR.",
        );
      }
      return res.signedTxXdr;
    },
  };
}
