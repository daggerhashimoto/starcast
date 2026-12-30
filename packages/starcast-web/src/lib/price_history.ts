/** A public price timeline is a historical comparison source only. No object here is a live offer. */
import type { Attempt } from "./activity.js";
import { canonicalHashHex } from "./bytes.js";
import type { StarcastConfig } from "./config.js";
import { type OfferingSpec, manifestExpiresAt, verifyManifest } from "./manifest.js";
import { type ReferenceRate, matchedSavings, processorPath, serviceTier } from "./market.js";
import { type JsonRecord, ValidationError, readArray, readBoolean, readHex, readInteger, readRecord, readString } from "./validate.js";

export interface PublishedPrice {
  revision: number;
  observed: number;
  issued: number;
  expires: number;
  sellerPk: string;
  sellerAddress: string;
  version: string;
  offering: OfferingSpec;
  encrypted: boolean;
}
export interface PriceHistory {
  model: string;
  observedAt: number;
  rows: PublishedPrice[];
  truncated: boolean;
  more: boolean;
}
const LIMIT = 25;
const PAGES = 4;
type Read = (query: string) => Promise<JsonRecord>;

export async function readPriceHistory(config: Pick<StarcastConfig, "chain" | "allowLocalEndpoints">,
  read: Read, model: string, sellerPk: string | undefined, now: number, signal?: AbortSignal): Promise<PriceHistory> {
  const params = new URLSearchParams({ model: readString(model, "model", 128), limit: String(LIMIT) });
  if (sellerPk) params.set("seller_id", readHex(sellerPk, "seller_id", 32));
  const rows: PublishedPrice[] = [];
  let upper = Number.MAX_SAFE_INTEGER;
  let observedAt = 0;
  let truncated = false;
  let more = false;
  for (let page = 0; page < PAGES; page++) {
    signal?.throwIfAborted();
    const raw = await read("/v1/models/history?" + params);
    const generated = readInteger(raw.generated_at_unix, "history date", 1, Math.floor(now / 1000) + 60);
    if (generated * 1000 < now - 120_000 || raw.service_id !== model ||
        raw.source !== "signed_publications" || raw.settlement_chain !== config.chain) {
      throw new ValidationError("Historical prices are stale or for another market");
    }
    if (!page) observedAt = generated;
    truncated = readBoolean(raw.truncated, "truncated") || truncated;
    const observations = readArray(raw.observations, "observations", LIMIT);
    for (const candidate of observations) {
      signal?.throwIfAborted();
      const r = readRecord(candidate, "observation");
      const revision = readInteger(r.revision, "revision", 1, upper - 1);
      const observed = readInteger(r.observed_at_unix, "observed", 1, Math.min(observedAt, generated));
      const manifest = await verifyManifest(r.manifest, { nowUnix: observed, allowLocalEndpoints: config.allowLocalEndpoints });
      const offering = manifest.offerings.find(o => o.service_id === model);
      if (!offering || !manifest.settlement_chains.includes(config.chain) || r.service_id !== model ||
          sellerPk && r.seller_id !== sellerPk || r.seller_id !== manifest.seller_ed25519_pk ||
          manifest.issued_at_unix !== r.issued_at_unix || manifestExpiresAt(manifest) !== r.expires_at_unix ||
          r.manifest_digest !== await canonicalHashHex(r.manifest) ||
          (rows.length && observed > rows.at(-1)!.observed)) {
        throw new ValidationError("Could not match a historical publication to the selected seller, model and date");
      }
      rows.push({ revision, observed, issued: manifest.issued_at_unix, expires: manifestExpiresAt(manifest),
        sellerPk: manifest.seller_ed25519_pk, sellerAddress: manifest.seller_address,
        version: readHex(r.manifest_digest, "version", 32), offering, encrypted: !!manifest.encryption_x25519_pk });
      upper = revision;
    }
    more = raw.next_before !== null;
    if (!more) break;
    if (!observations.length || raw.next_before !== upper) throw new ValidationError("Incomplete history page");
    params.set("before", String(upper));
  }
  signal?.throwIfAborted();
  return { model, observedAt, rows, truncated, more };
}

/** A newer publication ends the preceding window even if its TTL has not yet elapsed.
 * Renewals absent from the public log never extend a comparison window by inference. */
export function referenceRates(history: PriceHistory, seller: string): ReferenceRate[] {
  const rates: ReferenceRate[] = [];
  let until = history.observedAt + 1;
  for (const row of history.rows) {
    if (row.sellerPk !== seller) continue;
    const from = Math.max(row.issued, row.observed);
    const end = Math.min(row.expires, until);
    until = row.observed;
    const path = processorPath(row.offering);
    if (from >= end || path[1] === "unknown" || path[1] === "conflict") continue;
    rates.push({ version: row.version, serviceId: history.model, tier: serviceTier(row.offering, row.encrypted),
      validFrom: from * 1000, validUntil: end * 1000, pricing: row.offering.pricing_nusd });
  }
  return rates;
}

export function compareBills(entries: readonly Attempt[], history: PriceHistory, seller: string) {
  const rates = referenceRates(history, seller);
  const turns = entries.flatMap(e => !e.bill || e.stage === "disputed" || e.serviceId !== history.model ? [] : [{
    serviceId: e.serviceId, tier: e.sellerPk === seller || !e.sellerPk ? "" : e.tier ?? "",
    sameSeller: e.sellerPk === seller,
    at: e.startedAt, actualNusd: BigInt(e.bill.turnNusd), usage: e.bill.usage,
  }]);
  const counts = { same_seller: 0, missing_tier: 0, other_tier: 0, no_rate: 0, overlap: 0, zero: 0 };
  const used = new Set<ReferenceRate>();
  const comparison = matchedSavings(turns, rates, (source, index) => {
    if (typeof source !== "string") { used.add(source); return; }
    const turn = turns[index]!;
    counts[turn.sameSeller ? "same_seller" : !turn.tier ? "missing_tier" : source]++;
  });
  return { ...comparison, excluded: counts, rates: rates.filter(rate => used.has(rate)) };
}

/** Aggregates and public reference versions only. Keep the request journal, addresses and buyer filters local. */
export function exportComparison(history: PriceHistory, comparison: ReturnType<typeof compareBills>) {
  return JSON.stringify({ schema: "starcast-price-comparison-v1", network: "stellar-testnet", model: history.model,
    observed_at_unix: history.observedAt, history_limited: history.truncated || history.more,
    matched: comparison.matched, total: comparison.total, excluded: comparison.excluded,
    actual_nusd: String(comparison.actual), reference_nusd: String(comparison.baseline),
    reference_minus_actual_nusd: String(comparison.difference), basis_points: comparison.basisPoints?.toString() ?? null,
    references: comparison.rates.map(r => ({ publication: r.version, from_unix_ms: r.validFrom, until_unix_ms: r.validUntil })),
  }, null, 2);
}
