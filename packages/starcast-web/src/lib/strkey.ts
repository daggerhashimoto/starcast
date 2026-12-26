/**
 * Stellar addresses without the Stellar SDK, which is large and loads only once a wallet needs it.
 *
 * A StrKey is base32(version byte || 32 bytes || CRC16-XModem, little-endian): `G...` for an
 * account, `C...` for a contract and `S...` for the secret seed of an account.
 */

import { concat } from "./bytes.js";
import { ValidationError, readString } from "./validate.js";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const VERSION_BYTES = { account: 6 << 3, contract: 2 << 3, seed: 18 << 3 } as const;
type StrKeyKind = keyof typeof VERSION_BYTES;
const STRKEY_CHARS = 56;
const PAYLOAD_LEN = 32;

function crc16(data: Uint8Array): number {
  let crc = 0;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1) & 0xffff;
  }
  return crc;
}

function encode(kind: StrKeyKind, payload: Uint8Array): string {
  if (payload.length !== PAYLOAD_LEN) throw new RangeError(`A Stellar key has ${PAYLOAD_LEN} bytes`);
  const body = concat(Uint8Array.of(VERSION_BYTES[kind]), payload);
  const crc = crc16(body);
  let text = "";
  let buffer = 0;
  let bits = 0;
  for (const byte of concat(body, Uint8Array.of(crc & 0xff, crc >> 8))) {
    buffer = ((buffer << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      text += ALPHABET[(buffer >> bits) & 31];
    }
  }
  return text;
}

/** Null for anything but a well-formed key of this kind. */
function decode(kind: StrKeyKind, text: string): Uint8Array | null {
  if (text.length !== STRKEY_CHARS) return null;
  // 56 characters are exactly 35 bytes, so there is no padding and are no stray bits to check.
  const raw = new Uint8Array(35);
  let buffer = 0;
  let bits = 0;
  let length = 0;
  for (const char of text) {
    const value = ALPHABET.indexOf(char);
    if (value < 0) return null;
    buffer = ((buffer << 5) | value) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      raw[length++] = (buffer >> bits) & 0xff;
    }
  }
  const body = raw.subarray(0, 33);
  if (body[0] !== VERSION_BYTES[kind] || crc16(body) !== (raw[33]! | (raw[34]! << 8))) return null;
  return body.slice(1);
}

function mustDecode(kind: StrKeyKind, text: string, what: string): Uint8Array {
  const payload = decode(kind, text);
  if (!payload) throw new ValidationError(`Expected ${what}`);
  return payload;
}

export const encodeAccount = (publicKey: Uint8Array): string => encode("account", publicKey);
export const encodeContract = (hash: Uint8Array): string => encode("contract", hash);
export const encodeSeed = (seed: Uint8Array): string => encode("seed", seed);

export const decodeAccount = (address: string): Uint8Array =>
  mustDecode("account", address, "a Stellar account (G...)");
export const decodeContract = (address: string): Uint8Array =>
  mustDecode("contract", address, "a Stellar contract (C...)");
/** The error never repeats the text, which may be a real secret with a typing mistake. */
export const decodeSeed = (secret: string): Uint8Array => mustDecode("seed", secret, "a Stellar secret key (S...)");

export const isAccount = (address: string): boolean => decode("account", address) !== null;
export const isContract = (address: string): boolean => decode("contract", address) !== null;

/** An account (`G...`) or a contract (`C...`). Nothing else can hold a deposit or be paid. */
export function readAddress(value: unknown, label: string): string {
  const address = readString(value, label, 64);
  if (!isAccount(address) && !isContract(address)) {
    throw new ValidationError(`${label} is not a valid Stellar account (G...) or contract (C...)`);
  }
  return address;
}

const SCV_ADDRESS = [0, 0, 0, 18];
const SC_ADDRESS_ACCOUNT = [0, 0, 0, 0];
const SC_ADDRESS_CONTRACT = [0, 0, 0, 1];
const PUBLIC_KEY_ED25519 = [0, 0, 0, 0];

/** XDR of `ScVal::Address`: 44 bytes for an account, 40 for a contract. */
export function addressScValXdr(address: string): Uint8Array {
  const contract = decode("contract", address);
  if (contract) return concat(Uint8Array.from([...SCV_ADDRESS, ...SC_ADDRESS_CONTRACT]), contract);
  const account = decode("account", address);
  if (account) {
    return concat(Uint8Array.from([...SCV_ADDRESS, ...SC_ADDRESS_ACCOUNT, ...PUBLIC_KEY_ED25519]), account);
  }
  throw new ValidationError("Expected a Stellar account (G...) or contract (C...)");
}
