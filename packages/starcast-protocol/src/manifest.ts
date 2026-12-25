/**
 * What a seller offers and at what price, signed with the seller's Ed25519 key.
 *
 * Signature: Ed25519 over `"STARCAST_V2_MAN1" || SHA-256(canonicalJson(manifest without "sig"))`.
 * The key must be the one inside `seller_address`, so a manifest proves who gets paid.
 */

import { StrKey } from "@stellar/stellar-sdk";
import { bytesToHex, canonicalJson, sha256 } from "./bytes.js";
import { readX25519PublicKey } from "./e2ee.js";
import { type Ed25519Signer, verifyEd25519 } from "./keys.js";
import { type PricingNusd, readPricing } from "./metering.js";
import { readBaseUrl } from "./net_guard.js";
import {
  ValidationError,
  optional,
  readArray,
  readBoolean,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
} from "./validate.js";

export const MANIFEST_VERSION = 2;
export const MANIFEST_TAG = "STARCAST_V2_MAN1";
export const MIN_MANIFEST_TTL_SEC = 30;
export const MAX_MANIFEST_TTL_SEC = 900;
export const MAX_CLOCK_SKEW_SEC = 60;
export const MAX_OFFERINGS = 64;

export const VERIFICATION_TIERS = ["community", "tee_e2ee"] as const;
export type VerificationTier = (typeof VERIFICATION_TIERS)[number];
export const BUYER_PROTOCOLS = ["openai-chat", "openai-responses", "anthropic-messages"] as const;
export type BuyerProtocol = (typeof BUYER_PROTOCOLS)[number];
export const SETTLEMENT_CHAINS = ["stellar-mainnet", "stellar-testnet"] as const;
export type SettlementChain = (typeof SETTLEMENT_CHAINS)[number];

export interface HardwareHint {
  gpu: string;
  vram_gb: number;
  quantization?: string;
}

export interface OfferingSpec {
  service_id: string;
  aliases: string[];
  protocols: BuyerProtocol[];
  modality: "text";
  verification_tier: VerificationTier;
  context_length: number;
  max_output_tokens: number;
  pricing_nusd: PricingNusd;
  /** Left out means tools work. */
  supports_tools?: boolean;
  /**
   * The model may bill reasoning tokens that the buyer never sees as text. Left out means it does
   * not, and secret shoppers then fail an offering that bills many of them.
   */
  supports_reasoning?: boolean;
  hardware_hint?: HardwareHint;
  tee_attestation_url: string | null;
}

export interface OfferingManifest {
  manifest_version: typeof MANIFEST_VERSION;
  seller_address: string;
  seller_ed25519_pk: string;
  settlement_chains: SettlementChain[];
  endpoint_mode: "tunnel" | "direct";
  /** For `tunnel`: `tunnelIdFor(seller_ed25519_pk)`. */
  tunnel_id: string | null;
  /** For `direct`: the https base URL that serves `/v1/infer`. */
  endpoint_url: string | null;
  /**
   * X25519 key that buyers encrypt requests to, as hex. It changes whenever the seller's process
   * starts. Left out means the seller cannot decrypt.
   */
  encryption_x25519_pk?: string;
  offerings: OfferingSpec[];
  issued_at_unix: number;
  ttl_sec: number;
}

export interface SignedOfferingManifest extends OfferingManifest {
  sig: string;
}

export function tunnelIdFor(sellerPkHex: string): string {
  return `node_${sellerPkHex.slice(0, 16)}`;
}

const SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;

function readServiceId(value: unknown, label: string): string {
  const id = readString(value, label, 128);
  if (!SERVICE_ID.test(id)) throw new ValidationError(`${label} has characters that are not allowed`);
  return id;
}

export function readOffering(value: unknown, label = "offering"): OfferingSpec {
  const raw = readRecord(value, label);
  const tier = readOneOf(raw.verification_tier, `${label}.verification_tier`, VERIFICATION_TIERS);
  const attestationUrl = optional(raw.tee_attestation_url, (v) =>
    readBaseUrl(readString(v, `${label}.tee_attestation_url`, 512), `${label}.tee_attestation_url`, {
      allowLocal: false,
    }),
  );
  if (tier === "tee_e2ee" && !attestationUrl) {
    throw new ValidationError(`${label} is tee_e2ee and so needs a tee_attestation_url`);
  }
  const supportsTools = optional(raw.supports_tools, (v) => readBoolean(v, `${label}.supports_tools`));
  const supportsReasoning = optional(raw.supports_reasoning, (v) =>
    readBoolean(v, `${label}.supports_reasoning`),
  );
  const hardware = optional(raw.hardware_hint, (v): HardwareHint => {
    const hint = readRecord(v, `${label}.hardware_hint`);
    const quantization = optional(hint.quantization, (q) =>
      readString(q, `${label}.hardware_hint.quantization`, 32),
    );
    return {
      gpu: readString(hint.gpu, `${label}.hardware_hint.gpu`, 64),
      vram_gb: readInteger(hint.vram_gb, `${label}.hardware_hint.vram_gb`, 0, 1_000_000),
      ...(quantization ? { quantization } : {}),
    };
  });
  return {
    service_id: readServiceId(raw.service_id, `${label}.service_id`),
    aliases: readArray(raw.aliases, `${label}.aliases`, 16).map((alias, i) =>
      readServiceId(alias, `${label}.aliases[${i}]`),
    ),
    protocols: readArray(raw.protocols, `${label}.protocols`, 8).map((protocol, i) =>
      readOneOf(protocol, `${label}.protocols[${i}]`, BUYER_PROTOCOLS),
    ),
    modality: readOneOf(raw.modality, `${label}.modality`, ["text"]),
    verification_tier: tier,
    context_length: readInteger(raw.context_length, `${label}.context_length`, 1, 100_000_000),
    max_output_tokens: readInteger(raw.max_output_tokens, `${label}.max_output_tokens`, 1, 10_000_000),
    pricing_nusd: readPricing(raw.pricing_nusd, `${label}.pricing_nusd`),
    ...(supportsTools === undefined ? {} : { supports_tools: supportsTools }),
    ...(supportsReasoning === undefined ? {} : { supports_reasoning: supportsReasoning }),
    ...(hardware ? { hardware_hint: hardware } : {}),
    tee_attestation_url: attestationUrl ?? null,
  };
}

function manifestSigningBytes(manifest: object): Uint8Array {
  const { sig: _sig, ...unsigned } = manifest as Record<string, unknown>;
  return Buffer.concat([Buffer.from(MANIFEST_TAG, "ascii"), sha256(canonicalJson(unsigned))]);
}

export function signManifest(signer: Ed25519Signer, manifest: OfferingManifest): SignedOfferingManifest {
  return { ...manifest, sig: signer.signHex(manifestSigningBytes(manifest)) };
}

export type ManifestRejection = "invalid" | "bad_signature" | "expired" | "from_the_future";

export class ManifestError extends Error {
  constructor(
    readonly reason: ManifestRejection,
    message: string,
  ) {
    super(message);
    this.name = "ManifestError";
  }
}

export interface VerifyManifestOptions {
  nowUnix: number;
  /** Accept `direct` endpoints on local hosts. For development only. */
  allowLocalEndpoints?: boolean;
}

/**
 * Checks shape, key binding, signature and age. Fields this version does not know stay in the
 * signed bytes, so a newer seller's manifest still verifies, but they are left out of the result.
 */
export function verifyManifest(value: unknown, options: VerifyManifestOptions): SignedOfferingManifest {
  let manifest: SignedOfferingManifest;
  let signingBytes: Uint8Array;
  try {
    manifest = readManifest(value, options.allowLocalEndpoints ?? false);
    signingBytes = manifestSigningBytes(value as object);
  } catch (err) {
    throw new ManifestError("invalid", err instanceof Error ? err.message : String(err));
  }
  if (!verifyEd25519(manifest.seller_ed25519_pk, signingBytes, manifest.sig)) {
    throw new ManifestError("bad_signature", "The manifest signature does not match its seller key");
  }
  if (manifest.issued_at_unix > options.nowUnix + MAX_CLOCK_SKEW_SEC) {
    throw new ManifestError("from_the_future", "The manifest was issued in the future; check the clock");
  }
  if (manifestExpiresAt(manifest) <= options.nowUnix) {
    throw new ManifestError("expired", "The manifest has expired");
  }
  return manifest;
}

export function manifestExpiresAt(manifest: OfferingManifest): number {
  return manifest.issued_at_unix + manifest.ttl_sec;
}

function readManifest(value: unknown, allowLocal: boolean): SignedOfferingManifest {
  const raw = readRecord(value, "manifest");
  if (raw.manifest_version !== MANIFEST_VERSION) {
    throw new ValidationError(`manifest_version must be ${MANIFEST_VERSION}`);
  }
  const sellerPk = readHex(raw.seller_ed25519_pk, "seller_ed25519_pk", 32);
  const sellerAddress = readString(raw.seller_address, "seller_address", 64);
  if (
    !StrKey.isValidEd25519PublicKey(sellerAddress) ||
    bytesToHex(StrKey.decodeEd25519PublicKey(sellerAddress)) !== sellerPk
  ) {
    throw new ValidationError("seller_address must be the Stellar account (G...) of seller_ed25519_pk");
  }
  const mode = readOneOf(raw.endpoint_mode, "endpoint_mode", ["tunnel", "direct"]);
  if (mode === "tunnel" && raw.tunnel_id !== tunnelIdFor(sellerPk)) {
    throw new ValidationError(`tunnel_id must be ${tunnelIdFor(sellerPk)}`);
  }
  const offerings = readArray(raw.offerings, "offerings", MAX_OFFERINGS).map((offering, i) =>
    readOffering(offering, `offerings[${i}]`),
  );
  if (offerings.length === 0) throw new ValidationError("offerings must not be empty");
  // Not `optional`: a null here would be signed, and yet read as a seller without encryption.
  const encryptionPk =
    raw.encryption_x25519_pk === undefined
      ? undefined
      : readX25519PublicKey(raw.encryption_x25519_pk, "encryption_x25519_pk");
  if (new Set(offerings.map((o) => o.service_id)).size !== offerings.length) {
    throw new ValidationError("offerings must not repeat a service_id");
  }
  return {
    manifest_version: MANIFEST_VERSION,
    seller_address: sellerAddress,
    seller_ed25519_pk: sellerPk,
    settlement_chains: readArray(raw.settlement_chains, "settlement_chains", 8).map((chain, i) =>
      readOneOf(chain, `settlement_chains[${i}]`, SETTLEMENT_CHAINS),
    ),
    endpoint_mode: mode,
    tunnel_id: mode === "tunnel" ? tunnelIdFor(sellerPk) : null,
    endpoint_url:
      mode === "direct"
        ? readBaseUrl(readString(raw.endpoint_url, "endpoint_url", 512), "endpoint_url", { allowLocal })
        : null,
    ...(encryptionPk === undefined ? {} : { encryption_x25519_pk: encryptionPk }),
    offerings,
    issued_at_unix: readInteger(raw.issued_at_unix, "issued_at_unix"),
    ttl_sec: readInteger(raw.ttl_sec, "ttl_sec", MIN_MANIFEST_TTL_SEC, MAX_MANIFEST_TTL_SEC),
    sig: readHex(raw.sig, "sig", 64),
  };
}
