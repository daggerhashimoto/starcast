/**
 * Bit-exact 120-byte big-endian Ed25519 off-chain MPP voucher preimage & signing.
 *
 * Matches:
 *   - Soroban contract `contracts/mpp-stream-channel/src/lib.rs::build_voucher_preimage`
 *   - Python provider `ml/colab_qwen30b_vllm_server.py::build_voucher_preimage` & `ed25519_verify_voucher`
 *
 * Layout (120 bytes):
 *   [0..16]    domain_tag          = b"BTSR_MPP_VOUCH_1" (16 bytes ASCII)
 *   [16..24]   channel_id          = u64 BE
 *   [24..32]   voucher_seq         = u64 BE
 *   [32..40]   cumulative_tokens   = u64 BE
 *   [40..56]   cumulative_amount   = i128 BE (two's complement signed)
 *   [56..88]   trace_root          = BytesN<32>
 *   [88..120]  response_hash       = BytesN<32>
 */

import { createHash } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";

export const VOUCHER_DOMAIN_TAG = "BTSR_MPP_VOUCH_1";
export const VOUCHER_PREIMAGE_LEN = 120;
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
}

export interface SignedVoucher {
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
 * Soroban `env.crypto().ed25519_verify` and Python `ed25519_verify_voucher`.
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

/** Return the raw 32-byte Ed25519 public key as lowercase 64-char hex. */
export function keypairRawPublicKeyHex(keypair: Keypair): string {
  return bytesToHex(keypair.rawPublicKey());
}

/** Sign a 120-byte cumulative MPP voucher directly with `@stellar/stellar-sdk` `Keypair.sign`. */
export function signVoucher(keypair: Keypair, fields: VoucherFields): SignedVoucher {
  const channelId = toBigIntChecked(fields.channelId, "channelId");
  const voucherSeq = toBigIntChecked(fields.voucherSeq, "voucherSeq");
  const cumulativeTokens = toBigIntChecked(fields.cumulativeTokens, "cumulativeTokens");
  const cumulativeAmount = toBigIntChecked(fields.cumulativeAmount, "cumulativeAmount");
  const traceRootHex = bytesToHex(hexToBytes(fields.traceRootHex, 32, "traceRootHex"));
  const responseHashHex = bytesToHex(hexToBytes(fields.responseHashHex, 32, "responseHashHex"));

  const preimage = buildVoucherPreimage(
    channelId,
    voucherSeq,
    cumulativeTokens,
    cumulativeAmount,
    traceRootHex,
    responseHashHex,
  );
  const signature = new Uint8Array(keypair.sign(Buffer.from(preimage)));
  if (signature.length !== 64) {
    throw new Error(`Expected 64-byte Ed25519 signature, got ${signature.length}`);
  }

  return {
    channelId,
    voucherSeq,
    cumulativeTokens,
    cumulativeAmount,
    traceRootHex,
    responseHashHex,
    preimage,
    preimageHex: bytesToHex(preimage),
    signature,
    signatureHex: bytesToHex(signature),
    clientEd25519PkHex: keypairRawPublicKeyHex(keypair),
  };
}

/**
 * Verify a 64-byte Ed25519 signature over the 120-byte `BTSR_MPP_VOUCH_1` preimage.
 * Accepts a `Keypair`, raw 32-byte `Uint8Array`, 64-char hex public key, or Stellar `G...` StrKey.
 */
export function verifyVoucher(
  publicKeyOrKeypair: Keypair | Uint8Array | string,
  fields: VoucherFields,
  signatureOrHex: Uint8Array | string,
): boolean {
  try {
    const preimage = buildVoucherPreimage(
      fields.channelId,
      fields.voucherSeq,
      fields.cumulativeTokens,
      fields.cumulativeAmount,
      fields.traceRootHex,
      fields.responseHashHex,
    );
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
