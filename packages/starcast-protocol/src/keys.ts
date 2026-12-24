/** Ed25519 keys. Signatures cover the exact bytes they are given, as `ed25519_verify` on Soroban does. */

import {
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { bytesToHex, hexToBytes } from "./bytes.js";

const PKCS8_SEED_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_KEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

/**
 * Every encoding of a point of order 8 or less, without its sign bit. A signature under such a key
 * can hold for many messages. Soroban refuses these keys, so a voucher signed with one would look
 * fine here and never settle.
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
  unsigned[31] &= 0x7f;
  return SMALL_ORDER_POINTS.has(bytesToHex(unsigned));
}

export class Ed25519Signer {
  readonly publicKeyHex: string;
  /** The same key as a Stellar account (`G...`). */
  readonly stellarAddress: string;
  readonly #key: KeyObject;

  private constructor(seed: Uint8Array) {
    this.#key = createPrivateKey({
      key: Buffer.concat([PKCS8_SEED_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
    const spki = createPublicKey(this.#key).export({ format: "der", type: "spki" });
    const raw = spki.subarray(SPKI_KEY_PREFIX.length);
    this.publicKeyHex = bytesToHex(raw);
    this.stellarAddress = StrKey.encodeEd25519PublicKey(raw);
  }

  static random(): Ed25519Signer {
    return new Ed25519Signer(randomBytes(32));
  }

  static fromSeedHex(seedHex: string): Ed25519Signer {
    return new Ed25519Signer(hexToBytes(seedHex, 32, "Ed25519 seed"));
  }

  static fromStellarSecret(secret: string): Ed25519Signer {
    const trimmed = secret.trim();
    if (!StrKey.isValidEd25519SecretSeed(trimmed)) {
      throw new Error("Expected a Stellar secret key (S...)");
    }
    return new Ed25519Signer(Keypair.fromSecret(trimmed).rawSecretKey());
  }

  signHex(message: Uint8Array): string {
    return bytesToHex(cryptoSign(null, message, this.#key));
  }
}

/** Never throws: a malformed key or signature is simply not valid. */
export function verifyEd25519(
  publicKeyHex: string,
  message: Uint8Array,
  signatureHex: string,
): boolean {
  try {
    const publicKey = hexToBytes(publicKeyHex, 32, "public key");
    const signature = hexToBytes(signatureHex, 64, "signature");
    if (isSmallOrder(publicKey) || isSmallOrder(signature.subarray(0, 32))) return false;
    const key = createPublicKey({
      key: Buffer.concat([SPKI_KEY_PREFIX, publicKey]),
      format: "der",
      type: "spki",
    });
    return cryptoVerify(null, message, key, signature);
  } catch {
    return false;
  }
}
