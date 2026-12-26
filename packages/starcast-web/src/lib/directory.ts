/**
 * The directory: who sells what right now. It cannot be trusted with prices or keys, so each seller's
 * manifest is checked here, and what the directory says beside it counts only for ranking.
 */

import type { StarcastConfig } from "./config.js";
import { browserFetch, requestJson } from "./http.js";
import {
  ManifestError,
  type ManifestRejection,
  type OfferingSpec,
  type SettlementChain,
  type SignedOfferingManifest,
  type VerificationTier,
  VERIFICATION_TIERS,
  manifestExpiresAt,
  verifyManifest,
} from "./manifest.js";
import type { FetchLike } from "./seller_connection.js";
import { isAccount } from "./strkey.js";
import {
  type JsonRecord,
  ValidationError,
  optional,
  readArray,
  readBoolean,
  readFinite,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
} from "./validate.js";

/** One model of one seller, out of a manifest whose signature was checked in this browser. */
export interface DirectoryOffering {
  /** `<sellerPk>/<serviceId>`: names the offering for as long as the seller has it. */
  id: string;
  /** The seller's Ed25519 key as hex. */
  sellerPk: string;
  /** The same key as a Stellar account, which gets paid. */
  sellerAddress: string;
  /** Model, limits and prices, as the seller signed them. */
  offering: OfferingSpec;
  /** The seller publishes a key to encrypt to, so chats with it are end-to-end encrypted. */
  supportsE2ee: boolean;
  /**
   * False for a seller that takes requests at its own address: the page's security policy lets it
   * talk to the directory only.
   */
  isReachable: boolean;
  manifest: SignedOfferingManifest;
  /** The directory's own measurements, which nobody signed. */
  qualityScore: number | null;
  ttftMs: number | null;
  tokensPerSec: number | null;
  lastProbeAtUnix: number | null;
}

/** A seller that is left out because its manifest does not hold. */
export interface RejectedManifest {
  sellerPk: string;
  reason: ManifestRejection;
  message: string;
}

export interface OfferingList {
  generatedAtUnix: number;
  offerings: DirectoryOffering[];
  rejected: RejectedManifest[];
}

/** What the directory's probes found about one offering. */
export interface OfferingTelemetry {
  /** The same as `DirectoryOffering.id`. */
  id: string;
  sellerPk: string;
  sellerAddress: string;
  serviceId: string;
  verificationTier: VerificationTier;
  status: string;
  qualityScore: number;
  probesTotal: number;
  probesPassed: number;
  /** 0 to 1, or null before the first probe. */
  passRate: number | null;
  uptimeRatio: number | null;
  fingerprintFailed: boolean;
  lastFailure: string | null;
  lastProbeAtUnix: number | null;
}

export interface DirectoryHealth {
  ok: boolean;
  chain: SettlementChain;
  sellers: number;
  sellersOnline: number;
  offeringsListed: number;
  offeringsPending: number;
  offeringsSuspended: number;
  /** The directory gives new demo wallets some USDC. False for one too old to say. */
  hasTestnetFaucet: boolean;
}

export type FaucetOutcome =
  | { status: "sent"; txHash: string }
  /** The account has USDC already. */
  | { status: "already_funded" }
  /** A payment may be on its way. */
  | { status: "pending"; message: string }
  | { status: "unavailable"; message: string };

export const offeringId = (sellerPk: string, serviceId: string): string => `${sellerPk}/${serviceId}`;

const MAX_LISTED = 5_000;

export class DirectoryClient {
  constructor(
    private readonly config: Pick<StarcastConfig, "directoryUrl" | "allowLocalEndpoints" | "chain">,
    private readonly fetch: FetchLike = browserFetch,
    private readonly now: () => number = Date.now,
  ) {}

  async getOfferings(signal?: AbortSignal): Promise<OfferingList> {
    const raw = await this.#get("/v1/offerings", signal);
    const listed = readArray(raw.offerings, "offerings", MAX_LISTED).map((value) => readRecord(value, "offering"));
    // Every offering of a seller comes with the same manifest.
    const manifests = new Map<string, Promise<SignedOfferingManifest | RejectedManifest>>();
    const offerings: DirectoryOffering[] = [];
    const rejected = new Map<string, RejectedManifest>();
    for (const candidate of listed) {
      const sellerPk = String(candidate.seller_id).slice(0, 64);
      const key = `${sellerPk}/${String((candidate.manifest as { sig?: unknown } | null)?.sig)}`;
      if (!manifests.has(key)) manifests.set(key, this.#verify(sellerPk, candidate.manifest));
      const manifest = await manifests.get(key)!;
      if ("reason" in manifest) {
        rejected.set(sellerPk, manifest);
        continue;
      }
      const serviceId = (candidate.offering as { service_id?: unknown } | null)?.service_id;
      // The copy beside the manifest is not signed, so only the signed one is used.
      const offering = manifest.offerings.find((o) => o.service_id === serviceId);
      if (!offering || !manifest.settlement_chains.includes(this.config.chain)) continue;
      offerings.push({
        id: offeringId(manifest.seller_ed25519_pk, offering.service_id),
        sellerPk: manifest.seller_ed25519_pk,
        sellerAddress: manifest.seller_address,
        offering,
        supportsE2ee: manifest.encryption_x25519_pk !== undefined,
        isReachable: manifest.endpoint_mode === "tunnel" || this.config.allowLocalEndpoints,
        manifest,
        qualityScore: measurement(candidate.quality_score),
        ttftMs: measurement(candidate.ttft_ms),
        tokensPerSec: measurement(candidate.tokens_per_sec),
        lastProbeAtUnix: measurement(candidate.last_probe_at_unix),
      });
    }
    return {
      generatedAtUnix: readInteger(raw.generated_at_unix, "generated_at_unix"),
      offerings,
      rejected: [...rejected.values()],
    };
  }

  async #verify(sellerPk: string, manifest: unknown): Promise<SignedOfferingManifest | RejectedManifest> {
    try {
      const verified = await verifyManifest(manifest, {
        nowUnix: Math.floor(this.now() / 1000),
        allowLocalEndpoints: this.config.allowLocalEndpoints,
      });
      if (verified.seller_ed25519_pk === sellerPk) return verified;
      return { sellerPk, reason: "invalid", message: "The manifest is another seller's" };
    } catch (err) {
      if (!(err instanceof ManifestError)) throw err;
      return { sellerPk, reason: err.reason, message: err.message };
    }
  }

  /** The newest manifest of one seller, not checked yet: `BrowserBuyerChannel` does that itself. */
  async fetchManifest(sellerPk: string): Promise<unknown> {
    const raw = await this.#get("/v1/offerings");
    const listed = readArray(raw.offerings, "offerings", MAX_LISTED) as { seller_id?: unknown; manifest?: unknown }[];
    const found = listed.find((candidate) => candidate?.seller_id === sellerPk);
    if (!found) throw new ManifestError("invalid", "The directory does not list this seller any more");
    return found.manifest;
  }

  async getTelemetry(signal?: AbortSignal): Promise<OfferingTelemetry[]> {
    const raw = await this.#get("/v1/telemetry/quality", signal);
    return readArray(raw.offerings, "offerings", MAX_LISTED).map((value) => readTelemetry(readRecord(value, "telemetry")));
  }

  async getHealth(signal?: AbortSignal): Promise<DirectoryHealth> {
    const raw = await this.#get("/v1/health", signal);
    const offerings = readRecord(raw.offerings, "health.offerings");
    const chain = readOneOf(raw.settlement_chain, "health.settlement_chain", ["stellar-mainnet", "stellar-testnet"]);
    if (chain !== this.config.chain) throw new ValidationError(`This directory settles on ${chain}`);
    return {
      ok: raw.ok === true,
      chain,
      sellers: readInteger(raw.sellers, "health.sellers"),
      sellersOnline: readInteger(raw.sellers_online, "health.sellers_online"),
      offeringsListed: readInteger(offerings.listed, "health.offerings.listed"),
      offeringsPending: readInteger(offerings.pending, "health.offerings.pending"),
      offeringsSuspended: readInteger(offerings.suspended, "health.offerings.suspended"),
      hasTestnetFaucet: raw.testnet_faucet === true,
    };
  }

  /** Asks for a little Testnet USDC. The account has to exist and to have a USDC trustline. */
  async requestTestnetUsdc(address: string): Promise<FaucetOutcome> {
    try {
      const raw = await requestJson(this.fetch, this.config.directoryUrl, "/v1/testnet/faucet", { body: { address } });
      return { status: "sent", txHash: readString(raw.tx_hash, "tx_hash", 128) };
    } catch (err) {
      const { code, message } = err as { code?: unknown; message: string };
      if (code === "already_funded") return { status: "already_funded" };
      const isPending = code === "payment_unconfirmed" || code === "drip_in_progress";
      return { status: isPending ? "pending" : "unavailable", message };
    }
  }

  #get(path: string, signal?: AbortSignal): Promise<JsonRecord> {
    return requestJson(this.fetch, this.config.directoryUrl, path, signal ? { signal } : {});
  }
}

/** Seconds that a manifest still holds. A request takes a while, so do not start on the last ones. */
export function manifestSecondsLeft(manifest: SignedOfferingManifest, nowMs: number): number {
  return manifestExpiresAt(manifest) - nowMs / 1000;
}

function measurement(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function readTelemetry(raw: JsonRecord): OfferingTelemetry {
  const sellerPk = readHex(raw.seller_id, "telemetry.seller_id", 32);
  const sellerAddress = readString(raw.seller_address, "telemetry.seller_address", 64);
  if (!isAccount(sellerAddress)) throw new ValidationError("telemetry.seller_address is not a Stellar account");
  const serviceId = readString(raw.service_id, "telemetry.service_id", 128);
  const ratio = (name: string) => optional(raw[name], (v) => readFinite(v, `telemetry.${name}`, 0, 1)) ?? null;
  return {
    id: offeringId(sellerPk, serviceId),
    sellerPk,
    sellerAddress,
    serviceId,
    verificationTier: readOneOf(raw.verification_tier, "telemetry.verification_tier", VERIFICATION_TIERS),
    status: readString(raw.status, "telemetry.status", 32),
    qualityScore: readFinite(raw.quality_score, "telemetry.quality_score", 0, 1),
    probesTotal: readInteger(raw.probes_total, "telemetry.probes_total"),
    probesPassed: readInteger(raw.probes_passed, "telemetry.probes_passed"),
    passRate: ratio("pass_rate"),
    uptimeRatio: ratio("uptime_ratio"),
    fingerprintFailed: readBoolean(raw.fingerprint_failed, "telemetry.fingerprint_failed"),
    lastFailure: optional(raw.last_failure, (v) => (typeof v === "string" ? v : JSON.stringify(v)).slice(0, 500)) ?? null,
    lastProbeAtUnix: measurement(raw.last_probe_at_unix),
  };
}
