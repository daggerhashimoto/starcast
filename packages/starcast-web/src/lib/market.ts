/** One pure decision for discovery, quote, tool handoff and buyer admission. */
import { canonicalJson } from "./bytes.js";
import type { DirectoryOffering } from "./directory.js";
import { type BuyerProtocol, type OfferingSpec, type SignedOfferingManifest, manifestExpiresAt } from "./manifest.js";
import {
  type PricingNusd, type Usage, ZERO_USAGE, nanodollarsToStroopsCeil, turnNanodollars,
} from "./metering.js";
import { ValidationError, readInteger } from "./validate.js";

export interface TokenPlan {
  total_input: number;
  cached_included: number;
  cache_write: number;
  output: number;
}
export const SHORT_CHAT: TokenPlan = { total_input: 1_000, cached_included: 0, cache_write: 0, output: 500 };

export interface Requirements {
  service_id?: string;
  seller_id?: string;
  encrypted?: boolean;
  verified_tee?: boolean;
  tools?: boolean;
  reasoning?: boolean;
  required_protocol?: BuyerProtocol;
  max_input_nusd_per_token?: number;
  max_output_nusd_per_token?: number;
  local_only?: boolean;
  verified_region?: string;
  verified_retention?: boolean;
}

export function planUsage(plan: TokenPlan): Usage {
  const total = readInteger(plan.total_input, "Total input", 0, 100_000_000);
  const read = readInteger(plan.cached_included, "Cache reads", 0, total);
  const write = readInteger(plan.cache_write, "Cache writes", 0, total);
  if (read + write > total) throw new ValidationError("Cache reads and writes together exceed total input");
  return {
    ...ZERO_USAGE, input_tokens: total - read - write, cache_read_tokens: read, cache_write_tokens: write,
    output_tokens: readInteger(plan.output, "Output", 1, 10_000_000),
  };
}

/** A declaration is attributable to this seller. It is never independent processor evidence. */
export function processorPath(offer: Pick<OfferingSpec, "aliases" | "service_id">): string[] {
  const declarations = [offer.service_id, ...offer.aliases].filter(a => /^starcast\/(?:hosted|local)(?:\/|$)/i.test(a));
  if (!declarations.length) return ["seller", "unknown"];
  if (declarations.length !== 1) return ["seller", "conflict"];
  const alias = declarations[0]!;
  if (alias === `starcast/local/${offer.service_id}` || (alias === offer.service_id && /^starcast\/local\/.+$/.test(alias))) return ["seller", "local"];
  const parts = /^starcast\/hosted\/([a-z0-9][a-z0-9._-]{0,62})\/(.+)$/.exec(alias);
  if (!parts || (alias !== offer.service_id && parts[2] !== offer.service_id)) return ["seller", "conflict"];
  return ["seller", "hosted", parts[1]!];
}

/** Keep the receipt and export format stable, including records with no named provider. */
export function processorLabel(offer: Pick<OfferingSpec, "aliases" | "service_id">): string {
  const [, kind, id] = processorPath(offer);
  switch (kind) {
    case "local": return "Local processing declared";
    case "conflict": return "Conflicting processor declarations";
    case "hosted": return `Hosted by ${id}`;
    default: return "Further processing undeclared";
  }
}

/** Only named providers belong in the UI. */
export function receiptProvider(label: string): string | null {
  return label.startsWith("Hosted by ") ? label.slice("Hosted by ".length) || null : null;
}

export function providerName(offer: Pick<OfferingSpec, "aliases" | "service_id">): string | null {
  return receiptProvider(processorLabel(offer));
}

/** Renewing timestamps or the seller's transport key does not change who gets paid or what they offered. */
export function materialTerms(manifest: SignedOfferingManifest, offering: OfferingSpec): string {
  return canonicalJson({
    seller: manifest.seller_ed25519_pk, endpoint: manifest.endpoint_url, mode: manifest.endpoint_mode,
    encrypted: !!manifest.encryption_x25519_pk, offering,
  });
}
export function offerTerms(item: DirectoryOffering) {
  return materialTerms(item.manifest, item.offering);
}

export const exclusion = {
  unreachable: "This device cannot reach the seller",
  expired: "This price has expired",
  conflict: "The seller listed conflicting providers",
  busy: "The seller is busy",
  seller: "Different seller",
  service: "Different model",
  transport: "Choose an encrypted model",
  tee: "Hardware verification is unavailable",
  region: "Starcast can’t verify where this model runs",
  retention: "Starcast can’t verify how long messages are kept",
  local: "Doesn’t match the “Run by seller” filter",
  protocol: "This seller doesn’t support your tool’s API",
  tools: "Tool support is missing or unconfirmed",
  reasoning: "No reasoning support",
  context: "Your input and reply won’t fit in this model’s context",
  output: "The reply would exceed this model’s limit",
  minimum: "This provider requires at least 16 output tokens",
  price: "A rate exceeds your price limit",
};
export type Exclusion = keyof typeof exclusion;

export function rateCeilings(pricing: PricingNusd, inputBound = Infinity) {
  const schedules = pricing.long_context && inputBound > pricing.long_context_threshold ? [pricing, pricing.long_context] : [pricing];
  return {
    input: Math.max(...schedules.flatMap(p => [p.input, p.cache_read, p.cache_write])),
    output: Math.max(...schedules.map(p => p.output)),
  };
}

export function restrictions(item: DirectoryOffering, rules: Requirements, nowMs: number, plan?: TokenPlan): Exclusion[] {
  const o = item.offering;
  const path = processorPath(o);
  const result: Exclusion[] = [];
  if (!item.isReachable) result.push("unreachable");
  if (manifestExpiresAt(item.manifest) <= nowMs / 1_000) result.push("expired");
  if (path[1] === "conflict") result.push("conflict");
  if (item.evidence?.busy) result.push("busy");
  if (rules.seller_id && rules.seller_id !== item.sellerPk) result.push("seller");
  if (rules.service_id && rules.service_id !== o.service_id) result.push("service");
  if (rules.encrypted && !item.supportsE2ee) result.push("transport");
  // No client verifier yet. A string, seller tier, URL or unsigned directory flag is insufficient.
  if (rules.verified_tee) result.push("tee");
  if (rules.verified_region) result.push("region");
  if (rules.verified_retention) result.push("retention");
  if (rules.local_only && path[1] !== "local") result.push("local");
  if (rules.required_protocol && !o.protocols.includes(rules.required_protocol)) result.push("protocol");
  if (rules.tools && (o.supports_tools !== true || ["failed", "unsupported"].includes(item.evidence?.tools ?? ""))) result.push("tools");
  if (rules.reasoning && !o.supports_reasoning) result.push("reasoning");
  if (plan) {
    if (plan.total_input + plan.output > o.context_length) result.push("context");
    if (plan.output > o.max_output_tokens) result.push("output");
  }
  const rates = rateCeilings(o.pricing_nusd);
  if (rates.input > (rules.max_input_nusd_per_token ?? Infinity) ||
      rates.output > (rules.max_output_nusd_per_token ?? Infinity)) result.push("price");
  return result;
}

export function pricePlan(plan: TokenPlan, rates: PricingNusd) {
  const usage = planUsage(plan);
  const expected = turnNanodollars(usage, rates);
  const cold = turnNanodollars({ ...usage, input_tokens: usage.input_tokens + usage.cache_read_tokens, cache_read_tokens: 0 }, rates);
  return {
    expected, cold, expectedStroops: nanodollarsToStroopsCeil(expected), coldStroops: nanodollarsToStroopsCeil(cold),
    long: rates.long_context_threshold > 0 && plan.total_input > rates.long_context_threshold,
  };
}

export function evaluateMarket(items: readonly DirectoryOffering[], rules: Requirements, plan: TokenPlan, nowMs: number, outputLimit = plan.output) {
  planUsage(plan);
  readInteger(outputLimit, "Output limit", plan.output, 10_000_000);
  const rows = items.map(item => ({
    item,
    reasons: restrictions(item, rules, nowMs, { ...plan, output: outputLimit }),
    quote: pricePlan(plan, item.offering.pricing_nusd),
  }));
  const eligible = rows.filter(r => r.reasons.length === 0).sort((a,b) =>
    a.quote.expected < b.quote.expected ? -1 : a.quote.expected > b.quote.expected ? 1 : a.item.id.localeCompare(b.item.id));
  return { eligible, excluded: rows.filter(r => r.reasons.length > 0) };
}

export type MarketRow = ReturnType<typeof evaluateMarket>["eligible"][number];

/** A model is the exact service ID. Seller-specific terms still belong to individual offers. */
export function byModel(rows: MarketRow[]) {
  const groups = new Map<string, MarketRow[]>();
  for (const row of rows) {
    const id = row.item.offering.service_id;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

export function exactUsdc(stroops: bigint): string {
  return `${stroops / 10_000_000n}.${(stroops % 10_000_000n).toString().padStart(7, "0")}`;
}

/** A price comparison must cover the same work, time window, model and service tier. */
export function serviceTier(offer: OfferingSpec, encrypted: boolean) {
  return canonicalJson([processorPath(offer), offer.verification_tier, encrypted, offer.context_length,
    offer.max_output_tokens, !!offer.supports_reasoning, offer.supports_tools ?? null, [...offer.protocols].sort()]);
}

export interface ReferenceRate {
  version: string;
  serviceId: string;
  tier: string;
  validFrom: number;
  validUntil: number;
  pricing: PricingNusd;
}
export interface BilledUsage {
  serviceId: string;
  tier: string;
  at: number;
  actualNusd: bigint;
  usage: Usage;
}
export type ComparisonIssue = "other_tier" | "no_rate" | "overlap" | "zero";
export function matchedSavings(turns: BilledUsage[], references: ReferenceRate[],
  observe?: (source: ReferenceRate | ComparisonIssue, index: number) => void) {
  let baseline = 0n, actual = 0n, matched = 0;
  for (const [index, turn] of turns.entries()) {
    const available = references.filter(r => r.serviceId === turn.serviceId && r.version && r.validFrom <= turn.at && r.validUntil > turn.at);
    const valid = available.filter(r => r.tier === turn.tier);
    if (valid.length !== 1) {
      observe?.(valid.length > 1 ? "overlap" : available.length ? "other_tier" : "no_rate", index);
      continue;
    }
    const reference = valid[0]!;
    const rate = turnNanodollars(turn.usage, reference.pricing);
    if (rate === 0n) { observe?.("zero", index); continue; }
    observe?.(reference, index);
    baseline += rate;
    actual += turn.actualNusd;
    matched++;
  }
  return { matched, total: turns.length, baseline, actual, difference: baseline - actual,
    basisPoints: baseline ? (baseline - actual) * 10_000n / baseline : null };
}
