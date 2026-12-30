/** The signed manifests of all sellers, in memory. Sellers send theirs again every minute. */

import {
  MAX_MANIFEST_TTL_SEC,
  type OfferingSpec,
  type OfferingFilter,
  type SellerCandidate,
  type SettlementChain,
  type SignedOfferingManifest,
  canonicalHashHex,
  manifestExpiresAt,
  readArray,
  readHex,
  readInteger,
  readRecord,
  verifyManifest,
} from "@starcast/protocol";
import type { OfferEvidence, QualityTracker } from "./quality.js";

export class RegistryError extends Error {
  constructor(
    readonly code: "stale_manifest" | "wrong_chain" | "tier_not_supported" | "directory_full",
    message: string,
  ) {
    super(message);
    this.name = "RegistryError";
  }
}

export interface SellerEntry {
  sellerId: string;
  manifest: SignedOfferingManifest;
  /** Exactly as received. Buyers check the signature over these fields. */
  raw: SignedOfferingManifest;
  manifestDigest: string;
  terms: ReadonlyMap<string, string>;
}

export interface RegistryOptions {
  chain: SettlementChain;
  allowLocalEndpoints: boolean;
  maxSellers: number;
  now: () => number;
}

export class Registry {
  readonly #sellers = new Map<string, SellerEntry>();
  /** Keep the high-water mark until even the longest earlier manifest has expired. */
  readonly #withdrawals = new Map<string, number>();

  constructor(private readonly options: RegistryOptions) {}

  publish(value: unknown): SellerEntry {
    const manifest = verifyManifest(value, {
      nowUnix: this.#nowUnix(),
      allowLocalEndpoints: this.options.allowLocalEndpoints,
    });
    if (!manifest.settlement_chains.includes(this.options.chain)) {
      throw new RegistryError("wrong_chain", `This directory only lists sellers on ${this.options.chain}`);
    }
    if (manifest.offerings.some((offering) => offering.verification_tier !== "community")) {
      throw new RegistryError(
        "tier_not_supported",
        "This directory cannot check hardware attestation yet, so it does not list tee_e2ee offerings",
      );
    }
    const sellerId = manifest.seller_ed25519_pk;
    if (manifest.issued_at_unix <= (this.#withdrawals.get(sellerId) ?? -1)) {
      throw new RegistryError("stale_manifest", "This seller withdrew its listing. Publish newer terms");
    }
    const known = this.#sellers.get(sellerId);
    if (known && manifest.issued_at_unix < known.manifest.issued_at_unix) {
      throw new RegistryError("stale_manifest", "A newer manifest of this seller is already listed");
    }
    if (!known && this.#sellers.size >= this.options.maxSellers) {
      for (const id of this.#sellers.keys()) this.get(id);
      if (this.#sellers.size >= this.options.maxSellers) {
        throw new RegistryError("directory_full", "This directory has no room for another seller");
      }
    }
    const raw = value as SignedOfferingManifest;
    const entry = {
      sellerId, manifest, raw, manifestDigest: canonicalHashHex(raw),
      terms: new Map(raw.offerings.map((offering) => [offering.service_id, termsDigest(raw, offering)])),
    };
    this.#sellers.set(sellerId, entry);
    return entry;
  }

  get(sellerId: string): SellerEntry | undefined {
    const entry = this.#sellers.get(sellerId);
    if (entry && manifestExpiresAt(entry.manifest) <= this.#nowUnix()) {
      this.#sellers.delete(sellerId);
      return undefined;
    }
    return entry;
  }

  /** Every seller whose manifest is still valid. */
  entries(): SellerEntry[] {
    return [...this.#sellers.keys()].flatMap((sellerId) =>
      this.isPaused(sellerId) ? [] : this.get(sellerId) ?? []);
  }

  isPaused(sellerId: string): boolean {
    const at = this.#withdrawals.get(sellerId);
    if (at === undefined) return false;
    if (at + MAX_MANIFEST_TTL_SEC <= this.#nowUnix()) {
      this.#withdrawals.delete(sellerId);
      return false;
    }
    return (this.get(sellerId)?.manifest.issued_at_unix ?? 0) <= at;
  }

  withdraw(sellerId: string, at: number): void {
    const known = this.get(sellerId);
    if (!known && !this.isPaused(sellerId)) throw new RegistryError("stale_manifest", "No active listing");
    if (at < Math.max(this.#withdrawals.get(sellerId) ?? 0, known?.manifest.issued_at_unix ?? 0)) {
      throw new RegistryError("stale_manifest", "Newer seller instructions are already on record");
    }
    this.#withdrawals.set(sellerId, at);
  }

  withdrawals(): { seller_id: string; issued_at_unix: number }[] {
    return [...this.#withdrawals].flatMap(([seller_id, issued_at_unix]) =>
      issued_at_unix + MAX_MANIFEST_TTL_SEC > this.#nowUnix() ? [{ seller_id, issued_at_unix }] : []);
  }

  restoreWithdrawals(value: unknown): void {
    for (const item of readArray(value, "withdrawals", 1_000_000)) {
      const row = readRecord(item, "withdrawal");
      this.#withdrawals.set(readHex(row.seller_id, "seller_id", 32), readInteger(row.issued_at_unix, "issued_at_unix"));
    }
  }

  #nowUnix(): number {
    return Math.floor(this.options.now() / 1000);
  }
}

/** Routine renewals and unrelated models don't change a buyer's terms. Keep signed extensions. */
export function termsDigest(manifest: SignedOfferingManifest, offering: OfferingSpec): string {
  const { sig, issued_at_unix, ttl_sec, offerings, encryption_x25519_pk, ...seller } = manifest;
  return canonicalHashHex({ ...seller, encrypted: !!encryption_x25519_pk, offering });
}

export interface CatalogEntry extends SellerCandidate {
  manifest_digest: string;
  terms_digest: string;
  evidence: OfferEvidence;
}

/** Most offerings of one seller in an answer, so that nobody can fill it alone. */
export const MAX_OFFERINGS_PER_SELLER = 16;

const nullsLast = (value: number | null) => value ?? Number.POSITIVE_INFINITY;

/** Typical chat traffic reads about three tokens for each one it writes. */
const blendedPrice = ({ offering }: SellerCandidate) =>
  3 * offering.pricing_nusd.input + offering.pricing_nusd.output;
const byQuality = (a: SellerCandidate, b: SellerCandidate) =>
  (b.quality_score ?? 0) - (a.quality_score ?? 0);

const ORDER: Record<string, (a: SellerCandidate, b: SellerCandidate) => number> = {
  price: (a, b) => blendedPrice(a) - blendedPrice(b) || byQuality(a, b),
  // Infinity minus Infinity is NaN, which `||` skips like 0.
  latency: (a, b) => nullsLast(a.ttft_ms) - nullsLast(b.ttft_ms) || byQuality(a, b),
  quality: (a, b) => byQuality(a, b) || blendedPrice(a) - blendedPrice(b),
};

export function listedOfferings(
  sellers: SellerEntry[],
  quality: QualityTracker,
  probing: boolean,
): CatalogEntry[] {
  return sellers.flatMap(({ sellerId, manifest, raw, manifestDigest, terms }) =>
    manifest.offerings.flatMap((offering): CatalogEntry[] => {
      const measured = quality.get(sellerId, offering.service_id);
      if (measured.status !== "listed" || !quality.admissible(sellerId, offering)) return [];
      return [
        {
          seller_id: sellerId,
          offering,
          manifest_digest: manifestDigest,
          terms_digest: terms.get(offering.service_id)!,
          evidence: quality.evidence(sellerId, offering, probing),
          quality_score: measured.score,
          ttft_ms: measured.ttftMs,
          tokens_per_sec: measured.tokensPerSec,
          last_probe_at_unix: measured.lastProbeAtUnix,
          manifest: raw,
        },
      ];
    }),
  );
}

const compare = (a: string, b: string) => a === b ? 0 : a < b ? -1 : 1;

/** Retain the original per-seller fairness limit on each page. Deferred offers are still reachable. */
export function catalogPages(candidates: CatalogEntry[], filter: OfferingFilter): CatalogEntry[][] {
  const model = filter.model?.toLowerCase();
  const order = ORDER[filter.sort ?? "price"]!;
  const matches = candidates.filter(({ offering, quality_score }) =>
    (!model || [offering.service_id, ...offering.aliases].some((n) => n.toLowerCase() === model)) &&
    (!filter.tier || offering.verification_tier === filter.tier) &&
    (filter.max_output_nusd === undefined || offering.pricing_nusd.output <= filter.max_output_nusd) &&
    (filter.min_quality === undefined || (quality_score ?? 0) >= filter.min_quality));
  matches.sort((a, b) => order(a, b) ||
    compare(a.seller_id, b.seller_id) || compare(a.offering.service_id, b.offering.service_id));
  const pages: CatalogEntry[][] = [[]];
  const sellers = new Map<string, { page: number; count: number }>();
  const limit = filter.limit ?? 100;
  let firstFree = 0;
  for (const candidate of matches) {
    const id = candidate.seller_id;
    const last = sellers.get(id);
    let page = Math.max(firstFree, last?.page ?? 0);
    if (last?.page === page && last.count === MAX_OFFERINGS_PER_SELLER) page++;
    while (pages[page]?.length === limit) page++;
    (pages[page] ??= []).push(candidate);
    sellers.set(id, { page, count: last?.page === page ? last.count + 1 : 1 });
    while (pages[firstFree]?.length === limit) firstFree++;
  }
  return pages;
}

export function findOfferings(sellers: SellerEntry[], quality: QualityTracker, filter: OfferingFilter): SellerCandidate[] {
  return catalogPages(listedOfferings(sellers, quality, true), filter)[0]!;
}
