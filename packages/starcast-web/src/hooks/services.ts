/** The one instance of each service that all hooks share. Made on first use, and none of them starts anything. */

import { ChannelRecords } from "../lib/channel_records.js";
import { ChatEngine } from "../lib/chat.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import { DirectoryClient } from "../lib/directory.js";
import { PointsClient } from "../lib/points.js";
import { StarcastLedger } from "../lib/soroban.js";
import { DemoWalletStore } from "../lib/wallet.js";
import { WalletController } from "../lib/wallet_controller.js";

function createServices() {
  const config = STARCAST_CONFIG;
  const directory = new DirectoryClient(config);
  const ledger = new StarcastLedger(config);
  return {
    config,
    directory,
    ledger,
    points: new PointsClient(config),
    records: new ChannelRecords(),
    wallet: new WalletController({ config, ledger, directory, store: new DemoWalletStore() }),
    chats: new ChatEngine(),
  };
}

let shared: ReturnType<typeof createServices> | undefined;

export function services(): ReturnType<typeof createServices> {
  return (shared ??= createServices());
}
