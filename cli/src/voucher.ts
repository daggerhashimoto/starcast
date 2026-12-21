/**
 * Bit-exact big-endian Ed25519 off-chain MPP voucher preimages & signing:
 *   - v1 (`BTSR_MPP_VOUCH_1`, 120 bytes): legacy deployed Testnet contracts/gateways
 *   - v2 (`BTSR_MPP_VOUCH_2`, 184 bytes): network + contract domain-separated preimage
 *
 * Matches:
 *   - Soroban contract `contracts/mpp-stream-channel/src/lib.rs::build_voucher_preimage`
 *   - Python provider `ml/mpp_wire.py::build_voucher_preimage` & `build_voucher_preimage_v2`
 *
 * v1 Layout (120 bytes):
 *   [0..16]    domain_tag          = b"BTSR_MPP_VOUCH_1" (16 bytes ASCII)
 *   [16..24]   channel_id          = u64 BE
 *   [24..32]   voucher_seq         = u64 BE
 *   [32..40]   cumulative_tokens   = u64 BE
 *   [40..56]   cumulative_amount   = i128 BE (two's complement signed)
 *   [56..88]   trace_root          = BytesN<32>
 *   [88..120]  response_hash       = BytesN<32>
 *
 * v2 Layout (184 bytes):
 *   [0..16]    domain_tag          = b"BTSR_MPP_VOUCH_2" (16 bytes ASCII)
 *   [16..48]   network_id          = sha256(network_passphrase) (32 bytes)
 *   [48..80]   channel_contract_id = raw 32-byte contract hash (StrKey.decodeContract)
 *   [80..88]   channel_id          = u64 BE
 *   [88..96]   voucher_seq         = u64 BE
 *   [96..104]  cumulative_tokens   = u64 BE
 *   [104..120] cumulative_amount   = i128 BE (two's complement signed)
 *   [120..152] trace_root          = BytesN<32>
 *   [152..184] response_hash       = BytesN<32>
 *
 * The Unified Vault formats (`STARCAST_VLT_*`) are at the end of this file.
 */

import { createHash } from "node:crypto";
import { Address, Keypair, StrKey } from "@stellar/stellar-sdk";

export const VOUCHER_DOMAIN_TAG = "BTSR_MPP_VOUCH_1";
export const VOUCHER_PREIMAGE_LEN = 120;
export const VOUCHER_V2_DOMAIN_TAG = "BTSR_MPP_VOUCH_2";
export const VOUCHER_V2_PREIMAGE_LEN = 184;
export type VoucherVersion = 1 | 2;
export const ZERO_HASH_32_HEX = "00".repeat(32);
/** Non-UTF-8 prefix (`0xff ... 0x00`) prevents any UTF-8 plain text from colliding with tool-call hashes. */
export const RESPONSE_V2_DOMAIN_TAG = Buffer.concat([
  Buffer.from([0xff]),
  Buffer.from("STARCAST_RESP_V2", "ascii"),
  Buffer.from([0x00]),
]);

export interface CanonicalToolCallInput {
  id: string;
  type?: string;
  function: {
    name: string;
    arguments: string;
  };
}

/**
 * Compute canonical SHA-256 `response_hash` matching Python `compute_canonical_response_hash`.
 * Plain-text turns (`!toolCalls?.length`) keep legacy `sha256(utf8(fullText))` unchanged.
 */
export function computeCanonicalResponseHash(
  fullText: string,
  toolCalls?: readonly CanonicalToolCallInput[] | null,
): string {
  if (!toolCalls || toolCalls.length === 0) {
    return sha256Hex(fullText);
  }
  const hash = createHash("sha256");
  const writeU32 = (n: number) => {
    const b = Buffer.allocUnsafe(4);
    b.writeUInt32BE(n >>> 0, 0);
    hash.update(b);
  };
  const writeUtf8 = (s: string) => {
    const raw = Buffer.from(s, "utf8");
    writeU32(raw.length);
    hash.update(raw);
  };
  hash.update(RESPONSE_V2_DOMAIN_TAG);
  writeUtf8(fullText);
  writeU32(toolCalls.length);
  for (const call of toolCalls) {
    writeUtf8(call.id ?? "");
    writeUtf8(call.type || "function");
    writeUtf8(call.function?.name ?? "");
    writeUtf8(call.function?.arguments ?? "");
  }
  return hash.digest("hex");
}

const MAX_U64 = (1n << 64n) - 1n;
const MIN_I128 = -(1n << 127n);
const MAX_I128 = (1n << 127n) - 1n;
const MOD_U128 = 1n << 128n;

export interface VoucherFields {
  channelId: bigint | number;
  voucherSeq: bigint | number;
  cumulativeTokens: bigint | number;
  cumulativeAmount: bigint | number;
  traceRootHex: string;
  responseHashHex: string;
  /** Voucher wire version (`1` = 120B `BTSR_MPP_VOUCH_1`, `2` = 184B `BTSR_MPP_VOUCH_2`). Defaults to `1`. */
  voucherVersion?: VoucherVersion;
  /** Required for `voucherVersion === 2` unless `networkIdHex` is provided. */
  networkPassphrase?: string;
  /** Optional explicit 32-byte lowercase hex `sha256(networkPassphrase)` for `voucherVersion === 2`. */
  networkIdHex?: string;
  /** Required for `voucherVersion === 2`: Stellar `C...` StrKey (or 32-byte hex) of `mpp-stream-channel`. */
  channelContractId?: string;
}

export interface SignedVoucher {
  voucherVersion: VoucherVersion;
  channelId: bigint;
  voucherSeq: bigint;
  cumulativeTokens: bigint;
  cumulativeAmount: bigint;
  traceRootHex: string;
  responseHashHex: string;
  preimage: Uint8Array;
  preimageHex: string;
  signature: Uint8Array;
  signatureHex: string;
  clientEd25519PkHex: string;
}

export function hexToBytes(hex: string, expectedLen?: number, label = "hex"): Uint8Array {
  const clean = hex.trim().replace(/^0x/i, "");
  if (clean.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(clean)) {
    throw new Error(`Invalid hex string for ${label}`);
  }
  const bytes = new Uint8Array(Buffer.from(clean, "hex"));
  if (expectedLen !== undefined && bytes.length !== expectedLen) {
    throw new Error(
      `${label} must be exactly ${expectedLen} bytes (${expectedLen * 2} hex chars), got ${bytes.length} bytes`,
    );
  }
  return bytes;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

export function sha256Hex(textOrBytes: string | Uint8Array): string {
  return createHash("sha256").update(textOrBytes).digest("hex");
}

/** Return the 32-byte Stellar network ID (`sha256(networkPassphrase)`) as lowercase 64-char hex. */
export function networkIdHexFromPassphrase(networkPassphrase: string): string {
  const trimmed = networkPassphrase.trim();
  if (!trimmed) {
    throw new Error("networkPassphrase must be a non-empty string");
  }
  return sha256Hex(Buffer.from(trimmed, "utf8"));
}

/** Decode a Stellar `C...` contract StrKey (or 32-byte hex/bytes) into its raw 32-byte contract hash. */
export function decodeContractIdBytes(channelContractId: string | Uint8Array): Uint8Array {
  if (channelContractId instanceof Uint8Array) {
    if (channelContractId.length !== 32) {
      throw new Error(
        `channelContractId bytes must be exactly 32 bytes, got ${channelContractId.length}`,
      );
    }
    return new Uint8Array(channelContractId);
  }
  const trimmed = channelContractId.trim();
  if (StrKey.isValidContract(trimmed)) {
    const raw = StrKey.decodeContract(trimmed);
    if (raw.length !== 32) {
      throw new Error(`Decoded contract ID must be 32 bytes, got ${raw.length}`);
    }
    return new Uint8Array(raw);
  }
  if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(trimmed)) {
    return hexToBytes(trimmed, 32, "channelContractId");
  }
  throw new Error(
    `Invalid Stellar contract ID "${channelContractId}": expected a valid C... StrKey or 32-byte hex hash`,
  );
}

/**
 * Negotiate voucher version (`1` or `2`) from gateway `/api/mpp/info` or `402` challenge metadata
 * and verify any advertised `network_id_hex` against the configured Stellar `networkPassphrase`.
 * Legacy gateways that omit `voucher_version` default to `1`.
 */
export function resolveVoucherVersion(params: {
  advertisedVersion?: unknown;
  advertisedNetworkIdHex?: unknown;
  configuredNetworkPassphrase: string;
}): VoucherVersion {
  const expectedNetIdHex = networkIdHexFromPassphrase(params.configuredNetworkPassphrase);
  if (
    params.advertisedNetworkIdHex !== undefined &&
    params.advertisedNetworkIdHex !== null &&
    String(params.advertisedNetworkIdHex).trim() !== ""
  ) {
    const advHex = bytesToHex(
      hexToBytes(String(params.advertisedNetworkIdHex), 32, "network_id_hex"),
    );
    if (advHex !== expectedNetIdHex) {
      throw new Error(
        `Provider network_id_hex (${advHex}) does not match configured Stellar network "${params.configuredNetworkPassphrase}" (${expectedNetIdHex}); refusing to sign cross-network vouchers.`,
      );
    }
  }
  const raw = params.advertisedVersion;
  if (raw === undefined || raw === null) {
    return 1;
  }
  if (raw === 1 || raw === 2) {
    return raw;
  }
  throw new Error(
    `Unsupported provider voucher_version (${String(raw)}); expected 1 or 2.`,
  );
}

function toBigIntChecked(value: bigint | number, name: string): bigint {
  if (typeof value === "bigint") return value;
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${name} must be a safe integer or bigint, got ${value}`);
  }
  return BigInt(value);
}

function writeU64BE(buf: Uint8Array, offset: number, raw: bigint | number, name: string): void {
  const v = toBigIntChecked(raw, name);
  if (v < 0n || v > MAX_U64) {
    throw new RangeError(`${name} out of u64 range: ${v}`);
  }
  for (let i = 7; i >= 0; i--) {
    buf[offset + i] = Number((v >> BigInt((7 - i) * 8)) & 0xffn);
  }
}

function writeI128BE(buf: Uint8Array, offset: number, raw: bigint | number, name: string): void {
  const v = toBigIntChecked(raw, name);
  if (v < MIN_I128 || v > MAX_I128) {
    throw new RangeError(`${name} out of i128 range: ${v}`);
  }
  const twos = v < 0n ? MOD_U128 + v : v;
  for (let i = 15; i >= 0; i--) {
    buf[offset + i] = Number((twos >> BigInt((15 - i) * 8)) & 0xffn);
  }
}

/**
 * Construct the exact 120-byte `BTSR_MPP_VOUCH_1` preimage verified by
 * legacy v1 Soroban `mpp-stream-channel` and Python `ed25519_verify_voucher`.
 */
export function buildVoucherPreimage(
  channelId: bigint | number,
  voucherSeq: bigint | number,
  cumulativeTokens: bigint | number,
  cumulativeAmount: bigint | number,
  traceRootHex: string,
  responseHashHex: string,
): Uint8Array {
  const traceRootBytes = hexToBytes(traceRootHex, 32, "traceRootHex");
  const responseHashBytes = hexToBytes(responseHashHex, 32, "responseHashHex");

  const out = new Uint8Array(VOUCHER_PREIMAGE_LEN);
  const tagBytes = Buffer.from(VOUCHER_DOMAIN_TAG, "ascii");
  if (tagBytes.length !== 16) {
    throw new Error("VOUCHER_DOMAIN_TAG must be 16 ASCII bytes");
  }

  out.set(tagBytes, 0);
  writeU64BE(out, 16, channelId, "channelId");
  writeU64BE(out, 24, voucherSeq, "voucherSeq");
  writeU64BE(out, 32, cumulativeTokens, "cumulativeTokens");
  writeI128BE(out, 40, cumulativeAmount, "cumulativeAmount");
  out.set(traceRootBytes, 56);
  out.set(responseHashBytes, 88);

  return out;
}

function networkIdToBytes(networkIdHexOrBytes: string | Uint8Array): Uint8Array {
  if (typeof networkIdHexOrBytes === "string") {
    return hexToBytes(networkIdHexOrBytes, 32, "networkIdHex");
  }
  if (networkIdHexOrBytes.length !== 32) {
    throw new Error(`networkIdBytes must be exactly 32 bytes, got ${networkIdHexOrBytes.length}`);
  }
  return networkIdHexOrBytes;
}

/**
 * Construct the exact 184-byte network- and contract-domain-separated `BTSR_MPP_VOUCH_2` preimage
 * verified by v2 Soroban `mpp-stream-channel` and Python `build_voucher_preimage_v2`.
 */
export function buildVoucherPreimageV2(
  networkIdHexOrBytes: string | Uint8Array,
  channelContractId: string | Uint8Array,
  channelId: bigint | number,
  voucherSeq: bigint | number,
  cumulativeTokens: bigint | number,
  cumulativeAmount: bigint | number,
  traceRootHex: string,
  responseHashHex: string,
): Uint8Array {
  const networkIdBytes = networkIdToBytes(networkIdHexOrBytes);
  const contractIdBytes = decodeContractIdBytes(channelContractId);
  const traceRootBytes = hexToBytes(traceRootHex, 32, "traceRootHex");
  const responseHashBytes = hexToBytes(responseHashHex, 32, "responseHashHex");

  const out = new Uint8Array(VOUCHER_V2_PREIMAGE_LEN);
  const tagBytes = Buffer.from(VOUCHER_V2_DOMAIN_TAG, "ascii");
  if (tagBytes.length !== 16) {
    throw new Error("VOUCHER_V2_DOMAIN_TAG must be 16 ASCII bytes");
  }

  out.set(tagBytes, 0);
  out.set(networkIdBytes, 16);
  out.set(contractIdBytes, 48);
  writeU64BE(out, 80, channelId, "channelId");
  writeU64BE(out, 88, voucherSeq, "voucherSeq");
  writeU64BE(out, 96, cumulativeTokens, "cumulativeTokens");
  writeI128BE(out, 104, cumulativeAmount, "cumulativeAmount");
  out.set(traceRootBytes, 120);
  out.set(responseHashBytes, 152);

  return out;
}

function buildPreimageForFields(fields: VoucherFields): {
  voucherVersion: VoucherVersion;
  preimage: Uint8Array;
  channelId: bigint;
  voucherSeq: bigint;
  cumulativeTokens: bigint;
  cumulativeAmount: bigint;
  traceRootHex: string;
  responseHashHex: string;
} {
  const voucherVersion: VoucherVersion = fields.voucherVersion ?? 1;
  const channelId = toBigIntChecked(fields.channelId, "channelId");
  const voucherSeq = toBigIntChecked(fields.voucherSeq, "voucherSeq");
  const cumulativeTokens = toBigIntChecked(fields.cumulativeTokens, "cumulativeTokens");
  const cumulativeAmount = toBigIntChecked(fields.cumulativeAmount, "cumulativeAmount");
  const traceRootHex = bytesToHex(hexToBytes(fields.traceRootHex, 32, "traceRootHex"));
  const responseHashHex = bytesToHex(hexToBytes(fields.responseHashHex, 32, "responseHashHex"));

  if (voucherVersion === 2) {
    const netIdHex =
      fields.networkIdHex?.trim() ||
      (fields.networkPassphrase
        ? networkIdHexFromPassphrase(fields.networkPassphrase)
        : "");
    if (!netIdHex) {
      throw new Error(
        "voucherVersion 2 requires networkPassphrase or networkIdHex for domain separation.",
      );
    }
    if (!fields.channelContractId?.trim()) {
      throw new Error(
        "voucherVersion 2 requires channelContractId for contract domain separation.",
      );
    }
    const preimage = buildVoucherPreimageV2(
      netIdHex,
      fields.channelContractId,
      channelId,
      voucherSeq,
      cumulativeTokens,
      cumulativeAmount,
      traceRootHex,
      responseHashHex,
    );
    return {
      voucherVersion,
      preimage,
      channelId,
      voucherSeq,
      cumulativeTokens,
      cumulativeAmount,
      traceRootHex,
      responseHashHex,
    };
  }

  if (voucherVersion !== 1) {
    throw new Error(`Unsupported voucherVersion: ${String(voucherVersion)}`);
  }

  const preimage = buildVoucherPreimage(
    channelId,
    voucherSeq,
    cumulativeTokens,
    cumulativeAmount,
    traceRootHex,
    responseHashHex,
  );
  return {
    voucherVersion,
    preimage,
    channelId,
    voucherSeq,
    cumulativeTokens,
    cumulativeAmount,
    traceRootHex,
    responseHashHex,
  };
}

/** Return the raw 32-byte Ed25519 public key as lowercase 64-char hex. */
export function keypairRawPublicKeyHex(keypair: Keypair): string {
  return bytesToHex(keypair.rawPublicKey());
}

/** Sign a cumulative MPP voucher (v1 120B or v2 184B) with `@stellar/stellar-sdk` `Keypair.sign`. */
export function signVoucher(keypair: Keypair, fields: VoucherFields): SignedVoucher {
  const built = buildPreimageForFields(fields);
  const signature = new Uint8Array(keypair.sign(Buffer.from(built.preimage)));
  if (signature.length !== 64) {
    throw new Error(`Expected 64-byte Ed25519 signature, got ${signature.length}`);
  }

  return {
    voucherVersion: built.voucherVersion,
    channelId: built.channelId,
    voucherSeq: built.voucherSeq,
    cumulativeTokens: built.cumulativeTokens,
    cumulativeAmount: built.cumulativeAmount,
    traceRootHex: built.traceRootHex,
    responseHashHex: built.responseHashHex,
    preimage: built.preimage,
    preimageHex: bytesToHex(built.preimage),
    signature,
    signatureHex: bytesToHex(signature),
    clientEd25519PkHex: keypairRawPublicKeyHex(keypair),
  };
}

/**
 * Verify a 64-byte Ed25519 signature over a v1 (120B) or v2 (184B) voucher preimage.
 * Accepts a `Keypair`, raw 32-byte `Uint8Array`, 64-char hex public key, or Stellar `G...` StrKey.
 */
export function verifyVoucher(
  publicKeyOrKeypair: Keypair | Uint8Array | string,
  fields: VoucherFields,
  signatureOrHex: Uint8Array | string,
): boolean {
  try {
    const { preimage } = buildPreimageForFields(fields);
    return verifyPreimage(publicKeyOrKeypair, preimage, signatureOrHex);
  } catch {
    return false;
  }
}

/** Verify a raw Ed25519 signature over `preimage`. Any malformed key or signature is `false`. */
function verifyPreimage(
  publicKeyOrKeypair: Keypair | Uint8Array | string,
  preimage: Uint8Array,
  signatureOrHex: Uint8Array | string,
): boolean {
  try {
    const sigBytes =
      typeof signatureOrHex === "string"
        ? hexToBytes(signatureOrHex, 64, "signature")
        : signatureOrHex;
    if (sigBytes.length !== 64) return false;

    let verifier: Keypair;
    if (publicKeyOrKeypair instanceof Keypair) {
      verifier = publicKeyOrKeypair;
    } else if (typeof publicKeyOrKeypair === "string") {
      const trimmed = publicKeyOrKeypair.trim();
      if (StrKey.isValidEd25519PublicKey(trimmed)) {
        verifier = Keypair.fromPublicKey(trimmed);
      } else {
        const rawPk = hexToBytes(trimmed, 32, "publicKey");
        verifier = Keypair.fromPublicKey(StrKey.encodeEd25519PublicKey(Buffer.from(rawPk)));
      }
    } else {
      if (publicKeyOrKeypair.length !== 32) return false;
      verifier = Keypair.fromPublicKey(
        StrKey.encodeEd25519PublicKey(Buffer.from(publicKeyOrKeypair)),
      );
    }

    return verifier.verify(Buffer.from(preimage), Buffer.from(sigBytes));
  } catch {
    return false;
  }
}

/** Domain tag for signed `GET /api/mpp/channel/{id}` requests (never valid as a voucher). */
const STATUS_DOMAIN_TAG = "BTSR_MPP_STATUS1";
/** Domain tag for signed `POST /api/mpp/channel/topup` sync requests (`ml/mpp_wire.py`). */
const TOPUP_DOMAIN_TAG = "BTSR_MPP_TOPUP01";

/** Prove control of the channel key so the gateway returns that channel's private accounting. */
export function signChannelStatusHeaders(
  keypair: Keypair,
  channelId: bigint | number,
): Record<string, string> {
  const signedAt = Math.floor(Date.now() / 1000);
  const preimage = Buffer.alloc(32);
  preimage.write(STATUS_DOMAIN_TAG, 0, "ascii");
  preimage.writeBigUInt64BE(BigInt(channelId), 16);
  preimage.writeBigUInt64BE(BigInt(signedAt), 24);
  return {
    "X-Mpp-Client-Pk": keypairRawPublicKeyHex(keypair),
    "X-Mpp-Timestamp": String(signedAt),
    "X-Mpp-Signature": Buffer.from(keypair.sign(preimage)).toString("hex"),
  };
}

/** Prove control of the channel key for `POST /api/mpp/channel/topup` sync requests (48B `BTSR_MPP_TOPUP01`). */
export function signChannelTopUpHeaders(
  keypair: Keypair,
  channelId: bigint | number,
  newDepositStroops: bigint | number,
): Record<string, string> {
  const signedAt = Math.floor(Date.now() / 1000);
  const preimage = new Uint8Array(48);
  preimage.set(Buffer.from(TOPUP_DOMAIN_TAG, "ascii"), 0);
  writeU64BE(preimage, 16, channelId, "channelId");
  writeU64BE(preimage, 24, signedAt, "signedAt");
  writeI128BE(preimage, 32, newDepositStroops, "newDepositStroops");
  return {
    "X-Mpp-Client-Pk": keypairRawPublicKeyHex(keypair),
    "X-Mpp-Timestamp": String(signedAt),
    "X-Mpp-Signature": Buffer.from(keypair.sign(Buffer.from(preimage))).toString("hex"),
  };
}

// ---------------------------------------------------------------------------
// Unified Vault (`contracts/mpp-vault`) wire formats, see `docs/VAULT_SPEC.md` section 3.3
// ---------------------------------------------------------------------------

export const VAULT_LEASE_DOMAIN_TAG = "STARCAST_VLT_LS1";
export const VAULT_LEASE_PREIMAGE_LEN = 152;
export const VAULT_VOUCHER_DOMAIN_TAG = "STARCAST_VLT_VC1";
export const VAULT_VOUCHER_PREIMAGE_LEN = 224;
export const VAULT_WITHDRAW_DOMAIN_TAG = "STARCAST_VLT_WD1";
export const VAULT_WITHDRAW_PREIMAGE_LEN = 116;
export const VAULT_RELEASE_DOMAIN_TAG = "STARCAST_VLT_RL1";
export const VAULT_RELEASE_PREIMAGE_LEN = 144;
export const VAULT_AUTH_DOMAIN_TAG = "STARCAST_VLT_AUTH1";

/** On-chain `LeaseTier` discriminant: 0 = `OpmlVerified` (Tier A), 1 = `UnverifiedRelay` (Tier B). */
export type VaultLeaseTier = 0 | 1;

/** Fields every vault preimage binds, so no signature works on another network, contract, or vault. */
export interface VaultDomain {
  /** 32-byte `sha256(networkPassphrase)`, as hex or raw bytes. */
  networkId: string | Uint8Array;
  /** `mpp-vault` contract as a `C...` StrKey, 32-byte hex, or raw bytes. */
  vaultContractId: string | Uint8Array;
  vaultId: bigint | number;
}

export interface VaultLeaseFields extends VaultDomain {
  /** Provider `G...` account or `C...` smart account. */
  provider: string;
  leaseId: bigint | number;
  tier: VaultLeaseTier;
  capStroops: bigint | number;
  expiryLedger: number;
}

export interface VaultVoucherFields extends VaultDomain {
  provider: string;
  leaseId: bigint | number;
  tier: VaultLeaseTier;
  modelSlot: number;
  voucherSeq: bigint | number;
  cumulativeAmount: bigint | number;
  traceRootHex: string;
  responseHashHex: string;
}

export interface VaultWithdrawFields extends VaultDomain {
  withdrawNonce: bigint | number;
  maxWithdrawAmount: bigint | number;
  expiryLedger: number;
}

export interface VaultReleaseFields extends VaultDomain {
  provider: string;
  leaseId: bigint | number;
  finalAmountStroops: bigint | number;
}

/** `SHA-256(ScVal::Address(provider).to_xdr())`: 44 bytes of XDR for `G...`, 40 for `C...`. */
export function providerXdrHash(address: string): Uint8Array {
  const scValXdr = Address.fromString(address.trim()).toScVal().toXDR();
  return new Uint8Array(createHash("sha256").update(scValXdr).digest());
}

function writeU32BE(buf: Uint8Array, offset: number, value: number, name: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new RangeError(`${name} out of u32 range: ${value}`);
  }
  new DataView(buf.buffer, buf.byteOffset, buf.byteLength).setUint32(offset, value);
}

function vaultTierU32(tier: VaultLeaseTier): number {
  if (tier !== 0 && tier !== 1) {
    throw new RangeError(`Unknown vault lease tier: ${String(tier)}`);
  }
  return tier;
}

/** Bytes `0..88`, shared by all four formats: domain tag, network, vault contract, and vault ID. */
function startVaultPreimage(domainTag: string, length: number, domain: VaultDomain): Uint8Array {
  const out = new Uint8Array(length);
  out.set(Buffer.from(domainTag, "ascii"), 0);
  out.set(networkIdToBytes(domain.networkId), 16);
  out.set(decodeContractIdBytes(domain.vaultContractId), 48);
  writeU64BE(out, 80, domain.vaultId, "vaultId");
  return out;
}

/** 152-byte Router Lease Ticket preimage, signed by the Lease Coordinator. */
export function buildVaultLeasePreimage(fields: VaultLeaseFields): Uint8Array {
  const out = startVaultPreimage(VAULT_LEASE_DOMAIN_TAG, VAULT_LEASE_PREIMAGE_LEN, fields);
  out.set(providerXdrHash(fields.provider), 88);
  writeU64BE(out, 120, fields.leaseId, "leaseId");
  writeU32BE(out, 128, vaultTierU32(fields.tier), "tier");
  writeI128BE(out, 132, fields.capStroops, "capStroops");
  writeU32BE(out, 148, fields.expiryLedger, "expiryLedger");
  return out;
}

/** 224-byte Buyer Vault Voucher preimage, signed by the buyer's Ed25519 key. */
export function buildVaultVoucherPreimage(fields: VaultVoucherFields): Uint8Array {
  const out = startVaultPreimage(VAULT_VOUCHER_DOMAIN_TAG, VAULT_VOUCHER_PREIMAGE_LEN, fields);
  out.set(providerXdrHash(fields.provider), 88);
  writeU64BE(out, 120, fields.leaseId, "leaseId");
  writeU32BE(out, 128, vaultTierU32(fields.tier), "tier");
  writeU32BE(out, 132, fields.modelSlot, "modelSlot");
  writeU64BE(out, 136, fields.voucherSeq, "voucherSeq");
  writeI128BE(out, 144, fields.cumulativeAmount, "cumulativeAmount");
  out.set(hexToBytes(fields.traceRootHex, 32, "traceRootHex"), 160);
  out.set(hexToBytes(fields.responseHashHex, 32, "responseHashHex"), 192);
  return out;
}

/** 116-byte Router Instant-Withdraw Ticket preimage, signed by the Lease Coordinator. */
export function buildVaultWithdrawPreimage(fields: VaultWithdrawFields): Uint8Array {
  const out = startVaultPreimage(VAULT_WITHDRAW_DOMAIN_TAG, VAULT_WITHDRAW_PREIMAGE_LEN, fields);
  writeU64BE(out, 88, fields.withdrawNonce, "withdrawNonce");
  writeI128BE(out, 96, fields.maxWithdrawAmount, "maxWithdrawAmount");
  writeU32BE(out, 112, fields.expiryLedger, "expiryLedger");
  return out;
}

/** 144-byte off-chain Lease Release preimage, signed by the provider for the Coordinator. */
export function buildVaultReleasePreimage(fields: VaultReleaseFields): Uint8Array {
  const out = startVaultPreimage(VAULT_RELEASE_DOMAIN_TAG, VAULT_RELEASE_PREIMAGE_LEN, fields);
  out.set(providerXdrHash(fields.provider), 88);
  writeU64BE(out, 120, fields.leaseId, "leaseId");
  writeI128BE(out, 128, fields.finalAmountStroops, "finalAmountStroops");
  return out;
}

/** Sign any vault preimage with a raw Ed25519 key and return the 64-byte signature as hex. */
export function signVaultPreimage(keypair: Keypair, preimage: Uint8Array): string {
  return bytesToHex(new Uint8Array(keypair.sign(Buffer.from(preimage))));
}

/** Verify a vault preimage signature against a raw 32-byte key (hex or bytes) or a `G...` StrKey. */
export function verifyVaultPreimage(
  publicKey: Keypair | Uint8Array | string,
  preimage: Uint8Array,
  signature: Uint8Array | string,
): boolean {
  return verifyPreimage(publicKey, preimage, signature);
}

/**
 * Prove control of the vault's Ed25519 key to the Lease Coordinator and gateways.
 * `path` is the endpoint path without a query string, and `body` the exact bytes that are sent.
 */
export function signVaultAuthHeaders(
  keypair: Keypair,
  method: string,
  path: string,
  body: string | Uint8Array,
  signedAtUnix: number = Math.floor(Date.now() / 1000),
): Record<string, string> {
  const message = [
    VAULT_AUTH_DOMAIN_TAG,
    method.toUpperCase(),
    path,
    String(signedAtUnix),
    sha256Hex(body),
  ].join("\n");
  return {
    "X-Vault-Client-Pk": keypairRawPublicKeyHex(keypair),
    "X-Vault-Timestamp": String(signedAtUnix),
    "X-Vault-Signature": signVaultPreimage(keypair, Buffer.from(message, "utf8")),
  };
}
