/** The wallet a command pays from: the one it was given, or the saved Testnet wallet. */

import crypto from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_DEFAULTS } from "./config.js";
import { type SavedWallet, claimSavedWallet } from "./state.js";
import { type SorobanClient, fundWithFriendbot, resolveOrCreateWallet } from "./stellar.js";

/** Use the given wallet, or lock the saved Testnet wallet, creating and funding it on first use. */
export async function openClientWallet(
  walletSecret: string | undefined,
  client: Pick<SorobanClient, "config">,
  log: (line: string) => void,
  onWalletLocked: (release: () => void) => void,
): Promise<{ keypair: Keypair; saved: SavedWallet | null }> {
  if (walletSecret) {
    const { keypair } = await resolveOrCreateWallet(walletSecret);
    log(`Client wallet ready: ${keypair.publicKey()} (provided)`);
    return { keypair, saved: null };
  }
  if (client.config.networkPassphrase !== TESTNET_DEFAULTS.networkPassphrase) {
    throw new Error(
      "Auto-created Testnet wallet and Friendbot funding are only available on Stellar Testnet. Pass --wallet (or STARCAST_WALLET_SECRET) for custom/Mainnet networks.",
    );
  }
  const saved = await claimSavedWallet(crypto.randomUUID(), () => Keypair.random().secret());
  onWalletLocked(saved.release);
  const keypair = Keypair.fromSecret(saved.secret);
  if (saved.created) {
    await fundWithFriendbot(keypair.publicKey(), client.config.friendbotUrl);
  }
  log(
    `Client wallet ready: ${keypair.publicKey()} (${saved.created ? "new Testnet wallet, funded by Friendbot and saved to" : "reused saved wallet in"} ${saved.filePath})`,
  );
  return { keypair, saved };
}
