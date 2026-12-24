/** Hex, hashing, big-endian integer and canonical JSON helpers shared by every signed format. */

import { createHash } from "node:crypto";

export const MAX_U32 = 0xffff_ffff;
export const MAX_U64 = (1n << 64n) - 1n;
export const MAX_I128 = (1n << 127n) - 1n;
const MIN_I128 = -(1n << 127n);
const MOD_U128 = 1n << 128n;

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function hexToBytes(hex: string, expectedLen: number, label: string): Uint8Array {
  if (hex.length !== expectedLen * 2 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new RangeError(`${label} must be ${expectedLen} bytes as ${expectedLen * 2} hex characters`);
  }
  return new Uint8Array(Buffer.from(hex, "hex"));
}

export function sha256(...parts: (Uint8Array | string)[]): Uint8Array {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part);
  return new Uint8Array(hash.digest());
}

export function sha256Hex(...parts: (Uint8Array | string)[]): string {
  return bytesToHex(sha256(...parts));
}

export function writeU32BE(out: Uint8Array, offset: number, value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`${label} is out of u32 range: ${value}`);
  }
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(offset, value);
}

export function writeU64BE(out: Uint8Array, offset: number, value: bigint, label: string): void {
  if (value < 0n || value > MAX_U64) throw new RangeError(`${label} is out of u64 range: ${value}`);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setBigUint64(offset, value);
}

export function writeI128BE(out: Uint8Array, offset: number, value: bigint, label: string): void {
  if (value < MIN_I128 || value > MAX_I128) {
    throw new RangeError(`${label} is out of i128 range: ${value}`);
  }
  const unsigned = value < 0n ? value + MOD_U128 : value;
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setBigUint64(offset, unsigned >> 64n);
  view.setBigUint64(offset + 8, unsigned & MAX_U64);
}

/**
 * The one JSON form that is hashed or signed: UTF-8, keys sorted by UTF-16 code unit, no
 * whitespace, and only integers as numbers. It equals RFC 8785 (JCS) for such values. Fractions
 * are refused, because languages print them differently; amounts travel as decimal strings.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`Canonical JSON only holds safe integers, got ${value}`);
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`Canonical JSON cannot hold a ${typeof value}`);
}

export function canonicalHashHex(value: unknown): string {
  return sha256Hex(canonicalJson(value));
}
