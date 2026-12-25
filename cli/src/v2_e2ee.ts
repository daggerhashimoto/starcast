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
 *   hash_key = HKDF-SHA256(.., "STARCAST_E2EE_V1|hash|" channel_id "|" request_id, 32)
 *   err_key  = HKDF-SHA256(.., "STARCAST_E2EE_V1|err|" channel_id "|" request_id, 32)
 *   nonce    = 0x00000000 || u64_be(seq)         seq is 0 for the request, 0, 1, 2.. for the events
 *              12 random bytes                   for the details of an error, sent along with them
 *   ct       = base64(AES-256-GCM ciphertext || tag16)
 *   aad      = "STARCAST_E2EE_V1:req:" channel_id ":" request_id ":" seller_ed25519_pk
 *              "STARCAST_E2EE_V1:res:" channel_id ":" request_id ":" seller_ed25519_pk ":" seq
 *              "STARCAST_E2EE_V1:err:" channel_id ":" request_id ":" seller_ed25519_pk ":" code
 *
 * Events are padded, so that their length does not give away the token inside. `hash_key` keys the
 * hashes of the reply and of the prices, which travel in the clear and could be guessed otherwise.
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
  randomBytes,
} from "node:crypto";
import { MAX_BODY_BYTES, ValidationError, fromHex, readHex, readRecord, sha256 } from "./v2_wire.js";

export const E2EE_HEADER = "x-starcast-e2ee";
export const E2EE_VERSION = 1;
/** Value of `E2EE_HEADER` on a reply whose events are all encrypted. */
export const E2EE_RESPONSE_VALUE = "1";

const E2EE_TAG = "STARCAST_E2EE_V1";
const CIPHER = "aes-256-gcm";
const GCM_TAG_BYTES = 16;
const NONCE_BYTES = 12;
/** Events are padded with spaces to a multiple of this many bytes. */
export const E2EE_EVENT_PAD_BLOCK = 64;
/** `{"v":1,"ct":""}` */
const WIRE_FRAME_BYTES = 15;
/** The longest request that still fits into a body once it is encrypted and written as base64. */
export const MAX_E2EE_REQUEST_BYTES = Math.floor((MAX_BODY_BYTES - WIRE_FRAME_BYTES) / 4) * 3 - GCM_TAG_BYTES;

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
  /** Keys `ResponseHasher` and `pricingHashHex`. */
  hashKey: Buffer;
  errKey: Buffer;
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
  const derive = (label: string, bytes: number): Buffer => {
    const info = Buffer.from(`${E2EE_TAG}|${label}${input.channelIdHex}|${input.requestId}`, "utf8");
    return Buffer.from(hkdfSync("sha256", input.sharedSecret, salt, info, bytes));
  };
  const okm = derive("", 64);
  return {
    reqKey: okm.subarray(0, 32),
    resKey: okm.subarray(32, 64),
    hashKey: derive("hash|", 32),
    errKey: derive("err|", 32),
  };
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

function errorAad(turn: E2eeTurnId, code: string): string {
  return `${E2EE_TAG}:err:${turn.channelIdHex}:${turn.requestId}:${turn.sellerEd25519Pk}:${code}`;
}

function nonceFor(seq: number): Buffer {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError(`No nonce can be made from ${seq}`);
  const nonce = Buffer.alloc(NONCE_BYTES);
  nonce.writeBigUInt64BE(BigInt(seq), 4);
  return nonce;
}

function seal(key: Uint8Array, nonce: Uint8Array, aad: string, plaintext: string): string {
  const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: GCM_TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  return Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

/** Null unless it is written in the one right way. Node itself skips characters that are not base64. */
function fromBase64(value: unknown): Buffer | null {
  const raw = typeof value === "string" ? Buffer.from(value, "base64") : null;
  return raw?.toString("base64") === value ? raw : null;
}

function unseal(key: Uint8Array, nonce: Uint8Array, aad: string, ct: unknown, what: string): string {
  const raw = fromBase64(ct);
  if (!raw || raw.length < GCM_TAG_BYTES) {
    throw new E2eeError("e2ee_bad_message", `${what} does not hold valid base64 ciphertext`);
  }
  const end = raw.length - GCM_TAG_BYTES;
  const decipher = createDecipheriv(CIPHER, key, nonce, { authTagLength: GCM_TAG_BYTES });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(raw.subarray(end));
  let plaintext: Buffer;
  try {
    plaintext = Buffer.concat([decipher.update(raw.subarray(0, end)), decipher.final()]);
  } catch {
    throw new E2eeError("e2ee_bad_message", `${what} was changed on its way, or is not for this turn`);
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plaintext);
  } catch {
    throw new E2eeError("e2ee_bad_message", `${what} is not valid UTF-8`);
  }
}

function checkSize(bytes: number, most: number, what: string): void {
  if (bytes > most) {
    throw new E2eeError("e2ee_too_large", `${what} has ${bytes} bytes, at most ${most} are allowed`);
  }
}

/** Throws what `encryptTurn` would, for a check before anything is signed for the request. */
export function checkEncryptable(plaintextBytes: number, sellerX25519PkHex: string): void {
  checkSize(plaintextBytes, MAX_E2EE_REQUEST_BYTES, "The request to encrypt");
  deriveSharedSecret(generateX25519KeyPair().privateKey, sellerX25519PkHex);
}

/** The body that goes over the wire: `{"v":1,"ct":"..."}`. */
export function encryptInferRequest(plaintextBody: string, reqKey: Uint8Array, turn: E2eeTurnId): string {
  checkSize(Buffer.byteLength(plaintextBody, "utf8"), MAX_E2EE_REQUEST_BYTES, "The request to encrypt");
  return JSON.stringify({ v: E2EE_VERSION, ct: seal(reqKey, nonceFor(0), requestAad(turn), plaintextBody) });
}

/** The seller's side of `encryptInferRequest`. */
export function decryptInferRequest(wireBody: string, reqKey: Uint8Array, turn: E2eeTurnId): string {
  checkSize(Buffer.byteLength(wireBody, "utf8"), MAX_BODY_BYTES, "The encrypted request");
  let raw: Record<string, unknown>;
  try {
    raw = readRecord(JSON.parse(wireBody), "body");
  } catch {
    throw new E2eeError("e2ee_bad_message", "The encrypted request is not a JSON object");
  }
  if (raw.v !== E2EE_VERSION) {
    throw new E2eeError("e2ee_bad_message", `The encrypted request must have v ${E2EE_VERSION}`);
  }
  return unseal(reqKey, nonceFor(0), requestAad(turn), raw.ct, "The encrypted request");
}

/** One event of the reply as it goes over the wire. */
export interface E2eeEvent {
  type: "e2ee";
  seq: number;
  ct: string;
}

/** Spaces after a JSON text do not change what it says. */
function padEvent(json: string): string {
  const over = Buffer.byteLength(json, "utf8") % E2EE_EVENT_PAD_BLOCK;
  return over === 0 ? json : json + " ".repeat(E2EE_EVENT_PAD_BLOCK - over);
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
    const text = padEvent(JSON.stringify(event));
    return { type: "e2ee", seq, ct: seal(this.resKey, nonceFor(seq), responseAad(this.turn, seq), text) };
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
    // Counted before the checks, so that no second event can take the place of a refused one.
    const seq = this.#nextSeq++;
    const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
    if (raw.type !== "e2ee") {
      throw new E2eeError("e2ee_downgraded", "An encrypted reply holds an event that is not encrypted");
    }
    if (raw.seq !== seq) {
      throw new E2eeError("e2ee_bad_message", `Event ${seq} of the encrypted reply is missing or out of order`);
    }
    const what = `Event ${seq} of the encrypted reply`;
    const text = unseal(this.resKey, nonceFor(seq), responseAad(this.turn, seq), raw.ct, what);
    try {
      return JSON.parse(text);
    } catch {
      throw new E2eeError("e2ee_bad_message", `Event ${seq} of the encrypted reply is not JSON`);
    }
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** `error.e2ee` of a refusal: the details that only the buyer may read. */
export interface E2eeErrorDetails {
  v: typeof E2EE_VERSION;
  nonce: string;
  ct: string;
}

/**
 * The seller's side of `decryptErrorDetails`. A request can be sent again and refused again, so the
 * nonce is random and never counted. Only test vectors pass their own.
 */
export function encryptErrorDetails(
  details: object,
  errKey: Uint8Array,
  turn: E2eeTurnId,
  code: string,
  nonce: Uint8Array = randomBytes(NONCE_BYTES),
): E2eeErrorDetails {
  return {
    v: E2EE_VERSION,
    nonce: Buffer.from(nonce).toString("base64"),
    ct: seal(errKey, nonce, errorAad(turn, code), JSON.stringify(details)),
  };
}

/** Throws unless the seller wrote the details for this turn and for an error with this `code`. */
export function decryptErrorDetails(
  value: unknown,
  errKey: Uint8Array,
  turn: E2eeTurnId,
  code: string,
): Record<string, unknown> {
  const what = "The encrypted part of the seller's error";
  const raw = typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
  const nonce = fromBase64(raw.nonce);
  if (raw.v !== E2EE_VERSION || nonce?.length !== NONCE_BYTES) {
    throw new E2eeError("e2ee_bad_message", `${what} is malformed`);
  }
  const text = unseal(errKey, nonce, errorAad(turn, code), raw.ct, what);
  try {
    return readRecord(JSON.parse(text), "details");
  } catch {
    throw new E2eeError("e2ee_bad_message", `${what} is not a JSON object`);
  }
}

// ---------------------------------------------------------------------------
// The buyer's side of one call
// ---------------------------------------------------------------------------

/** Value of `E2EE_HEADER` on a request, before it is encoded. The buyer signs it as `e2ee_hash`. */
export interface E2eeRequestHeader {
  v: typeof E2EE_VERSION;
  buyer_x25519_pk: string;
  seller_x25519_pk: string;
}

/** What reads a seller's answer to one `infer` or `close`. */
export interface E2eeCall {
  header: E2eeRequestHeader;
  /** Keys the hashes of the reply and of the prices. */
  hashKey: Uint8Array;
  /** For the events of a reply. */
  decryptor: E2eeResponseDecryptor;
  /** Reads `error.e2ee` of a refusal with this `code`, or throws. */
  readErrorDetails(code: string, value: unknown): Record<string, unknown>;
}

function startCall(sellerX25519PkHex: string, turn: E2eeTurnId): { call: E2eeCall; reqKey: Buffer } {
  const buyer = generateX25519KeyPair();
  const { reqKey, resKey, hashKey, errKey } = deriveE2eeKeys({
    sharedSecret: deriveSharedSecret(buyer.privateKey, sellerX25519PkHex),
    buyerPkHex: buyer.publicKeyHex,
    sellerPkHex: sellerX25519PkHex,
    channelIdHex: turn.channelIdHex,
    requestId: turn.requestId,
  });
  const call: E2eeCall = {
    header: { v: E2EE_VERSION, buyer_x25519_pk: buyer.publicKeyHex, seller_x25519_pk: sellerX25519PkHex },
    hashKey,
    decryptor: new E2eeResponseDecryptor(resKey, turn),
    readErrorDetails: (code, value) => decryptErrorDetails(value, errKey, turn, code),
  };
  return { call, reqKey };
}

/** Encrypts one request with a new key pair, whose private half is gone when this returns. */
export function encryptTurn(
  plaintextBody: string,
  sellerX25519PkHex: string,
  turn: E2eeTurnId,
): { call: E2eeCall; wireBody: string } {
  const { call, reqKey } = startCall(sellerX25519PkHex, turn);
  return { call, wireBody: encryptInferRequest(plaintextBody, reqKey, turn) };
}

/** For a `close`, whose body holds no secret, but whose refusal may list unpaid receipts. */
export function encryptAnswers(sellerX25519PkHex: string, turn: E2eeTurnId): E2eeCall {
  return startCall(sellerX25519PkHex, turn).call;
}
