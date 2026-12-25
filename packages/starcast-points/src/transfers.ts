/** Where the audit learns which wallets sent USDC to each other. */

import {
  HttpStatusError,
  fetchJson,
  readArray,
  readRecord,
  readServiceUrl,
  readString,
  readTime,
  type JsonRecord,
} from "./json.js";
import type { UsdcTransfer } from "./types.js";

export interface TransferGraph {
  transfers: UsdcTransfer[];
  /** Addresses whose own history the source cannot list. Others may still name them. */
  unreadable: string[];
}

export interface TransferGraphSource {
  /**
   * Every USDC transfer from or to one of `addresses`, both times included. Must throw rather than
   * leave something out, because a missing transfer looks like an honest pair.
   */
  getRecentUsdcTransfers(
    addresses: readonly string[],
    startUnix: number,
    endUnix: number,
  ): Promise<TransferGraph>;
}

export class MemoryTransferGraphSource implements TransferGraphSource {
  constructor(readonly transfers: UsdcTransfer[] = []) {}

  async getRecentUsdcTransfers(
    addresses: readonly string[],
    startUnix: number,
    endUnix: number,
  ): Promise<TransferGraph> {
    const wanted = new Set(addresses);
    return {
      transfers: this.transfers.filter(
        ({ from, to, timestampUnix }) =>
          (wanted.has(from) || wanted.has(to)) && timestampUnix >= startUnix && timestampUnix <= endUnix,
      ),
      unreadable: [],
    };
  }
}

export interface HorizonOptions {
  horizonUrl: string;
  /** The classic asset behind the USDC contract. */
  usdc: { code: string; issuer: string };
  /** For each request. */
  timeoutMs?: number;
  /** Pages of 200 payments to read per account before giving up on the audit. */
  maxPagesPerAccount?: number;
  concurrency?: number;
  /** Tries per request, when Horizon is busy or unreachable. */
  attempts?: number;
  /** Wait before the second try. It doubles each time, unless Horizon names a time. */
  retryDelayMs?: number;
}

/** Horizon's upper limit. */
const PAGE_SIZE = 200;
const MAX_RETRY_DELAY_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Reads `/accounts/:id/payments`, which lists classic payments and transfers made by contracts.
 *
 * It does not see claimable balances or other assets, and Horizon keeps no such list for contract
 * wallets (`C...`). Those come back as `unreadable`.
 */
export class HorizonTransferGraphSource implements TransferGraphSource {
  readonly #options: Required<HorizonOptions>;

  constructor(options: HorizonOptions) {
    this.#options = {
      timeoutMs: 10_000,
      maxPagesPerAccount: 200,
      concurrency: 4,
      attempts: 4,
      retryDelayMs: 1_000,
      ...options,
      horizonUrl: readServiceUrl(options.horizonUrl, "Horizon URL"),
    };
  }

  async getRecentUsdcTransfers(
    addresses: readonly string[],
    startUnix: number,
    endUnix: number,
  ): Promise<TransferGraph> {
    const accounts = addresses.filter((address) => address.startsWith("G"));
    const transfers: UsdcTransfer[] = [];
    let next = 0;
    const worker = async () => {
      while (next < accounts.length) {
        const account = accounts[next++]!;
        try {
          for (const transfer of await this.#readAccount(account, startUnix, endUnix)) transfers.push(transfer);
        } catch (err) {
          // The audit fails, so the other workers need not go on.
          next = accounts.length;
          throw err;
        }
      }
    };
    await Promise.all(Array.from({ length: this.#options.concurrency }, worker));
    return { transfers, unreadable: addresses.filter((address) => !address.startsWith("G")) };
  }

  /** Newest first, until a payment is older than the window. */
  async #readAccount(account: string, startUnix: number, endUnix: number): Promise<UsdcTransfer[]> {
    const { horizonUrl, maxPagesPerAccount } = this.#options;
    const found: UsdcTransfer[] = [];
    let cursor = "";
    for (let page = 0; page < maxPagesPerAccount; page++) {
      const query = `order=desc&limit=${PAGE_SIZE}${cursor && `&cursor=${encodeURIComponent(cursor)}`}`;
      const body = await this.#fetch(`${horizonUrl}/accounts/${account}/payments?${query}`);
      if (body === null) return found;
      const embedded = readRecord(readRecord(body, "Horizon reply")._embedded, "Horizon reply._embedded");
      const records = readArray(embedded.records, "Horizon records").map((r) => readRecord(r, "payment"));
      for (const record of records) {
        const timestampUnix = readTime(record.created_at, "payment.created_at");
        if (timestampUnix < startUnix) return found;
        if (timestampUnix <= endUnix) found.push(...this.#usdcTransfers(record, timestampUnix));
      }
      if (records.length < PAGE_SIZE) return found;
      cursor = readString(records.at(-1)!.paging_token, "payment.paging_token");
    }
    throw new Error(
      `${account} has more than ${maxPagesPerAccount * PAGE_SIZE} payments since the epoch began. ` +
        "Raise the page limit to audit it",
    );
  }

  /** Null for an account that Horizon has never seen. */
  async #fetch(url: string): Promise<unknown> {
    const { attempts, retryDelayMs, timeoutMs } = this.#options;
    for (let attempt = 1; ; attempt++) {
      try {
        return await fetchJson(url, timeoutMs);
      } catch (err) {
        const status = err instanceof HttpStatusError ? err.status : null;
        if (status === 404) return null;
        const worthRetrying = status === null || status === 429 || status >= 500;
        if (!worthRetrying || attempt >= attempts) throw err;
        const asked = err instanceof HttpStatusError ? err.retryAfterSec : null;
        const delay = asked === null ? retryDelayMs * 2 ** (attempt - 1) : asked * 1_000;
        await sleep(Math.min(delay, MAX_RETRY_DELAY_MS));
      }
    }
  }

  #usdcTransfers(record: JsonRecord, timestampUnix: number): UsdcTransfer[] {
    if (record.transaction_successful === false) return [];
    const txHash = readString(record.transaction_hash, "payment.transaction_hash");
    const transfer = (from: unknown, to: unknown, amount: unknown): UsdcTransfer => ({
      from: readString(from, "payment.from"),
      to: readString(to, "payment.to"),
      amountStroops: parseAmount(amount),
      timestampUnix,
      txHash,
    });
    switch (record.type) {
      case "payment":
      case "path_payment_strict_send":
      case "path_payment_strict_receive":
        if (this.#isUsdc(record.asset_code, record.asset_issuer)) {
          return [transfer(record.from, record.to, record.amount)];
        }
        // Paid in USDC, but received as something else.
        return this.#isUsdc(record.source_asset_code, record.source_asset_issuer)
          ? [transfer(record.from, record.to, record.source_amount)]
          : [];
      case "invoke_host_function":
        return readArray(record.asset_balance_changes ?? [], "payment.asset_balance_changes")
          .map((change) => readRecord(change, "asset_balance_change"))
          .filter((c) => c.type === "transfer" && this.#isUsdc(c.asset_code, c.asset_issuer))
          .map((c) => transfer(c.from, c.to, c.amount));
      default:
        return [];
    }
  }

  #isUsdc(code: unknown, issuer: unknown): boolean {
    return code === this.#options.usdc.code && issuer === this.#options.usdc.issuer;
  }
}

/** Horizon writes amounts with up to seven decimals, such as `"0.0100000"`. */
export function parseAmount(value: unknown): bigint {
  const match = /^(\d+)(?:\.(\d{1,7}))?$/.exec(readString(value, "amount"));
  if (!match) throw new Error(`Horizon sent an amount that is not a number: ${String(value)}`);
  return BigInt(match[1]!) * 10_000_000n + BigInt((match[2] ?? "").padEnd(7, "0"));
}
