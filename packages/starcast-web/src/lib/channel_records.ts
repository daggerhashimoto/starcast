/**
 * Which channels this browser has opened, so that their money can be found again after the page was
 * loaded anew. It holds public facts only: IDs and addresses that are on the ledger anyway, no keys,
 * no signatures and no amounts.
 */

import { type KeyValueStorage, browserStorage } from "./storage.js";
import { readAddress } from "./strkey.js";
import { readHex, readInteger, readRecord } from "./validate.js";

export interface OpenedChannel {
  channelIdHex: string;
  buyer: string;
  /** Public half of the key that the channel was opened with. */
  signingKeyHex: string;
  sellerPk: string;
  sellerAddress: string;
  /** Without a channel on the ledger by then, there will never be one. */
  deadlineLedger: number;
  createdAtUnix: number;
}

const PREFIX = "starcast.v2.channel.";

export class ChannelRecords {
  constructor(private readonly storage: KeyValueStorage = browserStorage) {}

  /** Oldest first. */
  list(buyer: string): OpenedChannel[] {
    try {
      return this.storage
        .keys(PREFIX)
        .flatMap((key) => readOpened(this.storage.getItem(key)))
        .filter((record) => record.buyer === buyer)
        .sort((a, b) => a.createdAtUnix - b.createdAtUnix);
    } catch {
      return [];
    }
  }

  add(record: OpenedChannel): void {
    try {
      this.storage.setItem(PREFIX + record.channelIdHex, JSON.stringify(record));
    } catch {
      // The ledger still knows the channel, and its seller settles it once it is idle.
    }
  }

  remove(channelIdHex: string): void {
    try {
      this.storage.removeItem(PREFIX + channelIdHex);
    } catch {
      // The next settling finds out from the ledger that it is closed.
    }
  }
}

function readOpened(stored: string | null): OpenedChannel[] {
  try {
    const raw = readRecord(JSON.parse(stored ?? "null"), "channel");
    return [
      {
        channelIdHex: readHex(raw.channelIdHex, "channelIdHex", 32),
        buyer: readAddress(raw.buyer, "buyer"),
        signingKeyHex: readHex(raw.signingKeyHex, "signingKeyHex", 32),
        sellerPk: readHex(raw.sellerPk, "sellerPk", 32),
        sellerAddress: readAddress(raw.sellerAddress, "sellerAddress"),
        deadlineLedger: readInteger(raw.deadlineLedger, "deadlineLedger"),
        createdAtUnix: readInteger(raw.createdAtUnix, "createdAtUnix"),
      },
    ];
  } catch {
    return [];
  }
}
