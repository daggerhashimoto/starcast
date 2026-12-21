/**
 * Zero-dependency RFC 4648 Base32 + CRC16-XModem Stellar StrKey decoder & validator,
 * plus WebCrypto / pure-JS SHA-256 bytes helper.
 * Keeps `@stellar/stellar-sdk` out of the eager initial bundle.
 */

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Int16Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

const VERSION_BYTE_ED25519_PUBLIC_KEY = 6 << 3; // 0x30 ('G')
const VERSION_BYTE_CONTRACT = 2 << 3; // 0x10 ('C')
const VERSION_BYTE_ED25519_SEED = 18 << 3; // 0x90 ('S')

const textEncoder = new TextEncoder();

function crc16Xmodem(data: Uint8Array): number {
  let crc = 0x0000;
  for (let i = 0; i < data.length; i++) {
    crc ^= data[i] << 8;
    for (let bit = 0; bit < 8; bit++) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc;
}

function base32DecodeStrict(encoded: string): Uint8Array {
  if (encoded.length === 0 || encoded.length % 8 !== 0) {
    throw new Error("Invalid StrKey length.");
  }
  const out = new Uint8Array((encoded.length * 5) / 8);
  let bitBuffer = 0;
  let bitCount = 0;
  let outIdx = 0;
  for (let i = 0; i < encoded.length; i++) {
    const code = encoded.charCodeAt(i);
    if (code >= 128) throw new Error("Invalid StrKey character.");
    const val = BASE32_LOOKUP[code];
    if (val < 0) throw new Error("Invalid StrKey character.");
    bitBuffer = (bitBuffer << 5) | val;
    bitCount += 5;
    if (bitCount >= 8) {
      bitCount -= 8;
      out[outIdx++] = (bitBuffer >>> bitCount) & 0xff;
    }
  }
  if (bitCount > 0 && (bitBuffer & ((1 << bitCount) - 1)) !== 0) {
    throw new Error("Non-canonical StrKey padding.");
  }
  return out;
}

function decodeStrKeyPayload(expectedVersionByte: number, encoded: string): Uint8Array {
  const trimmed = encoded.trim();
  if (trimmed.length !== 56) {
    throw new Error(`Invalid Stellar StrKey length: expected 56, got ${trimmed.length}.`);
  }
  const decoded = base32DecodeStrict(trimmed);
  if (decoded.length !== 35) {
    throw new Error(`Unexpected decoded StrKey byte length: ${decoded.length}.`);
  }
  if (decoded[0] !== expectedVersionByte) {
    throw new Error("Unexpected Stellar StrKey version byte.");
  }
  const payloadWithVersion = decoded.subarray(0, 33);
  const expectedCrc = crc16Xmodem(payloadWithVersion);
  const actualCrc = decoded[33] | (decoded[34] << 8);
  if (expectedCrc !== actualCrc) {
    throw new Error("Stellar StrKey checksum mismatch.");
  }
  return decoded.slice(1, 33);
}

export function decodeContractIdBytes(contractId: string): Uint8Array {
  return decodeStrKeyPayload(VERSION_BYTE_CONTRACT, contractId);
}

export function decodePublicKeyBytes(publicKey: string): Uint8Array {
  return decodeStrKeyPayload(VERSION_BYTE_ED25519_PUBLIC_KEY, publicKey);
}

export function isValidContractIdStrKey(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    decodeContractIdBytes(raw);
    return true;
  } catch {
    return false;
  }
}

export function isValidPublicKeyStrKey(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    decodePublicKeyBytes(raw);
    return true;
  } catch {
    return false;
  }
}

export function isValidSecretSeedStrKey(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    decodeStrKeyPayload(VERSION_BYTE_ED25519_SEED, raw);
    return true;
  } catch {
    return false;
  }
}

function sha256FallbackBytes(data: Uint8Array): Uint8Array {
  const K = [
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
    0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
    0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
    0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
    0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
    0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
    0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
    0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
    0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ];
  const H = [
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c,
    0x1f83d9ab, 0x5be0cd19,
  ];
  const bitLen = data.length * 8;
  const paddedLen = ((data.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, h] = H;
    for (let i = 0; i < 64; i++) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    H[0] = (H[0] + a) >>> 0;
    H[1] = (H[1] + b) >>> 0;
    H[2] = (H[2] + c) >>> 0;
    H[3] = (H[3] + d) >>> 0;
    H[4] = (H[4] + e) >>> 0;
    H[5] = (H[5] + f) >>> 0;
    H[6] = (H[6] + g) >>> 0;
    H[7] = (H[7] + h) >>> 0;
  }
  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) outView.setUint32(i * 4, H[i], false);
  return out;
}

export function sha256BytesSync(data: Uint8Array): Uint8Array {
  return sha256FallbackBytes(data);
}

export function sha256Utf8Sync(text: string): Uint8Array {
  return sha256FallbackBytes(textEncoder.encode(text));
}

export async function sha256Bytes(data: Uint8Array): Promise<Uint8Array> {
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(data);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    return new Uint8Array(digest);
  }
  return sha256FallbackBytes(data);
}

export function networkIdBytesFromPassphrase(networkPassphrase: string): Uint8Array {
  return sha256Utf8Sync(networkPassphrase);
}
