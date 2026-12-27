/** What `hooks/services.ts` is for the website. `vite.desktop.config.ts` puts this in its place. */

import type { services as website } from "../hooks/services.js";
import { AttachmentError, AttachmentTrays } from "../lib/attachments.js";
import { ChannelRecords } from "../lib/channel_records.js";
import { ChatEngine } from "../lib/chat.js";
import type { ChatHistory, ChatHistoryState } from "../lib/chat_history.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import { DirectoryClient } from "../lib/directory.js";
import { StarcastLedger } from "../lib/soroban.js";
import { WalletController } from "../lib/wallet_controller.js";
import { host } from "./host.js";
import { KeychainWallet } from "./keychain.js";

const KEPT: ChatHistoryState = { isEnabled: true, isSaved: true };

/**
 * The chats stay in the storage of this app as they are, always. A browser shares a profile with other
 * pages and people, so there the website encrypts them with a key in its database. This page has none.
 */
const history: Pick<ChatHistory, "subscribe" | "getSnapshot" | "open" | "onStorage" | "setEnabled"> = {
  subscribe: () => () => {},
  getSnapshot: () => KEPT,
  open: async () => {},
  onStorage: async (key) => key,
  setEnabled: () => {},
};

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
    history,
    chats: new ChatEngine(),
    // Nothing in the app adds a file yet. It has no reader for PDFs either.
    trays: new AttachmentTrays(async () => {
      throw new AttachmentError("invalid", "Starcast can’t read PDFs here.");
    }),
    // The type checker sees the website's services in the hooks. This is what those that the app uses need.
  } satisfies Omit<ReturnType<typeof website>, "history" | "points" | "relay"> & { history: typeof history; keychain: KeychainWallet };
}

let shared: ReturnType<typeof createServices> | undefined;

export function services(): ReturnType<typeof createServices> {
  return (shared ??= createServices());
}
