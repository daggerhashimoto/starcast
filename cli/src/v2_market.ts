/** The public profile contains no URL to fetch, signer or secret. Direct endpoints are compared
 * with a checked manifest. A profile alone never gives an application permission to spend. */
import * as fs from "node:fs";
import {
  BUYER_PROTOCOLS, type CanonicalInferRequest, type OfferingSpec, type SellerCandidate,
  manifestExpiresAt, readBaseUrl, readOffering,
} from "./v2_protocol.js";
import {
  type PricingNusd, type TokenRates, type Usage, MAX_I128, ValidationError, canonicalJson,
  maxBillableInputTokens, nanodollarsToStroopsCeil, readArray, readBoolean, readDecimal, readHex,
  readInteger, readOneOf, readRecord, readString, turnNanodollars,
} from "./v2_wire.js";

export type Protocol = (typeof BUYER_PROTOCOLS)[number];
export const CLIENT_NAMES = ["claude-code", "codex", "cursor", "openai", "anthropic", "curl"] as const;
export type ClientName = (typeof CLIENT_NAMES)[number];
export const ENDPOINTS: Record<Protocol, string> = {
  "openai-chat": "/v1/chat/completions",
  "openai-responses": "/v1/responses",
  "anthropic-messages": "/v1/messages",
};

export function clientRequirements(client: ClientName): { protocol: Protocol; tools: boolean } {
  return {
    protocol: client === "claude-code" || client === "anthropic" ? "anthropic-messages"
      : client === "codex" ? "openai-responses" : "openai-chat",
    tools: ["claude-code", "codex", "cursor"].includes(client),
  };
}

export interface Workload {
  total_input: number;
  cached_included: number;
  cache_write: number;
  output: number;
}

export interface SellerTerms {
  seller_id: string;
  endpoint_mode: "tunnel" | "direct";
  endpoint_url: string | null;
  processors: string[];
  offering: OfferingSpec;
}

export interface Selection {
  schema: "starcast-selection-v1";
  network: "stellar-testnet";
  policy_version: 1;
  selection_id: string;
  service_id: string;
  protocol: Protocol;
  required: { tools: boolean; reasoning: boolean; encrypted: true; verified_tee: boolean };
  workload: Workload;
  max_output_tokens: number;
  max_input_nusd_per_token: number;
  max_output_nusd_per_token: number;
  max_turn_stroops: string;
  daily_budget_stroops: string;
  expires_at_unix: number;
  sellers: SellerTerms[];
}

/** A listener or per-request constraint may narrow a reviewed selection, never expand it. */
export function effectiveProfile(profile: Selection, limits?: {
  mode?: string; maxInputRate?: number | null; maxOutputRate?: number | null;
} | null): Selection {
  return {
    ...profile,
    required: { ...profile.required, verified_tee: profile.required.verified_tee || limits?.mode === "tee_only" },
    max_input_nusd_per_token: Math.min(profile.max_input_nusd_per_token, limits?.maxInputRate ?? Infinity),
    max_output_nusd_per_token: Math.min(profile.max_output_nusd_per_token, limits?.maxOutputRate ?? Infinity),
  };
}

export function readWorkload(value: unknown): Workload {
  const w = readRecord(value, "workload");
  const total_input = readInteger(w.total_input, "total_input", 0, 100_000_000);
  const cached_included = readInteger(w.cached_included, "cached_included", 0, total_input);
  const cache_write = readInteger(w.cache_write, "cache_write", 0, total_input - cached_included);
  return { total_input, cached_included, cache_write, output: readInteger(w.output, "output", 0, 10_000_000) };
}

/** These markers are signed seller declarations. They do not establish verified execution. */
export function processorsFor(offer: Pick<OfferingSpec, "aliases" | "service_id">): string[] {
  const declarations = [offer.service_id, ...offer.aliases]
    .filter((id) => /^starcast\/(?:hosted|local)(?:\/|$)/i.test(id));
  if (!declarations.length) return ["seller", "unknown"];
  if (declarations.length !== 1) throw new ValidationError("The seller declares conflicting processor paths.");
  const id = declarations[0];
  if (id === "starcast/local/" + offer.service_id || (id === offer.service_id && /^starcast\/local\/.+$/.test(id))) {
    return ["seller", "local"];
  }
  const parts = /^starcast\/hosted\/([a-z0-9][a-z0-9._-]{0,62})\/(.+)$/.exec(id);
  if (!parts || (id !== offer.service_id && parts[2] !== offer.service_id)) {
    throw new ValidationError("Unrecognized processor declaration. Review the seller's aliases.");
  }
  return ["seller", "hosted", parts[1]];
}

export function sellerTerms(candidate: SellerCandidate): SellerTerms {
  const { seller_id, offering, manifest: { endpoint_mode, endpoint_url } } = candidate;
  return { seller_id, endpoint_mode, endpoint_url, processors: processorsFor(offering), offering };
}

function readSeller(value: unknown, model: string): SellerTerms {
  const row = readRecord(value, "seller");
  const offering = readOffering(row.offering, "offering");
  if (offering.service_id !== model) throw new ValidationError("A seller lists a different model.");
  const endpoint_mode = readOneOf(row.endpoint_mode, "endpoint_mode", ["tunnel", "direct"]);
  const endpoint_url = endpoint_mode === "tunnel" ? null
    : readBaseUrl(readString(row.endpoint_url, "endpoint_url", 512), "endpoint_url", { allowLocal: true });
  const processors = processorsFor(offering);
  if (canonicalJson(row.processors) !== canonicalJson(processors)) {
    throw new ValidationError("The processor list does not match the accepted seller declaration.");
  }
  return { seller_id: readHex(row.seller_id, "seller_id", 32), endpoint_mode, endpoint_url, processors, offering };
}

export function readSelection(value: unknown): Selection {
  const r = readRecord(value, "profile");
  const required = readRecord(r.required, "required");
  if (r.schema !== "starcast-selection-v1" || r.policy_version !== 1 ||
      r.network !== "stellar-testnet" || required.encrypted !== true) {
    throw new ValidationError("Use an encrypted Starcast selection v1 for Stellar Testnet.");
  }
  const service_id = readString(r.service_id, "service_id", 128);
  const sellers = readArray(r.sellers, "sellers", 64).map((row) => readSeller(row, service_id));
  if (!sellers.length || new Set(sellers.map((s) => s.seller_id)).size !== sellers.length) {
    throw new ValidationError("Approve at least one seller. Each seller must be listed only once.");
  }
  if (sellers.some((s) => canonicalJson(s.processors) !== canonicalJson(sellers[0].processors))) {
    throw new ValidationError("Every alternative must declare the same processor path.");
  }
  const workload = readWorkload(r.workload);
  const profile: Selection = {
    schema: "starcast-selection-v1", network: "stellar-testnet", policy_version: 1,
    selection_id: readHex(r.selection_id, "selection_id", 16),
    service_id, protocol: readOneOf(r.protocol, "protocol", BUYER_PROTOCOLS),
    required: {
      tools: readBoolean(required.tools, "tools"), reasoning: readBoolean(required.reasoning, "reasoning"),
      encrypted: true, verified_tee: readBoolean(required.verified_tee, "verified_tee"),
    },
    workload, sellers,
    max_output_tokens: readInteger(r.max_output_tokens, "max_output_tokens", Math.max(1, workload.output), 10_000_000),
    max_input_nusd_per_token: readInteger(r.max_input_nusd_per_token, "max_input_nusd_per_token", 0, 1_000_000_000),
    max_output_nusd_per_token: readInteger(r.max_output_nusd_per_token, "max_output_nusd_per_token", 0, 1_000_000_000),
    max_turn_stroops: readDecimal(r.max_turn_stroops, "max_turn_stroops", MAX_I128).toString(),
    daily_budget_stroops: readDecimal(r.daily_budget_stroops, "daily_budget_stroops", MAX_I128).toString(),
    expires_at_unix: readInteger(r.expires_at_unix, "expires_at_unix", 1, 8_640_000_000_000),
  };
  if (canonicalJson(profile) !== canonicalJson(r)) {
    throw new ValidationError("Unknown or noncanonical profile fields. Export a fresh selection.");
  }
  if (BigInt(profile.max_turn_stroops) === 0n || BigInt(profile.daily_budget_stroops) < BigInt(profile.max_turn_stroops)) {
    throw new ValidationError("Choose a positive request cap within the authorized daily allowance.");
  }
  return profile;
}

export function loadSelection(file: string): Selection {
  let value: unknown;
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 512 * 1024) throw new Error();
    value = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new ValidationError("Cannot read --profile. Supply a regular JSON file up to 512 KiB.");
  }
  return readSelection(value);
}

export function checkClient(profile: Selection, client: ClientName): void {
  const { protocol, tools } = clientRequirements(client);
  if (profile.protocol !== protocol || (tools && !profile.required.tools)) {
    throw new ValidationError("Choose a profile for " + protocol + (tools ? " with tools enabled." : "."));
  }
}

/** The first seller is the primary one chosen in Prism. Coding clients cannot
 * dynamically adopt a new seller header from the previous response. */
export function conversationSeller(profile: Selection, client: ClientName): string | undefined {
  return clientRequirements(client).tools && profile.sellers.length > 1
    ? readHex(profile.sellers[0].seller_id, "primary seller", 32) : undefined;
}

/** Conservative exposure is distinct from both the expected cost and v2's reserve heuristic. */
export function maximumRates(pricing: PricingNusd, bound: number): { input: number; output: number } {
  const rates: TokenRates[] = [pricing];
  if (pricing.long_context_threshold > 0 && bound > pricing.long_context_threshold && pricing.long_context) {
    rates.push(pricing.long_context);
  }
  return {
    input: Math.max(...rates.flatMap((r) => [r.input, r.cache_read, r.cache_write])),
    output: Math.max(...rates.map((r) => r.output)),
  };
}

export function maximumStroops(pricing: PricingNusd, inputBound: number, maximumOutput: number): bigint {
  const rate = maximumRates(pricing, inputBound);
  return nanodollarsToStroopsCeil(BigInt(inputBound) * BigInt(rate.input) + BigInt(maximumOutput) * BigInt(rate.output));
}

export function quote(w: Workload, pricing: PricingNusd) {
  const { total_input, cached_included, cache_write, output } = readWorkload(w);
  const usage: Usage = {
    input_tokens: total_input - cached_included - cache_write, cache_read_tokens: cached_included,
    cache_write_tokens: cache_write, output_tokens: output, reasoning_tokens: 0,
  };
  return {
    expected: turnNanodollars(usage, pricing),
    cold: turnNanodollars({ ...usage, input_tokens: total_input - cache_write, cache_read_tokens: 0 }, pricing),
  };
}

export interface MarketRequirements {
  service_id?: string;
  required_protocol?: Protocol;
  tools?: boolean;
  reasoning?: boolean;
  encrypted?: boolean;
  verified_tee?: boolean;
  max_input_nusd_per_token?: number;
  max_output_nusd_per_token?: number;
  max_output_tokens?: number;
  max_turn_stroops?: string;
  daily_budget_stroops?: string;
  required_region?: string;
  required_retention?: string;
}

export interface MarketRow {
  service_id: string;
  protocols: readonly string[];
  supports_tools?: boolean | null;
  supports_reasoning?: boolean | null;
  supports_encryption: boolean;
  context_length: number;
  max_output_tokens: number;
  pricing_nusd: PricingNusd;
  expires_at_unix: number;
  reachable: boolean;
}

export function exclusions(row: MarketRow, requirements: MarketRequirements, w: Workload, nowUnix: number): string[] {
  const reasons: string[] = [];
  const { total_input, output } = readWorkload(w);
  const max = requirements.max_output_tokens ?? output;
  const rate = maximumRates(row.pricing_nusd, total_input);
  if (row.expires_at_unix <= nowUnix) reasons.push("expired");
  if (requirements.service_id !== undefined && row.service_id !== requirements.service_id) reasons.push("model");
  if (requirements.required_protocol && !row.protocols.includes(requirements.required_protocol)) reasons.push("protocol");
  if (!row.reachable) reasons.push("transport");
  if (requirements.tools && row.supports_tools !== true) reasons.push("tools");
  if (requirements.reasoning && row.supports_reasoning !== true) reasons.push("reasoning");
  if (total_input + max > row.context_length) reasons.push("context");
  if (max > row.max_output_tokens || output > max) reasons.push("output");
  if (requirements.encrypted && !row.supports_encryption) reasons.push("encryption");
  if (requirements.verified_tee) reasons.push("unverified_hardware");
  if (requirements.required_region) reasons.push("unverified_region");
  if (requirements.required_retention) reasons.push("unverified_retention");
  if (requirements.max_input_nusd_per_token !== undefined && rate.input > requirements.max_input_nusd_per_token) reasons.push("input_rate");
  if (requirements.max_output_nusd_per_token !== undefined && rate.output > requirements.max_output_nusd_per_token) reasons.push("output_rate");
  const maximum = maximumStroops(row.pricing_nusd, total_input, max);
  if (requirements.max_turn_stroops !== undefined && maximum > BigInt(requirements.max_turn_stroops)) reasons.push("turn_cap");
  if (requirements.daily_budget_stroops !== undefined && maximum > BigInt(requirements.daily_budget_stroops)) reasons.push("daily_budget");
  return reasons;
}

export interface Decision {
  candidate: SellerCandidate;
  excluded: string[];
  expected: bigint;
  cold: bigint;
  maximum: bigint;
  inputBound: number;
}

/** Private pilot limits are additional to a seller manifest. Conversion to a provider request
 * happens on the seller, so final admission, the provider meter and its cost are seller-only. */
export function pilotExclusions(provider: string, context: number, bound: number, output: number, kind: string) {
  if (kind !== "text") return ["text_only"];
  if (provider !== "anthropic" && output < 16) return ["min_output"];
  return bound + output > context ? ["context"] : [];
}

export function evaluate(
  candidate: SellerCandidate, profile: Selection, request?: CanonicalInferRequest, nowUnix = Date.now() / 1000,
): Decision {
  const { offering, manifest } = candidate;
  const inputBound = request ? maxBillableInputTokens(Buffer.byteLength(JSON.stringify(request))) : profile.workload.total_input;
  const output = request?.max_output_tokens ?? profile.max_output_tokens;
  const tools = request?.tools?.length || request?.messages.some((m) => m.content.some((b) =>
    b.type === "tool_call" || b.type === "tool_result"));
  const reasoning = request?.reasoning_effort || request?.messages.some((m) => m.content.some((b) => b.type === "reasoning"));
  const requirements: MarketRequirements = {
    ...profile, ...profile.required, required_protocol: profile.protocol,
    tools: profile.required.tools || Boolean(tools), reasoning: profile.required.reasoning || Boolean(reasoning),
    max_output_tokens: output,
  };
  const excluded = exclusions({
    ...offering, expires_at_unix: manifestExpiresAt(manifest), reachable: true,
    supports_encryption: manifest.encryption_x25519_pk !== undefined,
  }, requirements, { total_input: inputBound, cached_included: 0, cache_write: 0, output }, nowUnix);
  if (profile.expires_at_unix <= nowUnix) excluded.push("profile_expired");
  if (!manifest.settlement_chains.includes(profile.network)) excluded.push("network");
  if (request && request.service_id !== profile.service_id) excluded.push("model");
  if (output > profile.max_output_tokens) excluded.push("output_cap");
  if (request?.messages.some((m) => m.content.some((b) => b.type === "image"))) excluded.push("modality");
  if (candidate.evidence?.busy) excluded.push("busy");
  if (requirements.tools && ["failed", "unsupported"].includes(candidate.evidence?.tools ?? "")) excluded.push("tool_probe");
  const accepted = profile.sellers.find((s) => s.seller_id === candidate.seller_id);
  if (!accepted) excluded.push("seller");
  else {
    try {
      const terms = sellerTerms(candidate);
      if (canonicalJson(terms.processors) !== canonicalJson(accepted.processors)) excluded.push("processors");
      if (canonicalJson(terms) !== canonicalJson(accepted)) excluded.push("terms_changed");
    } catch { excluded.push("processors"); }
  }
  return {
    candidate, excluded, inputBound, ...quote(profile.workload, offering.pricing_nusd),
    maximum: maximumStroops(offering.pricing_nusd, inputBound, output),
  };
}

/** Apply the same conversation boundary to diagnostics, key issuance and model discovery. */
export function evaluateForClient(candidate: SellerCandidate, profile: Selection, client?: ClientName | null) {
  const row = evaluate(candidate, profile);
  const primary = client && conversationSeller(profile, client);
  if (primary && candidate.seller_id !== primary) row.excluded.push("seller_pin");
  return row;
}

export function decisionTrace(rows: Decision[]) {
  const excluded: Record<string, number> = {};
  for (const row of rows) {
    for (const reason of row.excluded) excluded[reason] = (excluded[reason] ?? 0) + 1;
  }
  return {
    inspected: rows.length, eligible: rows.filter((r) => !r.excluded.length).length,
    exclusions: excluded,
  };
}
