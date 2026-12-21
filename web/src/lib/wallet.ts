import { Keypair, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import {
  getAddress as freighterGetAddress,
  getNetwork as freighterGetNetwork,
  isConnected as freighterIsConnected,
  requestAccess as freighterRequestAccess,
  signTransaction as freighterSignTransaction,
} from "@stellar/freighter-api";
import { formatBalanceXlm } from "../config/contracts";
import type { ContractConfig, WalletSigner } from "../types/soroban";

const SESSION_SECRET_STORAGE_KEY = "bitsoroban_testnet_session_secret_v1";
const PROVIDER_DEMO_SECRET_STORAGE_KEY =
  "bitsoroban_testnet_provider_demo_secret_v1";
const VARIAL_VOUCHER_SECRET_STORAGE_KEY =
  "bitsoroban_varial_voucher_session_secret_v1";

export function getOrCreateSessionKeypair(): Keypair {
  try {
    const existing = window.localStorage.getItem(SESSION_SECRET_STORAGE_KEY);
    if (existing) {
      return Keypair.fromSecret(existing);
    }
  } catch {
    // Regenerate cleanly if invalid or inaccessible
  }

  const kp = Keypair.random();
  try {
    window.localStorage.setItem(SESSION_SECRET_STORAGE_KEY, kp.secret());
  } catch {
    // Memory-only fallback
  }
  return kp;
}

export function regenerateSessionKeypair(): Keypair {
  const kp = Keypair.random();
  try {
    window.localStorage.setItem(SESSION_SECRET_STORAGE_KEY, kp.secret());
  } catch {
    // Ignore
  }
  return kp;
}

/**
 * Ephemeral Ed25519 Voucher Keypair bound as `client_ed25519_pk` when a user connects via
 * Varial (Freighter). Lets Varial users authorize `open_channel` ONCE and then stream 100+
 * tokens with zero-popup, zero-gas off-chain Ed25519 vouchers.
 */
export function getOrCreateVarialVoucherKeypair(): Keypair {
  try {
    const existing = window.sessionStorage.getItem(
      VARIAL_VOUCHER_SECRET_STORAGE_KEY,
    );
    if (existing) {
      return Keypair.fromSecret(existing);
    }
  } catch {
    // Regenerate cleanly
  }

  const kp = Keypair.random();
  try {
    window.sessionStorage.setItem(
      VARIAL_VOUCHER_SECRET_STORAGE_KEY,
      kp.secret(),
    );
  } catch {
    // Memory-only fallback
  }
  return kp;
}

export function regenerateVarialVoucherKeypair(): Keypair {
  const kp = Keypair.random();
  try {
    window.sessionStorage.setItem(
      VARIAL_VOUCHER_SECRET_STORAGE_KEY,
      kp.secret(),
    );
  } catch {
    // Ignore
  }
  return kp;
}

/**
 * Ephemeral Testnet Provider Demo Keypair (funded automatically via Friendbot).
 * Enables live end-to-end execution of `open_channel` (buyer), `submit_inference` +
 * `initiate_close` (provider), 6-round Poseidon2 bisection, and `settle_channel`
 * directly from the browser with zero server-held private keys.
 */
export function getOrCreateProviderDemoKeypair(): Keypair {
  try {
    const existing = window.localStorage.getItem(
      PROVIDER_DEMO_SECRET_STORAGE_KEY,
    );
    if (existing) {
      return Keypair.fromSecret(existing);
    }
  } catch {
    // Regenerate cleanly
  }

  const kp = Keypair.random();
  try {
    window.localStorage.setItem(PROVIDER_DEMO_SECRET_STORAGE_KEY, kp.secret());
  } catch {
    // Memory-only fallback
  }
  return kp;
}

export function regenerateProviderDemoKeypair(): Keypair {
  const kp = Keypair.random();
  try {
    window.localStorage.setItem(PROVIDER_DEMO_SECRET_STORAGE_KEY, kp.secret());
  } catch {
    // Ignore
  }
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

export function createSessionSigner(keypair: Keypair): WalletSigner {
  return {
    mode: "session",
    address: keypair.publicKey(),
    signTransactionXdr: async (txXdr: string, networkPassphrase: string) => {
      const tx = TransactionBuilder.fromXDR(txXdr, networkPassphrase);
      tx.sign(keypair);
      return tx.toXDR();
    },
  };
}

export async function detectFreighter(): Promise<boolean> {
  try {
    const res = await freighterIsConnected();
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

  const access = await freighterRequestAccess();
  if (access.error) {
    const msg =
      typeof access.error === "string"
        ? access.error
        : access.error.message || "Varial (Freighter) access rejected";
    throw new Error(msg);
  }

  let address = access.address;
  if (!address) {
    const addrRes = await freighterGetAddress();
    address = addrRes.address;
  }
  if (!address) {
    throw new Error("Varial (Freighter) did not return a Stellar account address.");
  }

  const net = await freighterGetNetwork();
  const network = net.network || "UNKNOWN";
  const networkMatch =
    net.networkPassphrase === expectedPassphrase ||
    network.toUpperCase() === "TESTNET";

  return { address, network, networkMatch };
}

export function createFreighterSigner(address: string): WalletSigner {
  return {
    mode: "freighter",
    address,
    signTransactionXdr: async (txXdr: string, networkPassphrase: string) => {
      const res = await freighterSignTransaction(txXdr, {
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
