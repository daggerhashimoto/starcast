import type { ErrorBody } from "@starcast/protocol";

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

  toBody(): ErrorBody {
    const { code, message, details } = this;
    return { error: { code, message, retryable: RETRYABLE.includes(code), ...details } };
  }
}
