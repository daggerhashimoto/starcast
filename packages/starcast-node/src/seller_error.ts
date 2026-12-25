import { type E2eeTurn, type ErrorBody, encryptErrorDetails } from "@starcast/protocol";

/** Status of each error a buyer can get from a seller. */
const STATUS = {
  invalid_request: 400,
  invalid_auth: 401,
  reserve_required: 402,
  reserve_rejected: 402,
  voucher_required: 402,
  voucher_rejected: 402,
  top_up_required: 402,
  top_up_rejected: 402,
  wrong_domain: 403,
  unknown_service: 404,
  unknown_channel: 404,
  price_changed: 409,
  duplicate_request: 409,
  encryption_key_rotated: 409,
  channel_closed: 409,
  turns_in_flight: 409,
  overloaded: 429,
  too_many_channels: 429,
  too_many_cancellations: 429,
  internal_error: 500,
  settlement_unavailable: 503,
} as const;

export type SellerErrorCode = keyof typeof STATUS;

/**
 * What an error says in plain text about an encrypted request: no more than its code does, so that no
 * model, price, limit or reserve gets out with it.
 */
const PUBLIC_MESSAGE: Record<SellerErrorCode, string> = {
  invalid_request: "The request is not valid",
  invalid_auth: "The request is not signed correctly",
  reserve_required: "Send a signed reserve to open this channel",
  reserve_rejected: "The reserve was refused",
  voucher_required: "Pay the last receipts first",
  voucher_rejected: "The voucher was refused",
  top_up_required: "The reserve does not cover this request",
  top_up_rejected: "The top-up was refused",
  wrong_domain: "The payment is for another network or contract",
  unknown_service: "This seller does not serve this model",
  unknown_channel: "This seller has no such channel",
  price_changed: "The buyer agreed to other prices than the current ones",
  duplicate_request: "This request_id was already used in this channel",
  encryption_key_rotated: "The seller rotated its encryption key; refresh the manifest and retry",
  channel_closed: "This channel is closed; open a new one",
  turns_in_flight: "Requests are still running in this channel",
  overloaded: "The seller is busy; try again soon",
  too_many_channels: "This seller has no room for another channel; try again later",
  too_many_cancellations: "Too many replies in a row were cancelled; try again later",
  internal_error: "The seller hit an internal error",
  settlement_unavailable: "The ledger did not confirm in time; try again",
};

/** Encrypted details are padded to this, so that their size does not tell prices or models apart. */
const DETAILS_PAD_BLOCK = 2_048;

/** The same request may work later without any change, or with the key of the seller's new manifest. */
const RETRYABLE: readonly SellerErrorCode[] = [
  "encryption_key_rotated",
  "overloaded",
  "too_many_channels",
  "too_many_cancellations",
  "internal_error",
  "settlement_unavailable",
];

/** About one ledger, in which the node can send one transaction. */
const DEFAULT_RETRY_AFTER_SEC = 5;

export class SellerError extends Error {
  constructor(
    readonly code: SellerErrorCode,
    message: string,
    readonly details: Record<string, unknown> = {},
    private readonly retryAfterSec = DEFAULT_RETRY_AFTER_SEC,
  ) {
    super(message);
    this.name = "SellerError";
  }

  get status(): number {
    return STATUS[this.code];
  }

  /** Headers that belong to the status. */
  get headers(): Record<string, string> {
    return this.status === 429 ? { "retry-after": String(this.retryAfterSec) } : {};
  }

  /** With the keys of an encrypted request, all but the code is for its buyer only. */
  toBody(e2ee?: E2eeTurn): ErrorBody {
    const { code, message, details } = this;
    const retryable = RETRYABLE.includes(code);
    if (!e2ee) return { error: { code, message, retryable, ...details } };
    const { keys, context } = e2ee;
    const all = { ...details, message };
    const sealed = encryptErrorDetails(keys.errKey, context, code, all, undefined, DETAILS_PAD_BLOCK);
    return { error: { code, message: PUBLIC_MESSAGE[code], retryable, e2ee: sealed } };
  }
}
