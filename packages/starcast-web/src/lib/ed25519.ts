/**
 * Ed25519 keys on WebCrypto. Signatures cover the exact bytes they are given, as `ed25519_verify` on
 * Soroban does.
 */

import { bytesToHex, concat, hexToBytes, randomBytes, rethrowUnsupported, subtle } from "./bytes.js";
import { decodeSeed, encodeAccount } from "./strkey.js";

const ALGORITHM = "Ed25519";
const PKCS8_SEED_PREFIX = hexToBytes("302e020100300506032b657004220420", 16, "PKCS8 prefix");
const SEED_LEN = 32;

/**
 * Every encoding of a point of order 8 or less, without its sign bit. A signature under such a key
 * can hold for many messages, and Soroban refuses these keys.
 */
const SMALL_ORDER_POINTS = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
  "c7176a703d4dd84fba3c0b760d10670f2a2053fa2c39ccc64ec7fd7792ac037a",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

function isSmallOrder(point: Uint8Array): boolean {
  const unsigned = Uint8Array.from(point);
  unsigned[31]! &= 0x7f;
  return SMALL_ORDER_POINTS.has(bytesToHex(unsigned));
}

/** What signs requests, reserves and vouchers. The key behind it may be somewhere else. */
export interface MessageSigner {
  readonly publicKeyHex: string;
  /** Covers exactly these bytes. The signature is lowercase hex. */
  signHex(message: Uint8Array): Promise<string>;
}

/** Holds a private key that cannot be read back out of it. */
export class Ed25519Signer implements MessageSigner {
  readonly #key: CryptoKey;
  readonly publicKeyHex: string;
  /** The same key as a Stellar account (`G...`). */
  readonly stellarAddress: string;

  private constructor(key: CryptoKey, publicKey: Uint8Array) {
    this.#key = key;
    this.publicKeyHex = bytesToHex(publicKey);
    this.stellarAddress = encodeAccount(publicKey);
  }

  /** A key that no script can export, and that is gone once the page is closed. */
  static async random(): Promise<Ed25519Signer> {
    try {
      const pair = (await subtle().generateKey(ALGORITHM, false, ["sign", "verify"])) as CryptoKeyPair;
      const publicKey = new Uint8Array(await subtle().exportKey("raw", pair.publicKey));
      return new Ed25519Signer(pair.privateKey, publicKey);
    } catch (err) {
      rethrowUnsupported(err);
      throw err;
    }
  }

  static async fromSeed(seed: Uint8Array): Promise<Ed25519Signer> {
    if (seed.length !== SEED_LEN) throw new RangeError(`An Ed25519 seed has ${SEED_LEN} bytes`);
    const pkcs8 = concat(PKCS8_SEED_PREFIX, seed);
    try {
      // WebCrypto gives the public key only along with a private key that may be exported.
      const readable = await subtle().importKey("pkcs8", pkcs8, ALGORITHM, true, ["sign"]);
      const { x } = await subtle().exportKey("jwk", readable);
      const publicKey = await subtle().importKey("jwk", { kty: "OKP", crv: ALGORITHM, x }, ALGORITHM, true, ["verify"]);
      return new Ed25519Signer(
        await subtle().importKey("pkcs8", pkcs8, ALGORITHM, false, ["sign"]),
        new Uint8Array(await subtle().exportKey("raw", publicKey)),
      );
    } catch (err) {
      rethrowUnsupported(err);
      throw err;
    } finally {
      pkcs8.fill(0);
    }
  }

  static fromSeedHex(seedHex: string): Promise<Ed25519Signer> {
    return Ed25519Signer.fromSeed(hexToBytes(seedHex, SEED_LEN, "Ed25519 seed"));
  }

  static fromStellarSecret(secret: string): Promise<Ed25519Signer> {
    return Ed25519Signer.fromSeed(decodeSeed(secret.trim()));
  }

  async sign(message: Uint8Array): Promise<Uint8Array> {
    return new Uint8Array(await subtle().sign(ALGORITHM, this.#key, message));
  }

  async signHex(message: Uint8Array): Promise<string> {
    return bytesToHex(await this.sign(message));
  }
}

export function randomSeed(): Uint8Array {
  return randomBytes(SEED_LEN);
}

/** False for a malformed key or signature. Throws only if the browser has no Ed25519 at all. */
export async function verifyEd25519(
  publicKeyHex: string,
  message: Uint8Array,
  signatureHex: string,
): Promise<boolean> {
  try {
    const publicKey = hexToBytes(publicKeyHex, 32, "public key");
    const signature = hexToBytes(signatureHex, 64, "signature");
    if (isSmallOrder(publicKey) || isSmallOrder(signature.subarray(0, 32))) return false;
    const key = await subtle().importKey("raw", publicKey, ALGORITHM, false, ["verify"]);
    return await subtle().verify(ALGORITHM, key, signature, message);
  } catch (err) {
    rethrowUnsupported(err);
    return false;
  }
}
