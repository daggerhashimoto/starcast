/** What `hooks/services.ts` is for the website. `vite.desktop.config.ts` puts this in its place. */

import { ChannelRecords } from "../lib/channel_records.js";
import { ChatEngine } from "../lib/chat.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import { DirectoryClient } from "../lib/directory.js";
import { StarcastLedger } from "../lib/soroban.js";
import { WalletController } from "../lib/wallet_controller.js";
import { host } from "./host.js";
import { KeychainWallet } from "./keychain.js";

function createServices() {
  const config = STARCAST_CONFIG;
  const directory = new DirectoryClient(config);
  const ledger = new StarcastLedger(config);
  const keychain = new KeychainWallet(host.wallet, config.networkPassphrase);
  return {
    config,
    directory,
    ledger,
    keychain,
    records: new ChannelRecords(),
    wallet: new WalletController({ config, ledger, directory, store: keychain, storage: keychain.progress }),
    chats: new ChatEngine(),
  };
}

let shared: ReturnType<typeof createServices> | undefined;

export function services(): ReturnType<typeof createServices> {
  return (shared ??= createServices());
}
