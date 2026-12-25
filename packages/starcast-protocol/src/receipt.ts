/**
 * The seller's signed bill for one turn.
 *
 *   receipt_bytes = canonicalJson(receipt without "sig")
 *   receipt_hash  = SHA-256(receipt_bytes)          -> SpendingAuth.receipt_hash
 *   usage_hash    = SHA-256(canonicalJson(usage))   -> SpendingAuth.usage_hash
 *   sig           = Ed25519("STARCAST_V2_RCP1" || receipt_hash)
 */

import { MAX_I128, MAX_U64, canonicalJson, canonicalHashHex, hexToBytes, sha256Hex } from "./bytes.js";
import { type Ed25519Signer, verifyEd25519 } from "./keys.js";
import { FINISH_REASONS, type FinishReason, readRequestId } from "./messages.js";
import { type PricingNusd, type Usage, readPricing, readUsage } from "./metering.js";
import {
  ValidationError,
  readDecimal,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
} from "./validate.js";

export const RECEIPT_VERSION = 1;
export const RECEIPT_TAG = "STARCAST_V2_RCP1";

export interface ResponseReceipt {
  receipt_version: typeof RECEIPT_VERSION;
  request_id: string;
  channel_id: string;
  seller_ed25519_pk: string;
  service_id: string;
  /** Counts a channel's receipts from 1. The voucher that pays this receipt carries the same `seq`. */
  seq: string;
  usage: Usage;
  /** Rates that were applied. */
  pricing_nusd: PricingNusd;
  turn_nusd: string;
  /** Total of the channel, this turn included. */
  cumulative_nusd: string;
  /** `ceil(cumulative_nusd / 100)`: the amount the voucher must carry. */
  cumulative_amount_stroops: string;
  request_hash: string;
  response_hash: string;
  finish_reason: FinishReason;
  issued_at_unix: number;
}

export interface SignedReceipt extends ResponseReceipt {
  sig: string;
}

export function receiptHashHex(receipt: ResponseReceipt): string {
  const { sig: _sig, ...unsigned } = receipt as SignedReceipt;
  return sha256Hex(canonicalJson(unsigned));
}

export function usageHashHex(usage: Usage): string {
  return canonicalHashHex(usage);
}

function receiptSigningBytes(receipt: ResponseReceipt): Uint8Array {
  return Buffer.concat([
    Buffer.from(RECEIPT_TAG, "ascii"),
    hexToBytes(receiptHashHex(receipt), 32, "receipt_hash"),
  ]);
}

export function signReceipt(signer: Ed25519Signer, receipt: ResponseReceipt): SignedReceipt {
  return { ...receipt, sig: signer.signHex(receiptSigningBytes(receipt)) };
}

export function verifyReceipt(receipt: SignedReceipt): boolean {
  return verifyEd25519(receipt.seller_ed25519_pk, receiptSigningBytes(receipt), receipt.sig);
}

export function readReceipt(value: unknown): SignedReceipt {
  const raw = readRecord(value, "receipt");
  if (raw.receipt_version !== RECEIPT_VERSION) {
    throw new ValidationError(`receipt_version must be ${RECEIPT_VERSION}`);
  }
  const decimal = (name: string, max: bigint) => readDecimal(raw[name], `receipt.${name}`, max).toString();
  return {
    receipt_version: RECEIPT_VERSION,
    request_id: readRequestId(raw.request_id, "receipt.request_id"),
    channel_id: readHex(raw.channel_id, "receipt.channel_id", 32),
    seller_ed25519_pk: readHex(raw.seller_ed25519_pk, "receipt.seller_ed25519_pk", 32),
    service_id: readString(raw.service_id, "receipt.service_id", 128),
    seq: decimal("seq", MAX_U64),
    usage: readUsage(raw.usage, "receipt.usage"),
    pricing_nusd: readPricing(raw.pricing_nusd, "receipt.pricing_nusd"),
    turn_nusd: decimal("turn_nusd", MAX_I128),
    cumulative_nusd: decimal("cumulative_nusd", MAX_I128),
    cumulative_amount_stroops: decimal("cumulative_amount_stroops", MAX_I128),
    request_hash: readHex(raw.request_hash, "receipt.request_hash", 32),
    response_hash: readHex(raw.response_hash, "receipt.response_hash", 32),
    finish_reason: readOneOf(raw.finish_reason, "receipt.finish_reason", FINISH_REASONS),
    issued_at_unix: readInteger(raw.issued_at_unix, "receipt.issued_at_unix"),
    sig: readHex(raw.sig, "receipt.sig", 64),
  };
}
