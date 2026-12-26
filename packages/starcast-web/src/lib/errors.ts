/** What can go wrong between buyer, directory, seller and ledger, in classes that a UI can tell apart. */

import type { JsonRecord } from "./validate.js";

/** No answer came. The request may still have arrived, so its bill may come later. */
export class NetworkError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "NetworkError";
  }
}

/** The seller, or the directory on the way to it, answered with an error. */
export class SellerResponseError extends Error {
  constructor(
    readonly status: number,
    /** For example `price_changed`, `overloaded` or `unknown_service`. */
    readonly code: string,
    message: string,
    /** The same request may work later. */
    readonly retryable: boolean,
    readonly details: JsonRecord,
  ) {
    super(message);
    this.name = "SellerResponseError";
  }
}

/** A reply began and did not end as it should. */
export class ReplyError extends Error {
  constructor(
    /** `cut_off`, `timeout`, `bad_stream` and `reply_too_long`, or the code the seller gave. */
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = "ReplyError";
  }
}

/** The seller's bill does not match what the buyer saw. No voucher is signed for it. */
export class ReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReceiptError";
  }
}

/** The deposit is too small for what was asked. */
export class InsufficientFundsError extends Error {
  constructor(
    message: string,
    readonly neededStroops: bigint,
    readonly availableStroops: bigint,
  ) {
    super(message);
    this.name = "InsufficientFundsError";
  }
}

/** The wallet has to do something on the ledger before it can pay sellers. */
export class WalletSetupError extends Error {
  constructor(
    /**
     * - `no_deposit`: nothing was ever deposited.
     * - `session_key_not_authorized`: the deposit names another signing key, such as another tab's.
     * - `module_not_approved`: the channels contract may not lock the deposit yet.
     */
    readonly reason: "no_deposit" | "session_key_not_authorized" | "module_not_approved",
    message: string,
  ) {
    super(message);
    this.name = "WalletSetupError";
  }
}

export function isAbort(err: unknown): boolean {
  return (err as { name?: unknown } | null)?.name === "AbortError";
}
