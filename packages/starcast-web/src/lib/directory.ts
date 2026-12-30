/**
 * The directory: who sells what right now. It cannot be trusted with prices or keys, so each seller's
 * manifest is checked here, and what the directory says beside it counts only for ranking.
 */

import type { StarcastConfig } from "./config.js";
import { browserFetch, HttpError, requestJson } from "./http.js";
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
import { readPriceHistory } from "./price_history.js";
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
  evidence?: ProbeEvidence;
}

/** Unsigned observations can restrict use. They can never establish verified execution. */
export interface ProbeEvidence {
  hardware: "declared" | "linked" | "unknown";
  verified: false;
  source: "directory_probe" | "none";
  tools: "passed" | "failed" | "untested" | "unsupported";
  probes_total: number;
  last_pass_at_unix: number | null;
  fresh_until_unix: number | null;
  next_probe_at_unix: number | null;
  busy: boolean;
}

/** A seller that is left out because its manifest does not hold. */
export interface RejectedManifest {
  sellerPk: string;
  reason: ManifestRejection;
  message: string;
}

export interface OfferingList {
  generatedAtUnix: number;
  /** Rows received before signature checks and deduplication. */
  received: number;
  /** Older directories can truncate the book without saying so. */
  complete: boolean;
  total: number | null;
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
const MAX_PAGES = 64;

function evidence(raw: unknown): ProbeEvidence | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const p = raw as JsonRecord;
  return {
    hardware: p.hardware === "declared" || p.hardware === "linked" ? p.hardware : "unknown",
    verified: false,
    source: p.source === "directory_probe" ? p.source : "none",
    tools: p.tools === "passed" || p.tools === "failed" || p.tools === "unsupported" ? p.tools : "untested",
    probes_total: measurement(p.probes_total) ?? 0,
    last_pass_at_unix: measurement(p.last_pass_at_unix),
    fresh_until_unix: measurement(p.fresh_until_unix),
    next_probe_at_unix: measurement(p.next_probe_at_unix),
    busy: p.busy === true,
  };
}

export class DirectoryClient {
  constructor(
    private readonly config: Pick<StarcastConfig, "directoryUrl" | "allowLocalEndpoints" | "chain">,
    private readonly fetch: FetchLike = browserFetch,
    private readonly now: () => number = Date.now,
  ) {}

  getHistory(model: string, sellerPk?: string, signal?: AbortSignal) {
    return readPriceHistory(this.config, path => this.#get(path, signal), model, sellerPk, this.now(), signal);
  }

  async #book(signal?: AbortSignal, model?: string) {
    try {
      return await this.#readPages(signal, model);
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 409 && ["snapshot_expired", "invalid_cursor"].includes(e.code))) throw e;
      // Never merge a partial old snapshot into its replacement.
      return this.#readPages(signal, model);
    }
  }

  async #readPages(signal?: AbortSignal, model?: string) {
    const listed: JsonRecord[] = [];
    const cursors = new Set<string>();
    let generatedAtUnix = 0;
    let snapshot = "";
    let cursor = "";
    let complete = false;
    let total: number | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      signal?.throwIfAborted();
      const params = new URLSearchParams();
      if (model) params.set("model", model);
      if (cursor) params.set("cursor", cursor);
      const raw = await this.#get("/v1/offerings" + (params.size ? `?${params}` : ""), signal);
      const generated = readInteger(raw.generated_at_unix, "generated_at_unix");
      const offset = listed.length;
      const batch = readArray(raw.offerings, "offerings", MAX_LISTED);
      for (const value of batch.slice(0, MAX_LISTED - offset)) listed.push(readRecord(value, "offering"));
      if (!page) generatedAtUnix = generated;
      if (!page && raw.snapshot_id === undefined) break;
      const id = readString(raw.snapshot_id, "snapshot_id", 256);
      const count = readInteger(raw.total, "total");
      if (!page) {
        snapshot = id;
        total = count;
      }
      if (snapshot !== id || count !== total || generatedAtUnix !== generated || raw.offset !== offset ||
          raw.settlement_chain !== this.config.chain || offset + batch.length > count) {
        throw new ValidationError("The directory changed during refresh. Try again.");
      }
      if (raw.next_cursor == null) {
        if (raw.complete !== true || offset + batch.length !== count) throw new ValidationError("Incomplete directory page");
        complete = listed.length === count;
        break;
      }
      cursor = readString(raw.next_cursor, "next_cursor", 1024);
      if (!batch.length || raw.complete || cursors.has(cursor)) throw new ValidationError("Invalid directory cursor");
      cursors.add(cursor);
      if (listed.length >= MAX_LISTED) break;
    }
    return { listed, generatedAtUnix, complete, total };
  }

  async getOfferings(signal?: AbortSignal, model?: string): Promise<OfferingList> {
    const { listed, generatedAtUnix, complete, total } = await this.#book(signal, model);
    // Every offering of a seller comes with the same manifest.
    const manifests = new Map<string, Promise<SignedOfferingManifest | RejectedManifest>>();
    const offers = new Map<string, DirectoryOffering>();
    const rejected = new Map<string, RejectedManifest>();
    for (const candidate of listed) {
      signal?.throwIfAborted();
      const sellerPk = String(candidate.seller_id);
      if (!/^[a-f0-9]{64}$/.test(sellerPk)) {
        rejected.set("unknown", { sellerPk: "", reason: "invalid", message: "Invalid seller identifier" });
        continue;
      }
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
      const id = offeringId(manifest.seller_ed25519_pk, offering.service_id);
      const previous = offers.get(id);
      if (previous && previous.manifest.issued_at_unix >= manifest.issued_at_unix) continue;
      offers.set(id, {
        id,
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
        evidence: evidence(candidate.evidence),
      });
    }
    return {
      generatedAtUnix, total, received: listed.length,
      complete: complete && rejected.size === 0 && offers.size === listed.length,
      offerings: [...offers.values()],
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

  /** Lookup must not silently prefer another seller when the selection was on a later page. */
  async fetchManifest(sellerPk: string, serviceId?: string, signal?: AbortSignal, rules?: { tools?: boolean }): Promise<unknown> {
    // The buyer verifies the original signature with its own clock, including on recovery.
    const { listed } = await this.#book(signal, serviceId);
    const matches = listed.filter(item => item.seller_id === sellerPk &&
      (!serviceId || (item.offering as JsonRecord | undefined)?.service_id === serviceId));
    const issuedAt = (item: JsonRecord) => measurement((item.manifest as JsonRecord | undefined)?.issued_at_unix) ?? 0;
    const found = matches.sort((a, b) => issuedAt(b) - issuedAt(a))[0];
    if (!found) throw new ManifestError("invalid", "The directory does not list this seller any more");
    const checks = evidence(found.evidence);
    if (serviceId && checks?.busy) throw new ValidationError("The selected seller is busy. Try again later.");
    if (rules?.tools && (checks?.tools === "failed" || checks?.tools === "unsupported")) {
      throw new ValidationError("Tool support is no longer confirmed. Review the seller in Market.");
    }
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
