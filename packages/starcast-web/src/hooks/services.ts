/** The one instance of each service that all hooks share. Made on first use, and none of them starts anything. */

import { AttachmentTrays } from "../lib/attachments.js";
import { ActivityJournal } from "../lib/activity.js";
import { ChannelRecords } from "../lib/channel_records.js";
import { ChatEngine } from "../lib/chat.js";
import { ChatHistory } from "../lib/chat_history.js";
import { STARCAST_CONFIG } from "../lib/config.js";
import { DirectoryClient } from "../lib/directory.js";
import { FreeRelay } from "../lib/free_relay.js";
import { ActivityIndex } from "../lib/lifecycle.js";
import { PointsClient } from "../lib/points.js";
import { StarcastLedger } from "../lib/soroban.js";
import { browserStorage } from "../lib/storage.js";
import { confirmTemporaryTransfer } from "../lib/transfers.js";
import { DemoWalletStore } from "../lib/wallet.js";
import { WalletController } from "../lib/wallet_controller.js";

function createServices() {
  const config = STARCAST_CONFIG;
  const directory = new DirectoryClient(config);
  const ledger = new StarcastLedger(config, { transferStorage: browserStorage, confirmTemporaryTransfer });
  const history = new ChatHistory();
  return {
    config,
    directory,
    ledger,
    points: new PointsClient(config),
    index: new ActivityIndex(config),
    records: new ChannelRecords(),
    wallet: new WalletController({ config, ledger, directory, store: new DemoWalletStore() }),
    history,
    activity: new ActivityJournal(history),
    chats: new ChatEngine({ storage: history }),
    relay: new FreeRelay(config),
    // PDF.js comes with the first PDF.
    trays: new AttachmentTrays(async (...file) => (await import("../lib/pdfExtract.js")).extractPdfText(...file)),
  };
}

let shared: ReturnType<typeof createServices> | undefined;

export function services(): ReturnType<typeof createServices> {
  return (shared ??= createServices());
}
