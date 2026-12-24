/** Finding sellers. The first version asks a signed directory; a DHT can later replace it. */

import {
  type OfferingSpec,
  type SignedOfferingManifest,
  type VerificationTier,
  verifyManifest,
} from "./manifest.js";
import { HttpSellerTransport, SellerConnection } from "./seller_connection.js";
import { optional, readArray, readFinite, readInteger, readRecord } from "./validate.js";

export const OFFERING_SORTS = ["price", "latency", "quality"] as const;
export type OfferingSort = (typeof OFFERING_SORTS)[number];

export interface OfferingFilter {
  /** A `service_id` or one of its aliases. */
  model?: string;
  tier?: VerificationTier;
  max_output_nusd?: number;
  /** 0 to 1. */
  min_quality?: number;
  sort?: OfferingSort;
  limit?: number;
}

/** One offering of one seller, with what the directory measured. */
export interface SellerCandidate {
  /** The seller's Ed25519 key in hex. Names the seller in `/v1/route/:sellerId/...`. */
  seller_id: string;
  offering: OfferingSpec;
  /** Mean score of recent probes, 0 to 1. Null if the directory does not probe. */
  quality_score: number | null;
  ttft_ms: number | null;
  tokens_per_sec: number | null;
  last_probe_at_unix: number | null;
  /** As the seller signed it, so a buyer can check prices without trusting the directory. */
  manifest: SignedOfferingManifest;
}

export interface OfferingsResponse {
  generated_at_unix: number;
  offerings: SellerCandidate[];
}

export const OFFERING_STATUSES = ["pending", "listed", "suspended"] as const;
/** `pending` waits for its first passed probe; `suspended` failed too many in a row. */
export type OfferingStatus = (typeof OFFERING_STATUSES)[number];

/** Why an offering is not listed, kept vague so that it does not describe the probes. */
export type ProbeFailure = "unreachable" | "wrong_answer" | "bad_tool_call" | "bad_receipt" | "too_slow";

export interface PublishResponse {
  seller_id: string;
  expires_at_unix: number;
  offerings: { service_id: string; status: OfferingStatus; reason?: ProbeFailure }[];
}

export interface DiscoveryAdapter {
  publish(manifest: SignedOfferingManifest): Promise<PublishResponse>;
  query(filter: OfferingFilter): Promise<SellerCandidate[]>;
  dial(candidate: SellerCandidate): SellerConnection;
}

export class DirectoryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DirectoryError";
  }
}

const REQUEST_TIMEOUT_MS = 15_000;

export interface DirectoryDiscoveryOptions {
  /** Accept sellers on local hosts. For development only. */
  allowLocalEndpoints?: boolean;
  now?: () => number;
}

export class DirectoryDiscoveryAdapter implements DiscoveryAdapter {
  readonly #baseUrl: string;

  constructor(
    directoryUrl: string,
    private readonly options: DirectoryDiscoveryOptions = {},
  ) {
    this.#baseUrl = directoryUrl.replace(/\/+$/, "");
  }

  async publish(manifest: SignedOfferingManifest): Promise<PublishResponse> {
    const reply = await this.#fetchJson("/v1/manifests", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(manifest),
    });
    return reply as PublishResponse;
  }

  /** Leaves out any candidate whose signed manifest does not back up what the directory says. */
  async query(filter: OfferingFilter): Promise<SellerCandidate[]> {
    const params = new URLSearchParams();
    for (const [name, value] of Object.entries(filter)) {
      if (value !== undefined) params.set(name, String(value));
    }
    const reply = readRecord(await this.#fetchJson(`/v1/offerings?${params}`), "offerings reply");
    return readArray(reply.offerings, "offerings", 10_000).flatMap((entry) => {
      const candidate = this.#checkCandidate(entry);
      return candidate ? [candidate] : [];
    });
  }

  dial(candidate: SellerCandidate): SellerConnection {
    const direct = candidate.manifest.endpoint_url;
    return new SellerConnection(
      new HttpSellerTransport(
        direct ? `${direct}/v1` : `${this.#baseUrl}/v1/route/${candidate.seller_id}`,
      ),
    );
  }

  #checkCandidate(value: unknown): SellerCandidate | null {
    try {
      const raw = readRecord(value, "candidate");
      const manifest = verifyManifest(raw.manifest, {
        nowUnix: Math.floor((this.options.now ?? Date.now)() / 1000),
        allowLocalEndpoints: this.options.allowLocalEndpoints ?? false,
      });
      const claimed = readRecord(raw.offering, "candidate.offering");
      const offering = manifest.offerings.find((o) => o.service_id === claimed.service_id);
      if (!offering || raw.seller_id !== manifest.seller_ed25519_pk) return null;
      const measure = (name: string, max: number) =>
        optional(raw[name], (v) => readFinite(v, name, 0, max)) ?? null;
      return {
        seller_id: manifest.seller_ed25519_pk,
        offering,
        quality_score: measure("quality_score", 1),
        ttft_ms: measure("ttft_ms", Number.MAX_SAFE_INTEGER),
        tokens_per_sec: measure("tokens_per_sec", Number.MAX_SAFE_INTEGER),
        last_probe_at_unix:
          optional(raw.last_probe_at_unix, (v) => readInteger(v, "last_probe_at_unix")) ?? null,
        manifest,
      };
    } catch {
      return null;
    }
  }

  async #fetchJson(path: string, init: RequestInit = {}): Promise<unknown> {
    const response = await fetch(`${this.#baseUrl}${path}`, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const body: unknown = await response.json().catch(() => null);
    if (response.ok) return body;
    const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
    throw new DirectoryError(
      response.status,
      error?.code ?? "unknown",
      error?.message ?? `The directory answered with HTTP ${response.status}`,
    );
  }
}
