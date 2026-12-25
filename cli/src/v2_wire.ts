/**
 * Starcast v2 wire formats: the three buyer-signed payment messages, byte for byte as
 * `starcast-channels` checks them on Soroban, the canonical JSON that receipts and manifests are
 * signed over, and exact nanodollar metering.
 *
 * All integers are big-endian, and Ed25519 signs these buffers directly.
 *
 *   ReserveAuth (208 bytes)            TopUpAuth (164 bytes)             SpendingAuth (200 bytes)
 *   0    "STARCAST_V2_RSV1"            0    "STARCAST_V2_TOP1"           0    "STARCAST_V2_SPD1"
 *   16   network_id                    16   network_id                   16   network_id
 *   48   channels_contract_id_32       48   channels_contract_id_32      48   channels_contract_id_32
 *   80   buyer_xdr_hash                80   channel_id                   80   channel_id
 *   112  seller_xdr_hash               112  new_reserved_stroops i128    112  seq u64
 *   144  channel_id                    128  deadline_ledger u32          120  cumulative_amount i128
 *   176  max_amount_stroops i128       132  seller_xdr_hash              136  usage_hash
 *   192  deadline_ledger u32                                             168  receipt_hash
 *   196  session_ttl_ledgers u32
 *   200  reserve_nonce u64
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign as cryptoSign,
  verify as cryptoVerify,
  type KeyObject,
} from "node:crypto";
import { Address, Keypair, StrKey } from "@stellar/stellar-sdk";

export const RESERVE_AUTH_TAG = "STARCAST_V2_RSV1";
export const RESERVE_AUTH_LEN = 208;
export const TOP_UP_AUTH_TAG = "STARCAST_V2_TOP1";
export const TOP_UP_AUTH_LEN = 164;
export const SPENDING_AUTH_TAG = "STARCAST_V2_SPD1";
export const SPENDING_AUTH_LEN = 200;
export const CHANNEL_SALT_LEN = 16;

export const MAX_U32 = 0xffff_ffff;
export const MAX_U64 = (1n << 64n) - 1n;
export const MAX_I128 = (1n << 127n) - 1n;

/** Largest request body that a seller or a directory reads. */
export const MAX_BODY_BYTES = 16 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Readers for untrusted JSON
// ---------------------------------------------------------------------------

/** Untrusted input that does not have the shape it must have. The message names the field. */
export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

export type JsonRecord = Record<string, unknown>;

export function readRecord(value: unknown, label: string): JsonRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError(`${label} must be a JSON object`);
  }
  return value as JsonRecord;
}

export function readArray(value: unknown, label: string, maxLength: number): unknown[] {
  if (!Array.isArray(value)) throw new ValidationError(`${label} must be an array`);
  if (value.length > maxLength) {
    throw new ValidationError(`${label} has ${value.length} entries, at most ${maxLength} are allowed`);
  }
  return value;
}

export function readText(value: unknown, label: string): string {
  if (typeof value !== "string") throw new ValidationError(`${label} must be a string`);
  return value;
}

export function readString(value: unknown, label: string, maxLength = 256): string {
  const text = readText(value, label);
  if (text.length === 0) throw new ValidationError(`${label} must not be empty`);
  if (text.length > maxLength) {
    throw new ValidationError(`${label} is longer than ${maxLength} characters`);
  }
  return text;
}

export function readBoolean(value: unknown, label: string): boolean {
  if (typeof value !== "boolean") throw new ValidationError(`${label} must be true or false`);
  return value;
}

export function readInteger(
  value: unknown,
  label: string,
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ValidationError(`${label} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function readFinite(value: unknown, label: string, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new ValidationError(`${label} must be a number from ${min} to ${max}`);
  }
  return value;
}

/** Lowercase hex of exactly `bytes` bytes. */
export function readHex(value: unknown, label: string, bytes: number): string {
  if (typeof value !== "string" || value.length !== bytes * 2 || !/^[0-9a-f]+$/.test(value)) {
    throw new ValidationError(`${label} must be ${bytes * 2} lowercase hex characters`);
  }
  return value;
}

/** A non-negative integer written as a decimal string, the form of every u64 and i128 in JSON. */
export function readDecimal(value: unknown, label: string, max: bigint): bigint {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]{0,38})$/.test(value)) {
    throw new ValidationError(`${label} must be a non-negative integer written as a decimal string`);
  }
  const parsed = BigInt(value);
  if (parsed > max) throw new ValidationError(`${label} is too large`);
  return parsed;
}

export function readOneOf<T extends string>(value: unknown, label: string, allowed: readonly T[]): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    throw new ValidationError(`${label} must be one of: ${allowed.join(", ")}`);
  }
  return value as T;
}

export function optional<T>(value: unknown, read: (present: unknown) => T): T | undefined {
  return value === undefined || value === null ? undefined : read(value);
}

// ---------------------------------------------------------------------------
// Bytes, hashes and canonical JSON
// ---------------------------------------------------------------------------

function toHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

/** Unlike the v1 helper, this accepts no `0x` prefix and no surrounding blanks. */
export function fromHex(hex: string, expectedLen: number, label: string): Uint8Array {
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

function writeU32BE(out: Uint8Array, offset: number, value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > MAX_U32) {
    throw new RangeError(`${label} is out of u32 range: ${value}`);
  }
  new DataView(out.buffer, out.byteOffset, out.byteLength).setUint32(offset, value);
}

function writeU64BE(out: Uint8Array, offset: number, value: bigint, label: string): void {
  if (value < 0n || value > MAX_U64) throw new RangeError(`${label} is out of u64 range: ${value}`);
  new DataView(out.buffer, out.byteOffset, out.byteLength).setBigUint64(offset, value);
}

/** Two's complement, so the bytes also match the contract for amounts that it then refuses. */
function writeI128BE(out: Uint8Array, offset: number, value: bigint, label: string): void {
  if (value < -MAX_I128 - 1n || value > MAX_I128) {
    throw new RangeError(`${label} is out of i128 range: ${value}`);
  }
  const unsigned = BigInt.asUintN(128, value);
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
    const record = value as JsonRecord;
    const members = Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${members.join(",")}}`;
  }
  throw new TypeError(`Canonical JSON cannot hold a ${typeof value}`);
}

export function canonicalHashHex(value: unknown): string {
  return toHex(sha256(canonicalJson(value)));
}

// ---------------------------------------------------------------------------
// Ed25519
// ---------------------------------------------------------------------------

const PKCS8_SEED_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_KEY_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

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
  unsigned[31] &= 0x7f;
  return SMALL_ORDER_POINTS.has(toHex(unsigned));
}

/** Signs exactly the bytes it is given, as `ed25519_verify` on Soroban checks them. */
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
    this.publicKeyHex = toHex(raw);
    this.stellarAddress = StrKey.encodeEd25519PublicKey(raw);
  }

  static random(): Ed25519Signer {
    return new Ed25519Signer(randomBytes(32));
  }

  static fromSeedHex(seedHex: string): Ed25519Signer {
    return new Ed25519Signer(fromHex(seedHex, 32, "Ed25519 seed"));
  }

  static fromKeypair(keypair: Keypair): Ed25519Signer {
    return new Ed25519Signer(keypair.rawSecretKey());
  }

  signHex(message: Uint8Array): string {
    return toHex(cryptoSign(null, message, this.#key));
  }
}

/** Never throws: a malformed key or signature is simply not valid. */
export function verifyEd25519(
  publicKeyHex: string,
  message: Uint8Array,
  signatureHex: string,
): boolean {
  try {
    const publicKey = fromHex(publicKeyHex, 32, "public key");
    const signature = fromHex(signatureHex, 64, "signature");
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

/** Signs `tag || SHA-256(canonicalJson(value without "sig"))`, the form of every signed JSON object. */
export function signedJsonBytes(tag: string, value: object): Uint8Array {
  const { sig: _sig, ...unsigned } = value as JsonRecord;
  return Buffer.concat([Buffer.from(tag, "ascii"), sha256(canonicalJson(unsigned))]);
}

// ---------------------------------------------------------------------------
// Payment messages
// ---------------------------------------------------------------------------

/** `ScVal::Address(ScAddress::Contract(..))`: two u32 discriminants, then the contract hash. */
const CONTRACT_ADDRESS_XDR_PREFIX = "0000001200000001";

/** The network and `starcast-channels` contract that a signature is good for. */
export interface WireDomain {
  readonly networkIdHex: string;
  /** `C...` */
  readonly channelsContractId: string;
}

export interface ReserveAuthFields {
  buyer: string;
  seller: string;
  channelIdHex: string;
  /**
   * What `computeChannelId` made the ID from. The signature does not cover it: the seller passes it
   * to the contract, which refuses an ID that it does not lead to.
   */
  channelSaltHex: string;
  maxAmountStroops: bigint;
  /** The seller must open the channel by this ledger. */
  deadlineLedger: number;
  sessionTtlLedgers: number;
  /** At least the buyer's `reserve_nonce_floor`. The channel ID, not the nonce, makes it single-use. */
  reserveNonce: bigint;
}

export interface TopUpAuthFields {
  channelIdHex: string;
  newReservedStroops: bigint;
  deadlineLedger: number;
  seller: string;
}

export interface SpendingAuthFields {
  channelIdHex: string;
  /** Starts at 1 and only rises. */
  seq: bigint;
  cumulativeAmountStroops: bigint;
  usageHashHex: string;
  receiptHashHex: string;
}

export type Signed<T> = Readonly<T> & { readonly signatureHex: string };
export type SignedReserveAuth = Signed<ReserveAuthFields>;
export type SignedTopUpAuth = Signed<TopUpAuthFields>;
export type SignedSpendingAuth = Signed<SpendingAuthFields>;

/** A signature made for another network or another contract. */
export class WrongDomainError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WrongDomainError";
  }
}

function addressXdr(address: string): Uint8Array {
  return Address.fromString(address).toScVal().toXDR();
}

/** `SHA-256(address.to_xdr())`: over 44 bytes for `G...` accounts, 40 for `C...` contracts. */
export function addrXdrHash(address: string): Uint8Array {
  return sha256(addressXdr(address));
}

export function extractContractId32(contractId: string): Uint8Array {
  const xdr = addressXdr(contractId);
  if (xdr.length !== 40 || toHex(xdr.subarray(0, 8)) !== CONTRACT_ADDRESS_XDR_PREFIX) {
    throw new RangeError(`${contractId} is not a contract address (C...)`);
  }
  return Uint8Array.from(xdr.subarray(8));
}

export function createWireDomain(networkPassphrase: string, channelsContractId: string): WireDomain {
  extractContractId32(channelsContractId);
  return { networkIdHex: toHex(sha256(networkPassphrase)), channelsContractId };
}

/** `SHA-256(buyer_pk || seller_xdr_hash || salt)`. */
export function computeChannelId(buyerPkHex: string, seller: string, salt: Uint8Array): string {
  if (salt.length !== CHANNEL_SALT_LEN) {
    throw new RangeError(`Channel salt must be ${CHANNEL_SALT_LEN} bytes, got ${salt.length}`);
  }
  return toHex(sha256(fromHex(buyerPkHex, 32, "buyer key"), addrXdrHash(seller), salt));
}

function startPreimage(tag: string, length: number, domain: WireDomain): Uint8Array {
  const out = new Uint8Array(length);
  out.set(Buffer.from(tag, "ascii"), 0);
  out.set(fromHex(domain.networkIdHex, 32, "network_id"), 16);
  out.set(extractContractId32(domain.channelsContractId), 48);
  return out;
}

export function buildReserveAuthPreimage(domain: WireDomain, auth: ReserveAuthFields): Uint8Array {
  const out = startPreimage(RESERVE_AUTH_TAG, RESERVE_AUTH_LEN, domain);
  out.set(addrXdrHash(auth.buyer), 80);
  out.set(addrXdrHash(auth.seller), 112);
  out.set(fromHex(auth.channelIdHex, 32, "channel_id"), 144);
  writeI128BE(out, 176, auth.maxAmountStroops, "max_amount_stroops");
  writeU32BE(out, 192, auth.deadlineLedger, "deadline_ledger");
  writeU32BE(out, 196, auth.sessionTtlLedgers, "session_ttl_ledgers");
  writeU64BE(out, 200, auth.reserveNonce, "reserve_nonce");
  return out;
}

export function buildTopUpAuthPreimage(domain: WireDomain, auth: TopUpAuthFields): Uint8Array {
  const out = startPreimage(TOP_UP_AUTH_TAG, TOP_UP_AUTH_LEN, domain);
  out.set(fromHex(auth.channelIdHex, 32, "channel_id"), 80);
  writeI128BE(out, 112, auth.newReservedStroops, "new_reserved_stroops");
  writeU32BE(out, 128, auth.deadlineLedger, "deadline_ledger");
  out.set(addrXdrHash(auth.seller), 132);
  return out;
}

export function buildSpendingAuthPreimage(domain: WireDomain, auth: SpendingAuthFields): Uint8Array {
  const out = startPreimage(SPENDING_AUTH_TAG, SPENDING_AUTH_LEN, domain);
  out.set(fromHex(auth.channelIdHex, 32, "channel_id"), 80);
  writeU64BE(out, 112, auth.seq, "seq");
  writeI128BE(out, 120, auth.cumulativeAmountStroops, "cumulative_amount_stroops");
  out.set(fromHex(auth.usageHashHex, 32, "usage_hash"), 136);
  out.set(fromHex(auth.receiptHashHex, 32, "receipt_hash"), 168);
  return out;
}

export function signReserveAuth(
  signer: Ed25519Signer,
  domain: WireDomain,
  auth: ReserveAuthFields,
): SignedReserveAuth {
  return { ...auth, signatureHex: signer.signHex(buildReserveAuthPreimage(domain, auth)) };
}

export function signTopUpAuth(
  signer: Ed25519Signer,
  domain: WireDomain,
  auth: TopUpAuthFields,
): SignedTopUpAuth {
  return { ...auth, signatureHex: signer.signHex(buildTopUpAuthPreimage(domain, auth)) };
}

export function signSpendingAuth(
  signer: Ed25519Signer,
  domain: WireDomain,
  auth: SpendingAuthFields,
): SignedSpendingAuth {
  return { ...auth, signatureHex: signer.signHex(buildSpendingAuthPreimage(domain, auth)) };
}

export function verifyReserveAuth(
  buyerPkHex: string,
  domain: WireDomain,
  auth: SignedReserveAuth,
): boolean {
  return verifyEd25519(buyerPkHex, buildReserveAuthPreimage(domain, auth), auth.signatureHex);
}

export function verifyTopUpAuth(
  buyerPkHex: string,
  domain: WireDomain,
  auth: SignedTopUpAuth,
): boolean {
  return verifyEd25519(buyerPkHex, buildTopUpAuthPreimage(domain, auth), auth.signatureHex);
}

export function verifySpendingAuth(
  buyerPkHex: string,
  domain: WireDomain,
  auth: SignedSpendingAuth,
): boolean {
  return verifyEd25519(buyerPkHex, buildSpendingAuthPreimage(domain, auth), auth.signatureHex);
}

// ---------------------------------------------------------------------------
// JSON forms, as sent in headers and bodies. u64 and i128 are decimal strings.
// ---------------------------------------------------------------------------

interface DomainJson {
  network_id: string;
  channels_contract_id: string;
}

export interface ReserveAuthJson extends DomainJson {
  buyer: string;
  seller: string;
  channel_id: string;
  channel_salt: string;
  max_amount_stroops: string;
  deadline_ledger: number;
  session_ttl_ledgers: number;
  reserve_nonce: string;
  sig: string;
}

export interface TopUpAuthJson extends DomainJson {
  channel_id: string;
  new_reserved_stroops: string;
  deadline_ledger: number;
  seller: string;
  sig: string;
}

export interface SpendingAuthJson extends DomainJson {
  channel_id: string;
  seq: string;
  cumulative_amount_stroops: string;
  usage_hash: string;
  receipt_hash: string;
  sig: string;
}

function domainJson(domain: WireDomain): DomainJson {
  return { network_id: domain.networkIdHex, channels_contract_id: domain.channelsContractId };
}

function checkDomain(domain: WireDomain, raw: JsonRecord): void {
  if (raw.network_id !== domain.networkIdHex) {
    throw new WrongDomainError("This was signed for another Stellar network");
  }
  if (raw.channels_contract_id !== domain.channelsContractId) {
    throw new WrongDomainError(`This was not signed for channels contract ${domain.channelsContractId}`);
  }
}

function readAddress(value: unknown, label: string): string {
  const address = readString(value, label, 64);
  // Only accounts and contracts can pay or be paid. `Address` also takes `L...` and `B...`.
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
    throw new ValidationError(`${label} is not a Stellar account (G...) or contract (C...)`);
  }
  return address;
}

export function reserveAuthToJson(domain: WireDomain, auth: SignedReserveAuth): ReserveAuthJson {
  return {
    ...domainJson(domain),
    buyer: auth.buyer,
    seller: auth.seller,
    channel_id: auth.channelIdHex,
    channel_salt: auth.channelSaltHex,
    max_amount_stroops: auth.maxAmountStroops.toString(),
    deadline_ledger: auth.deadlineLedger,
    session_ttl_ledgers: auth.sessionTtlLedgers,
    reserve_nonce: auth.reserveNonce.toString(),
    sig: auth.signatureHex,
  };
}

export function reserveAuthFromJson(domain: WireDomain, value: unknown): SignedReserveAuth {
  const raw = readRecord(value, "reserve");
  checkDomain(domain, raw);
  return {
    buyer: readAddress(raw.buyer, "reserve.buyer"),
    seller: readAddress(raw.seller, "reserve.seller"),
    channelIdHex: readHex(raw.channel_id, "reserve.channel_id", 32),
    channelSaltHex: readHex(raw.channel_salt, "reserve.channel_salt", CHANNEL_SALT_LEN),
    maxAmountStroops: readDecimal(raw.max_amount_stroops, "reserve.max_amount_stroops", MAX_I128),
    deadlineLedger: readInteger(raw.deadline_ledger, "reserve.deadline_ledger", 0, MAX_U32),
    sessionTtlLedgers: readInteger(raw.session_ttl_ledgers, "reserve.session_ttl_ledgers", 0, MAX_U32),
    reserveNonce: readDecimal(raw.reserve_nonce, "reserve.reserve_nonce", MAX_U64),
    signatureHex: readHex(raw.sig, "reserve.sig", 64),
  };
}

export function topUpAuthToJson(domain: WireDomain, auth: SignedTopUpAuth): TopUpAuthJson {
  return {
    ...domainJson(domain),
    channel_id: auth.channelIdHex,
    new_reserved_stroops: auth.newReservedStroops.toString(),
    deadline_ledger: auth.deadlineLedger,
    seller: auth.seller,
    sig: auth.signatureHex,
  };
}

export function topUpAuthFromJson(domain: WireDomain, value: unknown): SignedTopUpAuth {
  const raw = readRecord(value, "topup");
  checkDomain(domain, raw);
  return {
    channelIdHex: readHex(raw.channel_id, "topup.channel_id", 32),
    newReservedStroops: readDecimal(raw.new_reserved_stroops, "topup.new_reserved_stroops", MAX_I128),
    deadlineLedger: readInteger(raw.deadline_ledger, "topup.deadline_ledger", 0, MAX_U32),
    seller: readAddress(raw.seller, "topup.seller"),
    signatureHex: readHex(raw.sig, "topup.sig", 64),
  };
}

export function spendingAuthToJson(domain: WireDomain, auth: SignedSpendingAuth): SpendingAuthJson {
  return {
    ...domainJson(domain),
    channel_id: auth.channelIdHex,
    seq: auth.seq.toString(),
    cumulative_amount_stroops: auth.cumulativeAmountStroops.toString(),
    usage_hash: auth.usageHashHex,
    receipt_hash: auth.receiptHashHex,
    sig: auth.signatureHex,
  };
}

export function spendingAuthFromJson(domain: WireDomain, value: unknown): SignedSpendingAuth {
  const raw = readRecord(value, "voucher");
  checkDomain(domain, raw);
  return {
    channelIdHex: readHex(raw.channel_id, "voucher.channel_id", 32),
    seq: readDecimal(raw.seq, "voucher.seq", MAX_U64),
    cumulativeAmountStroops: readDecimal(
      raw.cumulative_amount_stroops,
      "voucher.cumulative_amount_stroops",
      MAX_I128,
    ),
    usageHashHex: readHex(raw.usage_hash, "voucher.usage_hash", 32),
    receiptHashHex: readHex(raw.receipt_hash, "voucher.receipt_hash", 32),
    signatureHex: readHex(raw.sig, "voucher.sig", 64),
  };
}

// ---------------------------------------------------------------------------
// Metering
// ---------------------------------------------------------------------------

/** Rates are whole nanodollars per token: 1 nUSD per token is $0.001 per million tokens. */
export const NUSD_PER_STROOP = 100n;

export interface TokenRates {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

export interface PricingNusd extends TokenRates {
  /** Total input tokens above which `long_context` applies to the whole turn. 0 turns it off. */
  long_context_threshold: number;
  long_context?: TokenRates;
}

/**
 * Tokens of one turn, each counted once: `input_tokens` leaves out cached tokens, and
 * `output_tokens` leaves out reasoning.
 */
export interface Usage {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

export const ZERO_USAGE: Readonly<Usage> = Object.freeze({
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
});

/** $1 per token. Far above any real price, and it keeps every rate a small exact number. */
const MAX_RATE_NUSD = 1_000_000_000;
const MAX_TOKENS_PER_TURN = 1_000_000_000;

function readRates(raw: JsonRecord, label: string): TokenRates {
  return {
    input: readInteger(raw.input, `${label}.input`, 0, MAX_RATE_NUSD),
    cache_read: readInteger(raw.cache_read, `${label}.cache_read`, 0, MAX_RATE_NUSD),
    cache_write: readInteger(raw.cache_write, `${label}.cache_write`, 0, MAX_RATE_NUSD),
    output: readInteger(raw.output, `${label}.output`, 0, MAX_RATE_NUSD),
  };
}

export function readPricing(value: unknown, label = "pricing_nusd"): PricingNusd {
  const raw = readRecord(value, label);
  const threshold = readInteger(raw.long_context_threshold ?? 0, `${label}.long_context_threshold`);
  const pricing: PricingNusd = { ...readRates(raw, label), long_context_threshold: threshold };
  if (threshold > 0) {
    pricing.long_context = readRates(
      readRecord(raw.long_context, `${label}.long_context`),
      `${label}.long_context`,
    );
  }
  return pricing;
}

export function readUsage(value: unknown, label = "usage"): Usage {
  const raw = readRecord(value, label);
  const count = (name: keyof Usage) =>
    readInteger(raw[name], `${label}.${name}`, 0, MAX_TOKENS_PER_TURN);
  return {
    input_tokens: count("input_tokens"),
    cache_read_tokens: count("cache_read_tokens"),
    cache_write_tokens: count("cache_write_tokens"),
    output_tokens: count("output_tokens"),
    reasoning_tokens: count("reasoning_tokens"),
  };
}

export function totalInputTokens(usage: Usage): number {
  return usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
}

export function totalOutputTokens(usage: Usage): number {
  return usage.output_tokens + usage.reasoning_tokens;
}

export function turnNanodollars(usage: Usage, pricing: PricingNusd): bigint {
  const long =
    pricing.long_context_threshold > 0 && totalInputTokens(usage) > pricing.long_context_threshold;
  const rates = long && pricing.long_context ? pricing.long_context : pricing;
  return (
    BigInt(usage.input_tokens) * BigInt(rates.input) +
    BigInt(usage.cache_read_tokens) * BigInt(rates.cache_read) +
    BigInt(usage.cache_write_tokens) * BigInt(rates.cache_write) +
    BigInt(totalOutputTokens(usage)) * BigInt(rates.output)
  );
}

export function nanodollarsToStroopsCeil(nusd: bigint): bigint {
  if (nusd < 0n) throw new RangeError(`Nanodollars cannot be negative: ${nusd}`);
  return (nusd + NUSD_PER_STROOP - 1n) / NUSD_PER_STROOP;
}

/** Fewer bytes per token than text or code in practice, so the estimate errs on the high side. */
const MIN_BYTES_PER_TOKEN = 3;

/**
 * The most one turn is expected to cost, from the size of its request body. A seller holds this
 * much of the reserve free before it starts the turn, so it must use this same formula.
 */
export function turnCeilingNanodollars(
  bodyBytes: number,
  maxOutputTokens: number,
  pricing: PricingNusd,
): bigint {
  const tokens = Math.ceil(bodyBytes / MIN_BYTES_PER_TOKEN);
  const output = { ...ZERO_USAGE, output_tokens: maxOutputTokens };
  const fresh = turnNanodollars({ ...output, input_tokens: tokens }, pricing);
  const cached = turnNanodollars({ ...output, cache_write_tokens: tokens }, pricing);
  return fresh > cached ? fresh : cached;
}

/** Input tokens a chat template and tool preamble may add on top of the request's own bytes. */
const TEMPLATE_TOKEN_ALLOWANCE = 4_096;

/** The most input a seller may bill for a body: a token is at least one byte. */
export function maxBillableInputTokens(bodyBytes: number): number {
  return bodyBytes + TEMPLATE_TOKEN_ALLOWANCE;
}

/**
 * The running total of one channel. Only the total is rounded, so rounding never costs a buyer
 * more than one stroop per channel.
 */
export class ChannelMeter {
  #cumulativeNusd: bigint;

  constructor(cumulativeNusd = 0n) {
    if (cumulativeNusd < 0n) throw new RangeError("Cumulative nanodollars cannot be negative");
    this.#cumulativeNusd = cumulativeNusd;
  }

  get cumulativeNusd(): bigint {
    return this.#cumulativeNusd;
  }

  get cumulativeStroops(): bigint {
    return nanodollarsToStroopsCeil(this.#cumulativeNusd);
  }

  /** Adds one turn and returns what it cost in nanodollars. */
  addTurn(usage: Usage, pricing: PricingNusd): bigint {
    const turn = turnNanodollars(usage, pricing);
    this.#cumulativeNusd += turn;
    return turn;
  }
}
