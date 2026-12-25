/** Keeps channels across restarts: a lost voucher is lost money. */

import { randomBytes } from "node:crypto";
import { chmod, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SignedReceipt, SignedReserveAuth, SignedSpendingAuth } from "@starcast/protocol";

export interface UnpaidReceipt {
  receipt: SignedReceipt;
  /** Its request was encrypted, so the receipt may only be sent encrypted as well. */
  encrypted: boolean;
}

export interface ChannelState {
  channelIdHex: string;
  buyer: string;
  /** Signs this channel's requests and vouchers. */
  buyerPkHex: string;
  reservedStroops: bigint;
  expiryLedger: number;
  /** Everything billed so far, paid or not. */
  cumulativeNusd: bigint;
  /** Number of the last receipt. */
  lastSeq: bigint;
  /** Receipts after `voucher`, lowest number first. */
  unpaid: UnpaidReceipt[];
  /** The highest voucher received. This is what the ledger pays out. */
  voucher: SignedSpendingAuth | null;
  /** ID and Unix time of recent requests, so that none can be replayed. */
  recentRequests: [requestId: string, usedAtUnix: number][];
  lastUsedAt: number;
  /** Takes no more requests and waits to be settled. */
  closing: boolean;
}

export interface ChannelStore {
  load(): Promise<ChannelState[]>;
  save(state: ChannelState): Promise<void>;
  delete(channelIdHex: string): Promise<void>;
  /** Puts away a channel whose voucher was never paid. `load` no longer returns it. */
  archiveRefunded(state: ChannelState): Promise<void>;

  /**
   * Reserves that may be on their way to the ledger. Each is written before its transaction is sent,
   * so that a channel is found again if the node stops before it hears of it.
   */
  loadOpenings(): Promise<SignedReserveAuth[]>;
  saveOpening(reserve: SignedReserveAuth): Promise<void>;
  deleteOpening(channelIdHex: string): Promise<void>;
}

/** For tests and for sellers who accept losing open vouchers on a restart. */
export class MemoryChannelStore implements ChannelStore {
  readonly #channels = new Map<string, string>();
  readonly #openings = new Map<string, string>();

  async load(): Promise<ChannelState[]> {
    return [...this.#channels.values()].map(parseState);
  }

  async save(state: ChannelState): Promise<void> {
    this.#channels.set(state.channelIdHex, formatState(state));
  }

  async delete(channelIdHex: string): Promise<void> {
    this.#channels.delete(channelIdHex);
  }

  async archiveRefunded(state: ChannelState): Promise<void> {
    this.#channels.delete(state.channelIdHex);
  }

  async loadOpenings(): Promise<SignedReserveAuth[]> {
    return [...this.#openings.values()].map(parseOpening);
  }

  async saveOpening(reserve: SignedReserveAuth): Promise<void> {
    this.#openings.set(reserve.channelIdHex, formatOpening(reserve));
  }

  async deleteOpening(channelIdHex: string): Promise<void> {
    this.#openings.delete(channelIdHex);
  }
}

/** One JSON file per channel. Each write goes to a new file that then takes the old one's place. */
export class FileChannelStore implements ChannelStore {
  /** The last write of each channel, so that writes land in order. */
  readonly #writes = new Map<string, Promise<void>>();

  constructor(private readonly directory: string) {}

  async load(): Promise<ChannelState[]> {
    return (await this.#read(/^[0-9a-f]{64}\.json$/)).map(parseState);
  }

  async loadOpenings(): Promise<SignedReserveAuth[]> {
    return (await this.#read(/^[0-9a-f]{64}\.opening\.json$/)).map(parseOpening);
  }

  async #read(pattern: RegExp): Promise<string[]> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    await chmod(this.directory, 0o700);
    const names = (await readdir(this.directory)).filter((name) => pattern.test(name));
    return Promise.all(names.map((name) => readFile(join(this.directory, name), "utf8")));
  }

  saveOpening(reserve: SignedReserveAuth): Promise<void> {
    const text = formatOpening(reserve);
    return this.#inOrder(reserve.channelIdHex, () => this.#write(this.#openingPath(reserve.channelIdHex), text));
  }

  deleteOpening(channelIdHex: string): Promise<void> {
    return this.#inOrder(channelIdHex, () => rm(this.#openingPath(channelIdHex), { force: true }));
  }

  save(state: ChannelState): Promise<void> {
    const text = formatState(state);
    return this.#inOrder(state.channelIdHex, () => this.#write(this.#path(state.channelIdHex), text));
  }

  delete(channelIdHex: string): Promise<void> {
    return this.#inOrder(channelIdHex, () => rm(this.#path(channelIdHex), { force: true }));
  }

  /** Keeps the voucher as `<id>.refunded.json`, a name that no open channel has. */
  archiveRefunded(state: ChannelState): Promise<void> {
    const text = formatState(state);
    const path = this.#path(state.channelIdHex);
    return this.#inOrder(state.channelIdHex, async () => {
      await this.#write(path.replace(/\.json$/, ".refunded.json"), text);
      await rm(path, { force: true });
    });
  }

  #path(channelIdHex: string): string {
    return join(this.directory, `${channelIdHex}.json`);
  }

  /** A file of its own, which an older node leaves alone. */
  #openingPath(channelIdHex: string): string {
    return join(this.directory, `${channelIdHex}.opening.json`);
  }

  #inOrder(channelIdHex: string, write: () => Promise<void>): Promise<void> {
    const previous = this.#writes.get(channelIdHex) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(write);
    this.#writes.set(channelIdHex, next);
    const forget = () => {
      if (this.#writes.get(channelIdHex) === next) this.#writes.delete(channelIdHex);
    };
    next.then(forget, forget);
    return next;
  }

  async #write(path: string, text: string): Promise<void> {
    const temporary = `${path}.${randomBytes(6).toString("hex")}.tmp`;
    const file = await open(temporary, "wx", 0o600);
    try {
      await file.writeFile(text);
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  }
}

function formatOpening(reserve: SignedReserveAuth): string {
  return JSON.stringify({
    status: "opening",
    reserve: {
      ...reserve,
      maxAmountStroops: reserve.maxAmountStroops.toString(),
      reserveNonce: reserve.reserveNonce.toString(),
    },
  });
}

function parseOpening(text: string): SignedReserveAuth {
  const { reserve } = JSON.parse(text);
  return {
    ...reserve,
    maxAmountStroops: BigInt(reserve.maxAmountStroops),
    reserveNonce: BigInt(reserve.reserveNonce),
  };
}

function formatState(state: ChannelState): string {
  const { voucher } = state;
  return JSON.stringify({
    ...state,
    reservedStroops: state.reservedStroops.toString(),
    cumulativeNusd: state.cumulativeNusd.toString(),
    lastSeq: state.lastSeq.toString(),
    voucher: voucher && {
      ...voucher,
      seq: voucher.seq.toString(),
      cumulativeAmountStroops: voucher.cumulativeAmountStroops.toString(),
    },
  });
}

function parseState(text: string): ChannelState {
  const raw = JSON.parse(text);
  return {
    ...raw,
    reservedStroops: BigInt(raw.reservedStroops),
    cumulativeNusd: BigInt(raw.cumulativeNusd),
    lastSeq: BigInt(raw.lastSeq),
    // Older files hold bare receipts, which do not say how their request came. They count as plain, so
    // that a buyer without encryption can still pay them.
    unpaid: raw.unpaid.map((entry: SignedReceipt | UnpaidReceipt) =>
      "receipt" in entry ? entry : { receipt: entry, encrypted: false },
    ),
    voucher: raw.voucher && {
      ...raw.voucher,
      seq: BigInt(raw.voucher.seq),
      cumulativeAmountStroops: BigInt(raw.voucher.cumulativeAmountStroops),
    },
  };
}
