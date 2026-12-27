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

import {
  MAX_I128,
  MAX_U32,
  MAX_U64,
  bytesToHex,
  hexToBytes,
  randomBytes,
  sha256,
  utf8,
  writeI128BE,
  writeU32BE,
  writeU64BE,
} from "./bytes.js";
import { type MessageSigner, verifyEd25519 } from "./ed25519.js";
import { addressScValXdr, decodeContract, readAddress } from "./strkey.js";
import { type JsonRecord, ValidationError, readDecimal, readHex, readInteger, readRecord } from "./validate.js";

export const RESERVE_AUTH_TAG = "STARCAST_V2_RSV1";
export const RESERVE_AUTH_LEN = 208;
export const TOP_UP_AUTH_TAG = "STARCAST_V2_TOP1";
export const TOP_UP_AUTH_LEN = 164;
export const SPENDING_AUTH_TAG = "STARCAST_V2_SPD1";
export const SPENDING_AUTH_LEN = 200;
/** The channels contract takes a `BytesN<16>`. */
export const CHANNEL_SALT_LEN = 16;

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

/** `SHA-256(address.to_xdr())`: over 44 bytes for `G...` accounts, 40 for `C...` contracts. */
export function addrXdrHash(address: string): Promise<Uint8Array> {
  return sha256(addressScValXdr(address));
}

export async function createWireDomain(networkPassphrase: string, channelsContractId: string): Promise<WireDomain> {
  decodeContract(channelsContractId);
  return { networkIdHex: bytesToHex(await sha256(networkPassphrase)), channelsContractId };
}

/** `SHA-256(buyer_pk || seller_xdr_hash || salt)`. */
export async function computeChannelId(buyerPkHex: string, seller: string, salt: Uint8Array): Promise<string> {
  if (salt.length !== CHANNEL_SALT_LEN) {
    throw new RangeError(`Channel salt must be ${CHANNEL_SALT_LEN} bytes, got ${salt.length}`);
  }
  return bytesToHex(await sha256(hexToBytes(buyerPkHex, 32, "buyer key"), await addrXdrHash(seller), salt));
}

/** A fresh random channel of this buyer key with this seller. */
export async function newChannelId(
  buyerPkHex: string,
  seller: string,
): Promise<{ channelIdHex: string; channelSaltHex: string }> {
  const salt = randomBytes(CHANNEL_SALT_LEN);
  return { channelIdHex: await computeChannelId(buyerPkHex, seller, salt), channelSaltHex: bytesToHex(salt) };
}

function startPreimage(tag: string, length: number, domain: WireDomain): Uint8Array {
  const out = new Uint8Array(length);
  out.set(utf8(tag), 0);
  out.set(hexToBytes(domain.networkIdHex, 32, "network_id"), 16);
  out.set(decodeContract(domain.channelsContractId), 48);
  return out;
}

export async function buildReserveAuthPreimage(domain: WireDomain, auth: ReserveAuthFields): Promise<Uint8Array> {
  const out = startPreimage(RESERVE_AUTH_TAG, RESERVE_AUTH_LEN, domain);
  out.set(await addrXdrHash(auth.buyer), 80);
  out.set(await addrXdrHash(auth.seller), 112);
  out.set(hexToBytes(auth.channelIdHex, 32, "channel_id"), 144);
  writeI128BE(out, 176, auth.maxAmountStroops, "max_amount_stroops");
  writeU32BE(out, 192, auth.deadlineLedger, "deadline_ledger");
  writeU32BE(out, 196, auth.sessionTtlLedgers, "session_ttl_ledgers");
  writeU64BE(out, 200, auth.reserveNonce, "reserve_nonce");
  return out;
}

export async function buildTopUpAuthPreimage(domain: WireDomain, auth: TopUpAuthFields): Promise<Uint8Array> {
  const out = startPreimage(TOP_UP_AUTH_TAG, TOP_UP_AUTH_LEN, domain);
  out.set(hexToBytes(auth.channelIdHex, 32, "channel_id"), 80);
  writeI128BE(out, 112, auth.newReservedStroops, "new_reserved_stroops");
  writeU32BE(out, 128, auth.deadlineLedger, "deadline_ledger");
  out.set(await addrXdrHash(auth.seller), 132);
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

export async function signReserveAuth(
  signer: MessageSigner,
  domain: WireDomain,
  auth: ReserveAuthFields,
): Promise<SignedReserveAuth> {
  return { ...auth, signatureHex: await signer.signHex(await buildReserveAuthPreimage(domain, auth)) };
}

export async function signTopUpAuth(
  signer: MessageSigner,
  domain: WireDomain,
  auth: TopUpAuthFields,
): Promise<SignedTopUpAuth> {
  return { ...auth, signatureHex: await signer.signHex(await buildTopUpAuthPreimage(domain, auth)) };
}

export async function signSpendingAuth(
  signer: MessageSigner,
  domain: WireDomain,
  auth: SpendingAuthFields,
): Promise<SignedSpendingAuth> {
  return { ...auth, signatureHex: await signer.signHex(buildSpendingAuthPreimage(domain, auth)) };
}

export async function verifyReserveAuth(
  buyerPkHex: string,
  domain: WireDomain,
  auth: SignedReserveAuth,
): Promise<boolean> {
  return verifyEd25519(buyerPkHex, await buildReserveAuthPreimage(domain, auth), auth.signatureHex);
}

export async function verifyTopUpAuth(
  buyerPkHex: string,
  domain: WireDomain,
  auth: SignedTopUpAuth,
): Promise<boolean> {
  return verifyEd25519(buyerPkHex, await buildTopUpAuthPreimage(domain, auth), auth.signatureHex);
}

export async function verifySpendingAuth(
  buyerPkHex: string,
  domain: WireDomain,
  auth: SignedSpendingAuth,
): Promise<boolean> {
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
  if (raw.network_id !== domain.networkIdHex || raw.channels_contract_id !== domain.channelsContractId) {
    throw new ValidationError("This was signed for another network or channels contract");
  }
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
    cumulativeAmountStroops: readDecimal(raw.cumulative_amount_stroops, "voucher.cumulative_amount_stroops", MAX_I128),
    usageHashHex: readHex(raw.usage_hash, "voucher.usage_hash", 32),
    receiptHashHex: readHex(raw.receipt_hash, "voucher.receipt_hash", 32),
    signatureHex: readHex(raw.sig, "voucher.sig", 64),
  };
}
