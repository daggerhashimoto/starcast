/**
 * The three buyer-signed payment messages, byte for byte as `contracts/starcast-wire` checks them.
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

import { Address, StrKey } from "@stellar/stellar-sdk";
import {
  MAX_I128,
  MAX_U32,
  MAX_U64,
  bytesToHex,
  hexToBytes,
  sha256,
  writeI128BE,
  writeU32BE,
  writeU64BE,
} from "./bytes.js";
import { type Ed25519Signer, verifyEd25519 } from "./keys.js";
import {
  ValidationError,
  readDecimal,
  readHex,
  readInteger,
  readRecord,
  readString,
} from "./validate.js";

export const RESERVE_AUTH_TAG = "STARCAST_V2_RSV1";
export const RESERVE_AUTH_LEN = 208;
export const TOP_UP_AUTH_TAG = "STARCAST_V2_TOP1";
export const TOP_UP_AUTH_LEN = 164;
export const SPENDING_AUTH_TAG = "STARCAST_V2_SPD1";
export const SPENDING_AUTH_LEN = 200;
export const CHANNEL_SALT_LEN = 16;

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
   * The 16 bytes that `channelIdHex` was made from, as hex. They are not signed themselves: the
   * contract gets them beside the reserve and computes the signed ID from them.
   */
  channelSaltHex: string;
  maxAmountStroops: bigint;
  deadlineLedger: number;
  sessionTtlLedgers: number;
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
  if (xdr.length !== 40 || bytesToHex(xdr.subarray(0, 8)) !== CONTRACT_ADDRESS_XDR_PREFIX) {
    throw new RangeError(`${contractId} is not a contract address (C...)`);
  }
  return Uint8Array.from(xdr.subarray(8));
}

export function createWireDomain(networkPassphrase: string, channelsContractId: string): WireDomain {
  extractContractId32(channelsContractId);
  return { networkIdHex: bytesToHex(sha256(networkPassphrase)), channelsContractId };
}

/** `SHA-256(buyer_pk || seller_xdr_hash || salt)`. */
export function computeChannelId(buyerPkHex: string, seller: string, salt: Uint8Array): string {
  if (salt.length !== CHANNEL_SALT_LEN) {
    throw new RangeError(`Channel salt must be ${CHANNEL_SALT_LEN} bytes, got ${salt.length}`);
  }
  return bytesToHex(sha256(hexToBytes(buyerPkHex, 32, "buyer key"), addrXdrHash(seller), salt));
}

/** Whether a reserve's channel ID was made from its own salt, for its seller, by the owner of this key. */
export function hasOwnChannelId(buyerPkHex: string, reserve: ReserveAuthFields): boolean {
  const salt = hexToBytes(reserve.channelSaltHex, CHANNEL_SALT_LEN, "channel_salt");
  return computeChannelId(buyerPkHex, reserve.seller, salt) === reserve.channelIdHex;
}

function startPreimage(tag: string, length: number, domain: WireDomain): Uint8Array {
  const out = new Uint8Array(length);
  out.set(Buffer.from(tag, "ascii"), 0);
  out.set(hexToBytes(domain.networkIdHex, 32, "network_id"), 16);
  out.set(extractContractId32(domain.channelsContractId), 48);
  return out;
}

export function buildReserveAuthPreimage(domain: WireDomain, auth: ReserveAuthFields): Uint8Array {
  const out = startPreimage(RESERVE_AUTH_TAG, RESERVE_AUTH_LEN, domain);
  out.set(addrXdrHash(auth.buyer), 80);
  out.set(addrXdrHash(auth.seller), 112);
  out.set(hexToBytes(auth.channelIdHex, 32, "channel_id"), 144);
  writeI128BE(out, 176, auth.maxAmountStroops, "max_amount_stroops");
  writeU32BE(out, 192, auth.deadlineLedger, "deadline_ledger");
  writeU32BE(out, 196, auth.sessionTtlLedgers, "session_ttl_ledgers");
  writeU64BE(out, 200, auth.reserveNonce, "reserve_nonce");
  return out;
}

export function buildTopUpAuthPreimage(domain: WireDomain, auth: TopUpAuthFields): Uint8Array {
  const out = startPreimage(TOP_UP_AUTH_TAG, TOP_UP_AUTH_LEN, domain);
  out.set(hexToBytes(auth.channelIdHex, 32, "channel_id"), 80);
  writeI128BE(out, 112, auth.newReservedStroops, "new_reserved_stroops");
  writeU32BE(out, 128, auth.deadlineLedger, "deadline_ledger");
  out.set(addrXdrHash(auth.seller), 132);
  return out;
}

export function buildSpendingAuthPreimage(domain: WireDomain, auth: SpendingAuthFields): Uint8Array {
  const out = startPreimage(SPENDING_AUTH_TAG, SPENDING_AUTH_LEN, domain);
  out.set(hexToBytes(auth.channelIdHex, 32, "channel_id"), 80);
  writeU64BE(out, 112, auth.seq, "seq");
  writeI128BE(out, 120, auth.cumulativeAmountStroops, "cumulative_amount_stroops");
  out.set(hexToBytes(auth.usageHashHex, 32, "usage_hash"), 136);
  out.set(hexToBytes(auth.receiptHashHex, 32, "receipt_hash"), 168);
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

function checkDomain(domain: WireDomain, raw: Record<string, unknown>): void {
  if (raw.network_id !== domain.networkIdHex) {
    throw new WrongDomainError("This was signed for another Stellar network");
  }
  if (raw.channels_contract_id !== domain.channelsContractId) {
    throw new WrongDomainError(`This was not signed for channels contract ${domain.channelsContractId}`);
  }
}

/** An account (`G...`) or a contract (`C...`). Nothing else can hold a deposit or be paid. */
export function readAddress(value: unknown, label: string): string {
  const address = readString(value, label, 64);
  if (!StrKey.isValidEd25519PublicKey(address) && !StrKey.isValidContract(address)) {
    throw new ValidationError(`${label} is not a valid Stellar account (G...) or contract (C...)`);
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
