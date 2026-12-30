/** What the shopper has spent and locked, so that no seller can use up the deposit of the probes. */

import {
  MAX_I128,
  MAX_U32,
  readAddress,
  readArray,
  readDecimal,
  readHex,
  readInteger,
  readRecord,
  readString,
} from "@starcast/protocol";

/** A channel whose reserve is not known to be free again. */
export interface ProbeChannel {
  channelIdHex: string;
  sellerId: string;
  /** The shopper identity that pays. */
  buyer: string;
  reserveStroops: bigint;
  /** The most the seller can still be paid: the last voucher, or the whole reserve if that is not known. */
  owedStroops: bigint;
  /** The seller can open the channel up to this ledger. */
  deadlineLedger: number;
}

const DAY_MS = 24 * 60 * 60_000;

export class ProbeFunds {
  readonly #channels = new Map<string, ProbeChannel>();
  /** What sellers were paid on `#day`, by seller. */
  readonly #spent = new Map<string, bigint>();
  #day = 0;

  constructor(
    private readonly limits: { perSeller: bigint; total: bigint },
    private readonly now: () => number,
  ) {}

  /** Every channel that may still hold money. */
  get channels(): ProbeChannel[] {
    return [...this.#channels.values()];
  }

  /**
   * Whose daily limit another reserve would break. A locked reserve counts in full until the ledger
   * shows what became of it, and after that only what was paid.
   */
  exhausted(sellerId: string, reserveStroops: bigint): "seller" | "total" | null {
    this.#startDay();
    let seller = (this.#spent.get(sellerId) ?? 0n) + reserveStroops;
    let total = [...this.#spent.values()].reduce((sum, spent) => sum + spent, reserveStroops);
    for (const channel of this.#channels.values()) {
      total += channel.reserveStroops;
      if (channel.sellerId === sellerId) seller += channel.reserveStroops;
    }
    if (seller > this.limits.perSeller) return "seller";
    return total > this.limits.total ? "total" : null;
  }

  lock(channel: ProbeChannel): void {
    this.#channels.set(channel.channelIdHex, channel);
  }

  /** The channel is closed, or can no longer be opened. */
  release(channel: ProbeChannel, spentStroops: bigint): void {
    if (!this.#channels.delete(channel.channelIdHex) || spentStroops === 0n) return;
    this.#startDay();
    this.#spent.set(channel.sellerId, (this.#spent.get(channel.sellerId) ?? 0n) + spentStroops);
  }

  #startDay(): void {
    const today = Math.floor(this.now() / DAY_MS);
    if (today === this.#day) return;
    this.#day = today;
    this.#spent.clear();
  }

  state(): unknown {
    return {
      day: this.#day,
      spent: [...this.#spent].map(([seller_id, stroops]) => ({ seller_id, stroops: stroops.toString() })),
      channels: this.channels.map((channel) => ({
        ...channel,
        reserveStroops: channel.reserveStroops.toString(),
        owedStroops: channel.owedStroops.toString(),
      })),
    };
  }

  restore(state: unknown): void {
    const raw = readRecord(state, "shopper");
    this.#day = readInteger(raw.day, "shopper.day");
    for (const value of readArray(raw.spent, "shopper.spent", 1_000_000)) {
      const spent = readRecord(value, "shopper.spent");
      const sellerId = readHex(spent.seller_id, "shopper.spent.seller_id", 32);
      if (this.#spent.has(sellerId)) throw new Error("Duplicate seller daily spend");
      this.#spent.set(sellerId, readDecimal(spent.stroops, "shopper.spent.stroops", MAX_I128));
    }
    for (const [i, value] of readArray(raw.channels, "shopper.channels", 1_000_000).entries()) {
      const label = `shopper.channels[${i}]`;
      const channel = readRecord(value, label);
      const channelIdHex = readHex(channel.channelIdHex, `${label}.channelIdHex`, 32);
      const reserveStroops = readDecimal(channel.reserveStroops, `${label}.reserveStroops`, MAX_I128);
      if (!reserveStroops || this.#channels.has(channelIdHex)) throw new Error("Invalid or duplicate shopper lock");
      this.lock({
        channelIdHex,
        sellerId: readHex(channel.sellerId, `${label}.sellerId`, 32),
        buyer: readAddress(channel.buyer, `${label}.buyer`),
        reserveStroops,
        owedStroops: readDecimal(channel.owedStroops, `${label}.owedStroops`, reserveStroops),
        deadlineLedger: readInteger(channel.deadlineLedger, `${label}.deadlineLedger`, 0, MAX_U32),
      });
    }
  }
}

export interface ProbeAccounting {
  channel_id: string;
  seller_id: string;
  service_id: string;
  started_at_unix: number;
  attempts: number;
  successful_requests: number;
  /** The last checked voucher. Never present this as money known to have settled. */
  owed_stroops: string | null;
}

export const PROBE_RETENTION = 10_000;

export function readProbeAccounting(value: unknown): ProbeAccounting[] {
  return readArray(value, "probe accounting", PROBE_RETENTION).map((item) => {
    const row = readRecord(item, "probe");
    const attempts = readInteger(row.attempts, "probe.attempts", 0, 3);
    return {
      channel_id: readHex(row.channel_id, "channel_id", 32),
      seller_id: readHex(row.seller_id, "seller_id", 32),
      service_id: readString(row.service_id, "service_id", 128),
      started_at_unix: readInteger(row.started_at_unix, "started_at_unix"),
      attempts,
      successful_requests: readInteger(row.successful_requests, "successful_requests", 0, attempts),
      owed_stroops: row.owed_stroops === null ? null : readDecimal(row.owed_stroops, "owed_stroops", MAX_I128).toString(),
    };
  });
}
