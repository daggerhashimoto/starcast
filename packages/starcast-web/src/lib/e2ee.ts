/**
 * `STARCAST_E2EE_V1` in the browser: encrypts a request and its reply between buyer and seller, so
 * that the directory and any proxy on the way see only ciphertext. WebCrypto only.
 *
 * Both sides derive four keys from X25519 keys: a new one of the buyer for every request, and the one
 * in the seller's signed manifest.
 *
 *   salt     = SHA-256(buyer_x25519_pk || seller_x25519_pk)
 *   reqKey   {"v":1,"ct":"..."}                 the request, nonce 0
 *   resKey   {"type":"e2ee","seq":n,"ct":"..."} each event of the reply, nonce n = 0, 1, 2, ...
 *   errKey   {"v":1,"nonce":"...","ct":"..."}   `error.e2ee` of a refusal, with a random nonce
 *   hashKey  HMAC-SHA256 of the reply and of the prices, which vouchers and headers would otherwise
 *            let anyone guess
 *
 * `ct` is base64(AES-256-GCM ciphertext || 16-byte tag). The tag also covers the channel, the request
 * ID, the seller and `seq`, so nothing can be moved, repeated or left out in the middle. A cut at the
 * end of a reply shows only by the missing receipt, which `BrowserBuyerChannel` checks.
 */

import {
  bytesToHex,
  concat,
  fromBase64,
  hexToBytes,
  randomBytes,
  rethrowUnsupported,
  sha256,
  sha256Hex,
  subtle,
  toBase64,
  utf8,
  utf8Length,
} from "./bytes.js";
import { decodeHeaderJson, encodeHeaderJson } from "./headers.js";
import { type JsonRecord, ValidationError, readHex, readRecord } from "./validate.js";

export const E2EE_HEADER = "x-starcast-e2ee";
export const E2EE_VERSION = 1;
/** Value of `E2EE_HEADER` on a reply that is encrypted. */
export const E2EE_REPLY = "1";
/** Events are padded to a multiple of this many bytes, so that their sizes do not show each token's. */
export const E2EE_EVENT_PAD_BLOCK = 64;
/** Largest request body that a seller or a directory reads. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

const TAG = "STARCAST_E2EE_V1";
const KEY_LEN = 32;
const AUTH_TAG_LEN = 16;
const NONCE_LEN = 12;
const X25519 = "X25519";
const X25519_PKCS8_PREFIX = hexToBytes("302e020100300506032b656e04220420", 16, "PKCS8 prefix");
const X25519_SPKI_PREFIX = hexToBytes("302a300506032b656e032100", 12, "SPKI prefix");

/** Something was not encrypted, or not by the other side, or not for this place in the stream. */
export class E2eeError extends Error {
  constructor(
    /**
     * - `bad_key`: no secret can be agreed on with this key.
     * - `downgraded`: something that has to be encrypted is not.
     * - `bad_message`: it was changed, moved, repeated, or left out.
     */
    readonly reason: "bad_key" | "downgraded" | "bad_message",
    message: string,
  ) {
    super(message);
    this.name = "E2eeError";
  }
}

// ---------------------------------------------------------------------------
// Keys
// ---------------------------------------------------------------------------

/**
 * The X25519 points of order 8 or less, without the top bit, which X25519 ignores. With one of them
 * the shared secret is zero, whatever the private key.
 */
const SMALL_ORDER_POINTS = new Set([
  "0000000000000000000000000000000000000000000000000000000000000000",
  "0100000000000000000000000000000000000000000000000000000000000000",
  "e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800",
  "5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157",
  "ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "edffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
  "eeffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
]);

/** 64 lowercase hex characters, and a point that leads to a secret. */
export function readX25519PublicKey(value: unknown, label: string): string {
  const key = readHex(value, label, KEY_LEN);
  const raw = hexToBytes(key, KEY_LEN, label);
  raw[31]! &= 0x7f;
  if (SMALL_ORDER_POINTS.has(bytesToHex(raw))) throw new ValidationError(`${label} must not be a point of small order`);
  return key;
}

/** Holds a private key that cannot be read back out of it. */
export interface X25519KeyPair {
  readonly publicKeyHex: string;
  /** Throws for a public key that would make the secret known to everybody (RFC 7748, section 6.1). */
  deriveSharedSecret(peerPkHex: string): Promise<Uint8Array>;
}

/** A pair for one request. Its private half is gone once nothing refers to it. */
export async function generateX25519KeyPair(): Promise<X25519KeyPair> {
  try {
    const pair = (await subtle().generateKey(X25519, false, ["deriveBits"])) as CryptoKeyPair;
    return keyPairOf(pair.privateKey, await exportX25519PublicKey(pair.publicKey));
  } catch (err) {
    rethrowUnsupported(err);
    throw err;
  }
}

/** For test vectors. Real private keys are random and never leave WebCrypto. */
export async function x25519KeyPairFromPrivateHex(privateKeyHex: string): Promise<X25519KeyPair> {
  const pkcs8 = concat(X25519_PKCS8_PREFIX, hexToBytes(privateKeyHex, KEY_LEN, "X25519 private key"));
  // WebCrypto gives the public key only along with a private key that may be exported.
  const readable = await subtle().importKey("pkcs8", pkcs8, X25519, true, ["deriveBits"]);
  const { x } = await subtle().exportKey("jwk", readable);
  const publicKey = await subtle().importKey("jwk", { kty: "OKP", crv: X25519, x }, X25519, true, []);
  const privateKey = await subtle().importKey("pkcs8", pkcs8, X25519, false, ["deriveBits"]);
  return keyPairOf(privateKey, await exportX25519PublicKey(publicKey));
}

/** The raw 32 bytes, as hex. */
export async function exportX25519PublicKey(key: CryptoKey): Promise<string> {
  const spki = new Uint8Array(await subtle().exportKey("spki", key));
  return bytesToHex(spki.subarray(X25519_SPKI_PREFIX.length));
}

export function importX25519PublicKey(publicKeyHex: string): Promise<CryptoKey> {
  const raw = hexToBytes(readX25519PublicKey(publicKeyHex, "The X25519 public key"), KEY_LEN, "public key");
  return subtle().importKey("spki", concat(X25519_SPKI_PREFIX, raw), X25519, false, []);
}

function keyPairOf(privateKey: CryptoKey, publicKeyHex: string): X25519KeyPair {
  return {
    publicKeyHex,
    async deriveSharedSecret(peerPkHex) {
      let secret: Uint8Array;
      try {
        const peer = await importX25519PublicKey(peerPkHex);
        secret = new Uint8Array(await subtle().deriveBits({ name: X25519, public: peer }, privateKey, 8 * KEY_LEN));
      } catch (err) {
        rethrowUnsupported(err);
        throw new E2eeError("bad_key", "The X25519 public key is not safe to use");
      }
      if (secret.length !== KEY_LEN || secret.every((byte) => byte === 0)) {
        throw new E2eeError("bad_key", "The X25519 public key is not safe to use");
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

export async function deriveE2eeKeys(input: {
  sharedSecret: Uint8Array;
  buyerPkHex: string;
  sellerPkHex: string;
  channelIdHex: string;
  requestId: string;
}): Promise<E2eeKeys> {
  const salt = await sha256(
    hexToBytes(input.buyerPkHex, KEY_LEN, "buyer X25519 key"),
    hexToBytes(input.sellerPkHex, KEY_LEN, "seller X25519 key"),
  );
  const secret = await subtle().importKey("raw", input.sharedSecret, "HKDF", false, ["deriveBits"]);
  const derive = async (purpose: string, length: number) => {
    const info = utf8(`${TAG}|${purpose}${input.channelIdHex}|${input.requestId}`);
    return new Uint8Array(
      await subtle().deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, secret, 8 * length),
    );
  };
  const [okm, hashKey, errKey] = await Promise.all([
    derive("", 2 * KEY_LEN),
    derive("hash|", KEY_LEN),
    derive("err|", KEY_LEN),
  ]);
  return { reqKey: okm.slice(0, KEY_LEN), resKey: okm.slice(KEY_LEN), hashKey, errKey };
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

const place = (c: E2eeContext) => `${c.channelIdHex}:${c.requestId}:${c.sellerEd25519Pk}`;
const requestAad = (c: E2eeContext) => `${TAG}:req:${place(c)}`;
const replyAad = (c: E2eeContext, seq: number) => `${TAG}:res:${place(c)}:${seq}`;
const errorAad = (c: E2eeContext, code: string) => `${TAG}:err:${place(c)}:${code}`;

function nonceFor(seq: number): Uint8Array {
  if (!Number.isSafeInteger(seq) || seq < 0) throw new RangeError(`No nonce can be made from ${seq}`);
  const nonce = new Uint8Array(NONCE_LEN);
  new DataView(nonce.buffer).setBigUint64(4, BigInt(seq));
  return nonce;
}

/** Spaces at the end mean nothing in JSON, so whoever decrypts it need not know about them. */
function padJson(json: string, block: number): string {
  const over = utf8Length(json) % block;
  return over === 0 ? json : json + " ".repeat(block - over);
}

const gcm = (iv: Uint8Array, aad: string) => ({
  name: "AES-GCM",
  iv,
  additionalData: utf8(aad),
  tagLength: 8 * AUTH_TAG_LEN,
});

const importAesKey = (key: Uint8Array) =>
  subtle().importKey("raw", key, "AES-GCM", false, ["encrypt", "decrypt"]);

async function seal(key: Uint8Array, nonce: Uint8Array, aad: string, text: string): Promise<string> {
  const sealed = await subtle().encrypt(gcm(nonce, aad), await importAesKey(key), utf8(text));
  return toBase64(new Uint8Array(sealed));
}

async function open(key: Uint8Array, nonce: Uint8Array, aad: string, ct: unknown): Promise<string> {
  const raw = fromBase64(ct);
  if (!raw || raw.length < AUTH_TAG_LEN) {
    throw new E2eeError("bad_message", "The ciphertext is not valid base64");
  }
  try {
    const plain = await subtle().decrypt(gcm(nonce, aad), await importAesKey(key), raw);
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    throw new E2eeError("bad_message", "The ciphertext was changed, or is for another key, request or place");
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new E2eeError("bad_message", "The message is not valid JSON");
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

/** `RequestAuth.e2ee_hash`: SHA-256 of the header value exactly as it is sent. */
export function e2eeHashHex(rawHeaderValue: string): Promise<string> {
  return sha256Hex(rawHeaderValue);
}

const wireBodyOf = (ct: string) => JSON.stringify({ v: E2EE_VERSION, ct });

/** Longest request that still fits into `MAX_BODY_BYTES` once it is encrypted, 12,582,884 bytes. */
export const MAX_E2EE_REQUEST_BYTES =
  3 * Math.floor((MAX_BODY_BYTES - wireBodyOf("").length) / 4) - AUTH_TAG_LEN;

/** Returns the body to send. Base64 makes it a third longer than `plaintextBody`. */
export async function encryptInferRequest(
  reqKey: Uint8Array,
  context: E2eeContext,
  plaintextBody: string,
): Promise<string> {
  if (utf8Length(plaintextBody) > MAX_E2EE_REQUEST_BYTES) {
    throw new ValidationError(`The request is above ${MAX_E2EE_REQUEST_BYTES} bytes, too long to be encrypted`);
  }
  return wireBodyOf(await seal(reqKey, nonceFor(0), requestAad(context), plaintextBody));
}

/** The seller's side of `encryptInferRequest`. */
export async function decryptInferRequest(
  reqKey: Uint8Array,
  context: E2eeContext,
  wireBody: string,
): Promise<string> {
  const raw = readRecord(parseJson(wireBody), "body");
  checkVersion(raw.v, "body.v");
  return open(reqKey, nonceFor(0), requestAad(context), raw.ct);
}

/**
 * Starts one encrypted call to a seller: a new key pair, the header that names it and the keys for
 * both directions. Call it again when the same request is sent again.
 */
export async function startE2eeCall(
  sellerPkHex: string,
  context: E2eeContext,
): Promise<{ header: string; turn: E2eeTurn }> {
  const buyer = await generateX25519KeyPair();
  const keys = await deriveE2eeKeys({
    sharedSecret: await buyer.deriveSharedSecret(sellerPkHex),
    buyerPkHex: buyer.publicKeyHex,
    sellerPkHex,
    channelIdHex: context.channelIdHex,
    requestId: context.requestId,
  });
  return { header: encodeE2eeHeader(buyer.publicKeyHex, sellerPkHex), turn: { keys, context } };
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

  async encrypt(event: { type: string }): Promise<E2eeEvent> {
    const seq = this.#seq++;
    const json = padJson(JSON.stringify(event), E2EE_EVENT_PAD_BLOCK);
    return { type: "e2ee", seq, ct: await seal(this.resKey, nonceFor(seq), replyAad(this.context, seq), json) };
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
  async decrypt(value: unknown): Promise<unknown> {
    // Counted before the checks, so that no second event can take the place of a refused one.
    const seq = this.#seq++;
    const event = typeof value === "object" && value !== null ? (value as Partial<E2eeEvent>) : {};
    if (event.type !== "e2ee") {
      throw new E2eeError("downgraded", "The reply holds an event that is not encrypted");
    }
    if (event.seq !== seq) {
      throw new E2eeError("bad_message", `Event ${seq} of the reply is missing or out of order`);
    }
    return parseJson(await open(this.resKey, nonceFor(seq), replyAad(this.context, seq), event.ct));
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
 * The seller's side of `decryptErrorDetails`. The nonce has to be random: the same request can be
 * refused twice, and a counter would then start over with the same key. Only test vectors bring one.
 */
export async function encryptErrorDetails(
  errKey: Uint8Array,
  context: E2eeContext,
  code: string,
  details: JsonRecord,
  nonce: Uint8Array = randomBytes(NONCE_LEN),
): Promise<E2eeErrorDetails> {
  return {
    v: E2EE_VERSION,
    nonce: toBase64(nonce),
    ct: await seal(errKey, nonce, errorAad(context, code), JSON.stringify(details)),
  };
}

/** Throws unless the seller made `value` for this very request, and for an error with this `code`. */
export async function decryptErrorDetails(
  errKey: Uint8Array,
  context: E2eeContext,
  code: string,
  value: unknown,
): Promise<JsonRecord> {
  const raw = typeof value === "object" && value !== null ? (value as Partial<E2eeErrorDetails>) : {};
  const nonce = fromBase64(raw.nonce);
  if (raw.v !== E2EE_VERSION || nonce?.length !== NONCE_LEN) {
    throw new E2eeError("bad_message", "The encrypted part of the error is malformed");
  }
  return readRecord(parseJson(await open(errKey, nonce, errorAad(context, code), raw.ct)), "error.e2ee");
}
