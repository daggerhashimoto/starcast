/**
 * `STARCAST_E2EE_V1`: encrypts an `infer` request and its reply between buyer and seller, so that
 * the directory and any proxy on the way see only ciphertext.
 *
 * Both sides derive four keys from X25519 keys: a new one of the buyer for every request, and the one
 * in the seller's signed manifest, which lasts as long as the seller's process.
 *
 *   reqKey    {"v":1,"ct":"..."}                 the request, nonce 0
 *   resKey    {"type":"e2ee","seq":n,"ct":"..."} each event of the reply, nonce n = 0, 1, 2, ...
 *   errKey    {"v":1,"nonce":"...","ct":"..."}   `error.e2ee` of a refusal, with a random nonce
 *   hashKey   HMAC-SHA256 of the reply and of the prices, which vouchers and headers would otherwise
 *             let anyone guess
 *
 * `ct` is base64(ciphertext || 16-byte tag). The tag also covers the channel, the request ID, the
 * seller and `seq`, so nothing can be moved, repeated or left out in the middle. A cut at the end of a
 * reply shows only by the missing receipt, which `BuyerChannel` checks.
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
import { bytesToHex, hexToBytes, sha256 } from "./bytes.js";
import { MAX_BODY_BYTES, decodeHeaderJson, encodeHeaderJson } from "./messages.js";
import { type JsonRecord, ValidationError, readHex, readRecord } from "./validate.js";

export const E2EE_HEADER = "x-starcast-e2ee";
export const E2EE_VERSION = 1;
/** Value of `E2EE_HEADER` on a reply that is encrypted. */
export const E2EE_REPLY = "1";
/** Events are padded to a multiple of this many bytes, so that their sizes do not show each token's. */
export const E2EE_EVENT_PAD_BLOCK = 64;

const TAG = "STARCAST_E2EE_V1";
const CIPHER = "aes-256-gcm";
const KEY_LEN = 32;
const AUTH_TAG_LEN = 16;
const NONCE_LEN = 12;
const X25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");

/** Something was not encrypted, or not by the other side, or not for this place in the stream. */
export class E2eeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "E2eeError";
  }
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/** Holds a private key that never leaves it. */
export interface X25519KeyPair {
  readonly publicKeyHex: string;
  /** Throws for a public key that would make the secret known to everybody. */
  deriveSharedSecret(peerPkHex: string): Uint8Array;
}

const isZero = (bytes: Uint8Array) => bytes.every((byte) => byte === 0);

/** 64 lowercase hex characters, not all zero. */
export function readX25519PublicKey(value: unknown, label: string): string {
  const key = readHex(value, label, KEY_LEN);
  if (/^0+$/.test(key)) throw new ValidationError(`${label} must not be all zeros`);
  return key;
}

export function x25519KeyPairFromPrivateHex(privateKeyHex: string): X25519KeyPair {
  return keyPairOf(
    createPrivateKey({
      key: Buffer.concat([X25519_PKCS8_PREFIX, hexToBytes(privateKeyHex, KEY_LEN, "X25519 private key")]),
      format: "der",
      type: "pkcs8",
    }),
  );
}

/** The private key is never copied out of OpenSSL's memory. */
export function generateX25519KeyPair(): X25519KeyPair {
  return keyPairOf(generateKeyPairSync("x25519").privateKey);
}

function keyPairOf(privateKey: KeyObject): X25519KeyPair {
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return {
    publicKeyHex: bytesToHex(spki.subarray(X25519_SPKI_PREFIX.length)),
    deriveSharedSecret(peerPkHex) {
      const peer = hexToBytes(readX25519PublicKey(peerPkHex, "The X25519 public key"), KEY_LEN, "public key");
      const publicKey = createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, peer]),
        format: "der",
        type: "spki",
      });
      let secret: Uint8Array;
      try {
        secret = diffieHellman({ privateKey, publicKey });
      } catch {
        // OpenSSL itself refuses most points of small order.
        throw new E2eeError("The X25519 public key is not safe to use");
      }
      if (secret.length !== KEY_LEN || isZero(secret)) {
        throw new E2eeError("The X25519 public key is not safe to use");
      }
      return secret;
    },
  };
}

export interface E2eeKeys {
  reqKey: Uint8Array;
  resKey: Uint8Array;
  /** For `ResponseHasher` and `pricingHashHex`. */
  hashKey: Uint8Array;
  errKey: Uint8Array;
}

export function deriveE2eeKeys(input: {
  sharedSecret: Uint8Array;
  buyerPkHex: string;
  sellerPkHex: string;
  channelIdHex: string;
  requestId: string;
}): E2eeKeys {
  const salt = sha256(
    hexToBytes(input.buyerPkHex, KEY_LEN, "buyer X25519 key"),
    hexToBytes(input.sellerPkHex, KEY_LEN, "seller X25519 key"),
  );
  const derive = (purpose: string, length: number) =>
    Buffer.from(
      hkdfSync("sha256", input.sharedSecret, salt, `${TAG}|${purpose}${input.channelIdHex}|${input.requestId}`, length),
    );
  const okm = derive("", 2 * KEY_LEN);
  return {
    reqKey: okm.subarray(0, KEY_LEN),
    resKey: okm.subarray(KEY_LEN),
    hashKey: derive("hash|", KEY_LEN),
    errKey: derive("err|", KEY_LEN),
  };
}

// ---------------------------------------------------------------------------
// Sealing
// ---------------------------------------------------------------------------

/** The turn that a ciphertext belongs to. */
export interface E2eeContext {
  channelIdHex: string;
  requestId: string;
  /** The seller's signing key, as in its manifest. */
  sellerEd25519Pk: string;
}

/** All that one side needs for one encrypted request and its answer. It never leaves that side. */
export interface E2eeTurn {
  keys: E2eeKeys;
  context: E2eeContext;
}

const requestAad = (c: E2eeContext) => `${TAG}:req:${c.channelIdHex}:${c.requestId}:${c.sellerEd25519Pk}`;
const replyAad = (c: E2eeContext, seq: number) =>
  `${TAG}:res:${c.channelIdHex}:${c.requestId}:${c.sellerEd25519Pk}:${seq}`;
const errorAad = (c: E2eeContext, code: string) =>
  `${TAG}:err:${c.channelIdHex}:${c.requestId}:${c.sellerEd25519Pk}:${code}`;

function nonceFor(seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError(`No nonce can be made from ${seq}`);
  const nonce = Buffer.alloc(NONCE_LEN);
  nonce.writeBigUInt64BE(BigInt(seq), 4);
  return nonce;
}

/** Spaces at the end mean nothing in JSON, so whoever decrypts it need not know about them. */
function padJson(json: string, block: number): string {
  const over = Buffer.byteLength(json, "utf8") % block;
  return over === 0 ? json : json + " ".repeat(block - over);
}

/** Node skips what is not base64, so only the way back shows that nothing was skipped. */
function fromBase64(value: unknown): Buffer | null {
  if (typeof value !== "string") return null;
  const raw = Buffer.from(value, "base64");
  return raw.toString("base64") === value ? raw : null;
}

function seal(key: Uint8Array, nonce: Uint8Array, aad: string, text: string): string {
  const cipher = createCipheriv(CIPHER, key, nonce, { authTagLength: AUTH_TAG_LEN });
  cipher.setAAD(Buffer.from(aad, "utf8"));
  return Buffer.concat([cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

function open(key: Uint8Array, nonce: Uint8Array, aad: string, ct: unknown): string {
  const raw = fromBase64(ct);
  if (!raw || raw.length < AUTH_TAG_LEN) throw new E2eeError("The ciphertext is not valid base64");
  const decipher = createDecipheriv(CIPHER, key, nonce, { authTagLength: AUTH_TAG_LEN });
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(raw.subarray(raw.length - AUTH_TAG_LEN));
  try {
    const plain = Buffer.concat([decipher.update(raw.subarray(0, raw.length - AUTH_TAG_LEN)), decipher.final()]);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    throw new E2eeError("The ciphertext was changed, or is for another key, request or place");
  }
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

/** Tells the seller which keys the request is encrypted with. The buyer signs it as `e2ee_hash`. */
export interface E2eeHeader {
  v: typeof E2EE_VERSION;
  buyer_x25519_pk: string;
  seller_x25519_pk: string;
}

export function encodeE2eeHeader(buyerPkHex: string, sellerPkHex: string): string {
  const header: E2eeHeader = { v: E2EE_VERSION, buyer_x25519_pk: buyerPkHex, seller_x25519_pk: sellerPkHex };
  return encodeHeaderJson(header);
}

function checkVersion(version: unknown, label: string): void {
  if (version !== E2EE_VERSION) throw new ValidationError(`${label} must be ${E2EE_VERSION}`);
}

export function readE2eeHeader(value: string): E2eeHeader {
  const raw = readRecord(decodeHeaderJson(value, E2EE_HEADER), E2EE_HEADER);
  checkVersion(raw.v, `${E2EE_HEADER}.v`);
  return {
    v: E2EE_VERSION,
    buyer_x25519_pk: readX25519PublicKey(raw.buyer_x25519_pk, `${E2EE_HEADER}.buyer_x25519_pk`),
    seller_x25519_pk: readX25519PublicKey(raw.seller_x25519_pk, `${E2EE_HEADER}.seller_x25519_pk`),
  };
}

function checkBodySize(body: string, label: string): void {
  if (Buffer.byteLength(body, "utf8") > MAX_BODY_BYTES) {
    throw new ValidationError(`${label} is above ${MAX_BODY_BYTES} bytes`);
  }
}

const wireBodyOf = (ct: string) => JSON.stringify({ v: E2EE_VERSION, ct });

/** Longest request that still fits into `MAX_BODY_BYTES` once it is encrypted, 12,582,884 bytes. */
export const MAX_E2EE_REQUEST_BYTES =
  3 * Math.floor((MAX_BODY_BYTES - wireBodyOf("").length) / 4) - AUTH_TAG_LEN;

/** Returns the body to send. Base64 makes it a third longer than `plaintextBody`. */
export function encryptInferRequest(reqKey: Uint8Array, context: E2eeContext, plaintextBody: string): string {
  if (Buffer.byteLength(plaintextBody, "utf8") > MAX_E2EE_REQUEST_BYTES) {
    throw new ValidationError(`The request is above ${MAX_E2EE_REQUEST_BYTES} bytes, too long to be encrypted`);
  }
  return wireBodyOf(seal(reqKey, nonceFor(0), requestAad(context), plaintextBody));
}

export function decryptInferRequest(reqKey: Uint8Array, context: E2eeContext, wireBody: string): string {
  checkBodySize(wireBody, "The encrypted request");
  const raw = readRecord(parseJson(wireBody), "body");
  checkVersion(raw.v, "body.v");
  return open(reqKey, nonceFor(0), requestAad(context), raw.ct);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new E2eeError("The message is not valid JSON");
  }
}

// ---------------------------------------------------------------------------
// Reply
// ---------------------------------------------------------------------------

export interface E2eeEvent {
  type: "e2ee";
  seq: number;
  ct: string;
}

/** The seller's end of one reply. Every event must be sent, in the order it was encrypted. */
export class E2eeResponseEncryptor {
  #seq = 0;

  constructor(
    private readonly resKey: Uint8Array,
    private readonly context: E2eeContext,
  ) {}

  encrypt(event: { type: string }): E2eeEvent {
    const seq = this.#seq++;
    const json = padJson(JSON.stringify(event), E2EE_EVENT_PAD_BLOCK);
    return { type: "e2ee", seq, ct: seal(this.resKey, nonceFor(seq), replyAad(this.context, seq), json) };
  }
}

/** The buyer's end of one reply. It throws at the first event that is not the next one of the seller. */
export class E2eeResponseDecryptor {
  #seq = 0;

  constructor(
    private readonly resKey: Uint8Array,
    private readonly context: E2eeContext,
  ) {}

  /** Returns the event's JSON value, which is still to be checked like any other event. */
  decrypt(value: unknown): unknown {
    // Counted before the checks, so that no second event can take the place of a refused one.
    const seq = this.#seq++;
    const event = typeof value === "object" && value !== null ? (value as Partial<E2eeEvent>) : {};
    if (event.type !== "e2ee") throw new E2eeError("The reply holds an event that is not encrypted");
    if (event.seq !== seq) throw new E2eeError(`Event ${seq} of the reply is missing or out of order`);
    return parseJson(open(this.resKey, nonceFor(seq), replyAad(this.context, seq), event.ct));
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/** `error.e2ee`: what only the buyer may read of a refusal. */
export interface E2eeErrorDetails {
  v: typeof E2EE_VERSION;
  nonce: string;
  ct: string;
}

/**
 * The nonce has to be random. The same request can be sent again and refused for another reason, and
 * a counter would then start over with the same key. Only test vectors bring their own.
 *
 * `padBlock` hides how long the details are, as spaces at the end of their JSON.
 */
export function encryptErrorDetails(
  errKey: Uint8Array,
  context: E2eeContext,
  code: string,
  details: JsonRecord,
  nonce: Uint8Array = randomBytes(NONCE_LEN),
  padBlock = 1,
): E2eeErrorDetails {
  const json = padJson(JSON.stringify(details), padBlock);
  return {
    v: E2EE_VERSION,
    nonce: Buffer.from(nonce).toString("base64"),
    ct: seal(errKey, nonce, errorAad(context, code), json),
  };
}

/** Throws unless the seller made `value` for this very request, and for an error with this `code`. */
export function decryptErrorDetails(
  errKey: Uint8Array,
  context: E2eeContext,
  code: string,
  value: unknown,
): JsonRecord {
  const raw = typeof value === "object" && value !== null ? (value as Partial<E2eeErrorDetails>) : {};
  const nonce = fromBase64(raw.nonce);
  if (raw.v !== E2EE_VERSION || nonce?.length !== NONCE_LEN) {
    throw new E2eeError("The encrypted part of the error is malformed");
  }
  const details = parseJson(open(errKey, nonce, errorAad(context, code), raw.ct));
  return readRecord(details, "error.e2ee");
}
