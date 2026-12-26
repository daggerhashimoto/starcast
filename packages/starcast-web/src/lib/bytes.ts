/**
 * Bytes, hashes and the canonical JSON that every signed format is made of. WebCrypto and plain
 * JavaScript only, so it runs the same in a browser and in Node.
 */

export const MAX_U32 = 0xffff_ffff;
export const MAX_U64 = (1n << 64n) - 1n;
export const MAX_I128 = (1n << 127n) - 1n;
const MIN_I128 = -(1n << 127n);
const MOD_U128 = 1n << 128n;

/** This browser cannot do the cryptography that Starcast needs. Nothing was sent. */
export class UnsupportedBrowserError extends Error {
  constructor(message = "This browser is too old for Starcast: it lacks X25519 or Ed25519 in WebCrypto") {
    super(message);
    this.name = "UnsupportedBrowserError";
  }
}

/** Browsers offer WebCrypto only to pages from https and from localhost. */
export function subtle(): SubtleCrypto {
  const crypto = globalThis.crypto as Crypto | undefined;
  if (!crypto?.subtle) {
    throw new UnsupportedBrowserError("This page has no WebCrypto. Open it over https or on localhost.");
  }
  return crypto.subtle;
}

/** Tells a browser without an algorithm from a key or message that is wrong. */
export function rethrowUnsupported(err: unknown): void {
  if (err instanceof UnsupportedBrowserError) throw err;
  if ((err as { name?: unknown } | null)?.name === "NotSupportedError") throw new UnsupportedBrowserError();
}

export function randomBytes(length: number): Uint8Array {
  return globalThis.crypto.getRandomValues(new Uint8Array(length));
}

const encoder = new TextEncoder();

export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}

export function utf8Length(text: string): number {
  return utf8(text).length;
}

export function concat(...parts: (Uint8Array | string)[]): Uint8Array {
  const chunks = parts.map((part) => (typeof part === "string" ? utf8(part) : part));
  const out = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex: string, expectedLen: number, label: string): Uint8Array {
  if (hex.length !== expectedLen * 2 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new RangeError(`${label} must be ${expectedLen} bytes as ${expectedLen * 2} hex characters`);
  }
  return Uint8Array.from({ length: expectedLen }, (_, i) => Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16));
}

/** Longest argument list that every browser passes to a function. */
const CHARS_AT_ONCE = 8_192;

export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHARS_AT_ONCE) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHARS_AT_ONCE));
  }
  return btoa(binary);
}

/** Null unless it is written in the one right way: no spaces, full padding, no stray bits. */
export function fromBase64(value: unknown): Uint8Array | null {
  if (typeof value !== "string") return null;
  let binary: string;
  try {
    binary = atob(value);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  // `atob` skips spaces and forgives missing padding, so only the way back shows that it did not.
  return toBase64(bytes) === value ? bytes : null;
}

export function toBase64Url(bytes: Uint8Array): string {
  return toBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256(...parts: (Uint8Array | string)[]): Promise<Uint8Array> {
  return new Uint8Array(await subtle().digest("SHA-256", concat(...parts)));
}

export async function sha256Hex(...parts: (Uint8Array | string)[]): Promise<string> {
  return bytesToHex(await sha256(...parts));
}

export async function hmacSha256Hex(key: Uint8Array, message: Uint8Array | string): Promise<string> {
  const algorithm = { name: "HMAC", hash: "SHA-256" };
  const imported = await subtle().importKey("raw", key, algorithm, false, ["sign"]);
  return bytesToHex(new Uint8Array(await subtle().sign("HMAC", imported, concat(message))));
}

function viewOf(out: Uint8Array): DataView {
  return new DataView(out.buffer, out.byteOffset, out.byteLength);
}

export function writeU32BE(out: Uint8Array, offset: number, value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`${label} is out of u32 range: ${value}`);
  }
  viewOf(out).setUint32(offset, value);
}

export function writeU64BE(out: Uint8Array, offset: number, value: bigint, label: string): void {
  if (value < 0n || value > MAX_U64) throw new RangeError(`${label} is out of u64 range: ${value}`);
  viewOf(out).setBigUint64(offset, value);
}

export function writeI128BE(out: Uint8Array, offset: number, value: bigint, label: string): void {
  if (value < MIN_I128 || value > MAX_I128) throw new RangeError(`${label} is out of i128 range: ${value}`);
  const unsigned = value < 0n ? value + MOD_U128 : value;
  viewOf(out).setBigUint64(offset, unsigned >> 64n);
  viewOf(out).setBigUint64(offset + 8, unsigned & MAX_U64);
}

/**
 * The one JSON form that is hashed or signed: UTF-8, keys sorted by UTF-16 code unit, no
 * whitespace, and only integers as numbers. It equals RFC 8785 (JCS) for such values.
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

export function canonicalHashHex(value: unknown): Promise<string> {
  return sha256Hex(canonicalJson(value));
}
