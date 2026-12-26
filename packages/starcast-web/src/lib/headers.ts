/** The request headers of Starcast v2. Each value is base64url(JSON), without padding. */

import { fromBase64, toBase64Url, utf8 } from "./bytes.js";
import { ValidationError } from "./validate.js";

export const AUTH_HEADER = "x-starcast-auth";
export const RESERVE_HEADER = "x-starcast-reserve";
export const TOP_UP_HEADER = "x-starcast-topup";
export const VOUCHER_HEADER = "x-starcast-voucher";
const MAX_HEADER_CHARS = 4_096;

export function encodeHeaderJson(value: unknown): string {
  return toBase64Url(utf8(JSON.stringify(value)));
}

export function decodeHeaderJson(value: string, header: string): unknown {
  if (value.length > MAX_HEADER_CHARS || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new ValidationError(`${header} must be base64url JSON of at most ${MAX_HEADER_CHARS} characters`);
  }
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64(padded)!));
  } catch {
    throw new ValidationError(`${header} does not hold valid JSON`);
  }
}
