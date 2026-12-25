/** The signed manifests of all sellers, in memory. Sellers send theirs again every minute. */

import {
  type OfferingFilter,
  type SellerCandidate,
  type SettlementChain,
  type SignedOfferingManifest,
  manifestExpiresAt,
  verifyManifest,
} from "@starcast/protocol";
import type { QualityTracker } from "./quality.js";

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
}

export interface RegistryOptions {
  chain: SettlementChain;
  allowLocalEndpoints: boolean;
  maxSellers: number;
  now: () => number;
}

export class Registry {
  readonly #sellers = new Map<string, SellerEntry>();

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
    const known = this.#sellers.get(sellerId);
    if (known && manifest.issued_at_unix < known.manifest.issued_at_unix) {
      throw new RegistryError("stale_manifest", "A newer manifest of this seller is already listed");
    }
    if (!known && this.entries().length >= this.options.maxSellers) {
      throw new RegistryError("directory_full", "This directory has no room for another seller");
    }
    const entry = { sellerId, manifest, raw: value as SignedOfferingManifest };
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
    return [...this.#sellers.keys()].flatMap((sellerId) => this.get(sellerId) ?? []);
  }

  #nowUnix(): number {
    return Math.floor(this.options.now() / 1000);
  }
}

/** Most offerings of one seller in an answer, so that nobody can fill it alone. */
const MAX_OFFERINGS_PER_SELLER = 16;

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

export function findOfferings(
  sellers: SellerEntry[],
  quality: QualityTracker,
  filter: OfferingFilter,
): SellerCandidate[] {
  const model = filter.model?.toLowerCase();
  const candidates = sellers.flatMap(({ sellerId, manifest, raw }) =>
    manifest.offerings.flatMap((offering): SellerCandidate[] => {
      const measured = quality.get(sellerId, offering.service_id);
      const matches =
        measured.status === "listed" &&
        (!model || [offering.service_id, ...offering.aliases].some((n) => n.toLowerCase() === model)) &&
        (!filter.tier || offering.verification_tier === filter.tier) &&
        (filter.max_output_nusd === undefined ||
          offering.pricing_nusd.output <= filter.max_output_nusd) &&
        (filter.min_quality === undefined || (measured.score ?? 0) >= filter.min_quality);
      if (!matches) return [];
      return [
        {
          seller_id: sellerId,
          offering,
          quality_score: measured.score,
          ttft_ms: measured.ttftMs,
          tokens_per_sec: measured.tokensPerSec,
          last_probe_at_unix: measured.lastProbeAtUnix,
          manifest: raw,
        },
      ];
    }),
  );
  const shown = new Map<string, number>();
  return candidates
    .sort(ORDER[filter.sort ?? "price"])
    .filter(({ seller_id: sellerId }) => {
      const count = (shown.get(sellerId) ?? 0) + 1;
      shown.set(sellerId, count);
      return count <= MAX_OFFERINGS_PER_SELLER;
    })
    .slice(0, filter.limit);
}
