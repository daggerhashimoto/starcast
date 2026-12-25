/**
 * `STARCAST_E2EE_V1`: one turn, encrypted between buyer and seller, so that the directory and the
 * proxies on the way see only ciphertext.
 *
 * The seller's X25519 key comes from its signed manifest. The buyer makes a key pair for each turn.
 *
 *   salt     = SHA-256(buyer_x25519_pk || seller_x25519_pk)
 *   info     = "STARCAST_E2EE_V1|" channel_id "|" request_id
 *   okm      = HKDF-SHA256(X25519(buyer, seller), salt, info, 64)
 *   req_key  = okm[0..32]                        res_key = okm[32..64]
 *   nonce    = 0x00000000 || u64_be(seq)         seq is 0 for the request, 0, 1, 2.. for the events
 *   ct       = base64(AES-256-GCM ciphertext || tag16)
 *   aad      = "STARCAST_E2EE_V1:req:" channel_id ":" request_id ":" seller_ed25519_pk
 *              "STARCAST_E2EE_V1:res:" channel_id ":" request_id ":" seller_ed25519_pk ":" seq
 */

import {
  type KeyObject,
  createCipheriv,
  createDecipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
} from "node:crypto";
import { MAX_BODY_BYTES, ValidationError, fromHex, readHex, readRecord, sha256 } from "./v2_wire.js";

export const E2EE_HEADER = "x-starcast-e2ee";
export const E2EE_VERSION = 1;
/** Value of `E2EE_HEADER` on a reply whose events are all encrypted. */
export const E2EE_RESPONSE_VALUE = "1";

const E2EE_TAG = "STARCAST_E2EE_V1";
const CIPHER = "aes-256-gcm";
const GCM_TAG_BYTES = 16;

export type E2eeErrorCode =
  /** No secret can be agreed on with the seller's key. */
  | "e2ee_bad_key"
  /** The request does not fit once it is encrypted. */
  | "e2ee_too_large"
  /** An answer that should be encrypted is not. */
  | "e2ee_downgraded"
  /** A message that was changed, moved, repeated or left out. */
  | "e2ee_bad_message";

/** Something about an encrypted turn is wrong. Nothing falls back to plaintext because of it. */
export class E2eeError extends Error {
  constructor(
    readonly code: E2eeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "E2eeError";
  }
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

export interface X25519KeyPair {
  readonly publicKeyHex: string;
  readonly privateKey: KeyObject;
}

/** The key pair of a private key. */
function withPublicKey(privateKey: KeyObject): X25519KeyPair {
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return { publicKeyHex: spki.subarray(X25519_SPKI_PREFIX.length).toString("hex"), privateKey };
}

export function generateX25519KeyPair(): X25519KeyPair {
  return withPublicKey(generateKeyPairSync("x25519").privateKey);
}

/** For test vectors. Real key pairs are random and never leave memory. */
export function x25519KeyPairFromPrivateHex(privateKeyHex: string): X25519KeyPair {
  const raw = fromHex(privateKeyHex, 32, "X25519 private key");
  return withPublicKey(
    createPrivateKey({ key: Buffer.concat([X25519_PKCS8_PREFIX, raw]), format: "der", type: "pkcs8" }),
  );
}

export function readX25519PublicKey(value: unknown, label: string): string {
  const hex = readHex(value, label, 32);
  if (/^0+$/.test(hex)) throw new ValidationError(`${label} must not be all zeros`);
  return hex;
}

/**
 * Refuses keys of small order, as RFC 7748 asks: they lead to the same secret for everyone. OpenSSL
 * throws for them, and an all-zero secret is refused here in case another build does not.
 */
export function deriveSharedSecret(privateKey: KeyObject, peerPublicKeyHex: string): Buffer {
  let secret: Buffer;
  try {
    const raw = fromHex(readX25519PublicKey(peerPublicKeyHex, "X25519 public key"), 32, "X25519 public key");
    const publicKey = createPublicKey({
      key: Buffer.concat([X25519_SPKI_PREFIX, raw]),
      format: "der",
      type: "spki",
    });
    secret = diffieHellman({ privateKey, publicKey });
  } catch (err) {
    const why = err instanceof ValidationError ? err.message : "it leads to no shared secret";
    throw new E2eeError("e2ee_bad_key", `The other side's encryption key cannot be used: ${why}`);
  }
  if (secret.length !== 32 || secret.every((byte) => byte === 0)) {
    throw new E2eeError("e2ee_bad_key", "The other side's encryption key leads to an all-zero secret");
  }
  return secret;
}

export interface E2eeKeys {
  reqKey: Buffer;
  resKey: Buffer;
}

export function deriveE2eeKeys(input: {
  sharedSecret: Uint8Array;
  buyerPkHex: string;
  sellerPkHex: string;
  channelIdHex: string;
  requestId: string;
}): E2eeKeys {
  const salt = sha256(
    fromHex(input.buyerPkHex, 32, "buyer X25519 key"),
    fromHex(input.sellerPkHex, 32, "seller X25519 key"),
  );
  const info = Buffer.from(`${E2EE_TAG}|${input.channelIdHex}|${input.requestId}`, "utf8");
  const okm = Buffer.from(hkdfSync("sha256", input.sharedSecret, salt, info, 64));
  return { reqKey: okm.subarray(0, 32), resKey: okm.subarray(32, 64) };
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/** What a message is bound to, so that it means nothing in another turn or from another seller. */
export interface E2eeTurnId {
  channelIdHex: string;
  requestId: string;
  sellerEd25519Pk: string;
}

function requestAad(turn: E2eeTurnId): string {
  return `${E2EE_TAG}:req:${turn.channelIdHex}:${turn.requestId}:${turn.sellerEd25519Pk}`;
}

function responseAad(turn: E2eeTurnId, seq: number): string {
  return `${E2EE_TAG}:res:${turn.channelIdHex}:${turn.requestId}:${turn.sellerEd25519Pk}:${seq}`;
}

function nonceFor(seq: number): Buffer {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(seq), 4);
  return nonce;
}

function seal(key: Uint8Array, seq: number, aad: string, plaintext: string): string {
  const cipher = createCipheriv(CIPHER, key, nonceFor(seq), { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

function unseal(key: Uint8Array, seq: number, aad: string, ct: unknown, what: string): string {
  const raw = typeof ct === "string" ? Buffer.from(ct, "base64") : Buffer.alloc(0);
  // Node skips characters that are not base64. Only the one right spelling survives the round trip.
  if (raw.length < GCM_TAG_BYTES || raw.toString("base64") !== ct) {
    throw new E2eeError("e2ee_bad_message", `${what} does not hold valid base64 ciphertext`);
  }
  const end = raw.length - GCM_TAG_BYTES;
  const decipher = createDecipheriv(CIPHER, key, nonceFor(seq), { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(raw.subarray(end));
  const plaintext = decipher.update(raw.subarray(0, end));
  try {
    return Buffer.concat([plaintext, decipher.final()]).toString("utf8");
  } catch {
    throw new E2eeError("e2ee_bad_message", `${what} was changed on its way, or is not for this turn`);
  }
}

function checkSize(body: string, what: string): void {
  const bytes = Buffer.byteLength(body, "utf8");
  if (bytes > MAX_BODY_BYTES) {
    throw new E2eeError("e2ee_too_large", `${what} has ${bytes} bytes, at most ${MAX_BODY_BYTES} are allowed`);
  }
}

/** The body that goes over the wire: `{"v":1,"ct":"..."}`. */
export function encryptInferRequest(plaintextBody: string, reqKey: Uint8Array, turn: E2eeTurnId): string {
  checkSize(plaintextBody, "The request");
  const wireBody = JSON.stringify({ v: E2EE_VERSION, ct: seal(reqKey, 0, requestAad(turn), plaintextBody) });
  checkSize(wireBody, "The encrypted request");
  return wireBody;
}

/** The seller's side of `encryptInferRequest`. */
export function decryptInferRequest(wireBody: string, reqKey: Uint8Array, turn: E2eeTurnId): string {
  checkSize(wireBody, "The encrypted request");
  let raw: Record<string, unknown>;
  try {
    raw = readRecord(JSON.parse(wireBody), "body");
  } catch {
    throw new E2eeError("e2ee_bad_message", "The encrypted request is not a JSON object");
  }
  if (raw.v !== E2EE_VERSION) {
    throw new E2eeError("e2ee_bad_message", `The encrypted request must have v ${E2EE_VERSION}`);
  }
  const plaintextBody = unseal(reqKey, 0, requestAad(turn), raw.ct, "The encrypted request");
  checkSize(plaintextBody, "The request");
  return plaintextBody;
}

/** One event of the reply as it goes over the wire. */
export interface E2eeEvent {
  type: "e2ee";
  seq: number;
  ct: string;
}

/** The seller's side of `E2eeResponseDecryptor`. */
export class E2eeResponseEncryptor {
  #nextSeq = 0;

  constructor(
    private readonly resKey: Uint8Array,
    private readonly turn: E2eeTurnId,
  ) {}

  encrypt(event: object): E2eeEvent {
    const seq = this.#nextSeq++;
    return { type: "e2ee", seq, ct: seal(this.resKey, seq, responseAad(this.turn, seq), JSON.stringify(event)) };
  }
}

/** Takes the events of one reply in the order in which the seller sent them, and in no other. */
export class E2eeResponseDecryptor {
  #nextSeq = 0;

  constructor(
    private readonly resKey: Uint8Array,
    private readonly turn: E2eeTurnId,
  ) {}

  /** The JSON value of the event inside, which still has to be read as a stream event. */
  decrypt(value: unknown): unknown {
    const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    if (raw.type !== "e2ee") {
      throw new E2eeError("e2ee_downgraded", "An encrypted reply holds an event that is not encrypted");
    }
    const seq = this.#nextSeq;
    if (raw.seq !== seq) {
      throw new E2eeError("e2ee_bad_message", `Event ${seq} of the encrypted reply is missing or out of order`);
    }
    const text = unseal(this.resKey, seq, responseAad(this.turn, seq), raw.ct, `Event ${seq} of the encrypted reply`);
    this.#nextSeq += 1;
    try {
      return JSON.parse(text);
    } catch {
      throw new E2eeError("e2ee_bad_message", `Event ${seq} of the encrypted reply is not JSON`);
    }
  }
}

// ---------------------------------------------------------------------------
// The buyer's side of one turn
// ---------------------------------------------------------------------------

/** Value of `E2EE_HEADER` on a request, before it is encoded. */
export interface E2eeRequestHeader {
  v: typeof E2EE_VERSION;
  buyer_x25519_pk: string;
  seller_x25519_pk: string;
}

export interface EncryptedTurn {
  header: E2eeRequestHeader;
  wireBody: string;
  decryptor: E2eeResponseDecryptor;
}

/** Encrypts one request with a new key pair, whose private half is gone when this returns. */
export function encryptTurn(plaintextBody: string, sellerX25519PkHex: string, turn: E2eeTurnId): EncryptedTurn {
  const buyer = generateX25519KeyPair();
  const { reqKey, resKey } = deriveE2eeKeys({
    sharedSecret: deriveSharedSecret(buyer.privateKey, sellerX25519PkHex),
    buyerPkHex: buyer.publicKeyHex,
    sellerPkHex: sellerX25519PkHex,
    channelIdHex: turn.channelIdHex,
    requestId: turn.requestId,
  });
  return {
    header: { v: E2EE_VERSION, buyer_x25519_pk: buyer.publicKeyHex, seller_x25519_pk: sellerX25519PkHex },
    wireBody: encryptInferRequest(plaintextBody, reqKey, turn),
    decryptor: new E2eeResponseDecryptor(resKey, turn),
  };
}
