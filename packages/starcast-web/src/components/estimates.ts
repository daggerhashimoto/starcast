/** The arithmetic behind the two calculators. Costs use the same exact metering as a real bill. */

import type { DirectoryOffering } from "../lib/directory.js";
import { type PricingNusd, type Usage, ZERO_USAGE, turnNanodollars } from "../lib/metering.js";

// ---------------------------------------------------------------------------
// What a request costs
// ---------------------------------------------------------------------------

export interface Workload {
  inputTokens: number;
  outputTokens: number;
  /** Share of the input that the seller already has in its cache, 0 to 100. */
  cachePercent: number;
}

export const WORKLOADS = [
  { name: "Quick Chat", inputTokens: 1_000, outputTokens: 500, cachePercent: 0 },
  { name: "Code Audit", inputTokens: 16_000, outputTokens: 4_000, cachePercent: 0 },
  { name: "Agent Loop", inputTokens: 100_000, outputTokens: 15_000, cachePercent: 70 },
] as const satisfies readonly (Workload & { name: string })[];

const flat = (input: number, cacheRead: number, output: number): PricingNusd =>
  ({ input, cache_read: cacheRead, cache_write: input, output, long_context_threshold: 0 });

/** Round numbers in the range of centralized APIs. They are no quote of any vendor. */
export const REFERENCES = [
  { name: "Frontier API", pricing: flat(3_000, 300, 15_000) },
  { name: "Mid-tier API", pricing: flat(500, 50, 1_500) },
] as const;

export function workloadUsage({ inputTokens, outputTokens, cachePercent }: Workload): Usage {
  const cached = Math.round((inputTokens * cachePercent) / 100);
  return { ...ZERO_USAGE, input_tokens: inputTokens - cached, cache_read_tokens: cached, output_tokens: outputTokens };
}

export const workloadUsd = (workload: Workload, pricing: PricingNusd) =>
  Number(turnNanodollars(workloadUsage(workload), pricing)) / 1e9;

export interface CostRow {
  item: DirectoryOffering;
  usd: number;
  /** The seller's long-context rates apply. */
  isLong: boolean;
  /** Null if the model can take this request, or else the limit that it breaks. */
  limit: "context" | "output" | null;
}

/** Cheapest first, and last those that cannot take the request. */
export function compareCosts(workload: Workload, offerings: readonly DirectoryOffering[]): CostRow[] {
  const total = workload.inputTokens + workload.outputTokens;
  return offerings
    .map((item): CostRow => {
      const { pricing_nusd: pricing, context_length, max_output_tokens } = item.offering;
      return {
        item,
        usd: workloadUsd(workload, pricing),
        isLong: pricing.long_context_threshold > 0 && workload.inputTokens > pricing.long_context_threshold,
        limit: total > context_length ? "context" : workload.outputTokens > max_output_tokens ? "output" : null,
      };
    })
    .sort((a, b) => Number(a.limit !== null) - Number(b.limit !== null) || a.usd - b.usd);
}

// ---------------------------------------------------------------------------
// What a GPU earns
// ---------------------------------------------------------------------------

/** `DEFAULT_PROTOCOL_FEE_BPS` of the channels contract. */
export const PROTOCOL_FEE = 0.025;
/** The rest is how `starcast-points` scores a seller. */
const POINTS_PER_FEE_USD = 10_000;
const PAIR_CAP = 0.15;
const TEE_BONUS = 1.25;

export interface GpuPreset {
  name: string;
  /** Tokens per second of one stream. Illustrative: it depends on the model and its quantization. */
  tokensPerSec: number;
  /** USD per million tokens. */
  priceIn: number;
  priceOut: number;
  /** Millions of tokens a day. */
  volume: number;
  isTee: boolean;
}

export const GPU_PRESETS: readonly GpuPreset[] = [
  { name: "RTX 4090 24GB", tokensPerSec: 45, priceIn: 0.06, priceOut: 0.2, volume: 4, isTee: false },
  { name: "L4 24GB", tokensPerSec: 30, priceIn: 0.08, priceOut: 0.24, volume: 2, isTee: false },
  { name: "A100 80GB", tokensPerSec: 80, priceIn: 0.1, priceOut: 0.4, volume: 12, isTee: false },
  { name: "H100 80GB TEE", tokensPerSec: 130, priceIn: 0.08, priceOut: 0.45, volume: 20, isTee: true },
];

export interface SellerPlan {
  priceIn: number;
  priceOut: number;
  volume: number;
  /** Share of the volume that is input, 0 to 100. */
  inputPercent: number;
  /** Accounts that pay, each about the same. */
  buyers: number;
  isTee: boolean;
}

/** 0.2 for one buyer, 1.0 for ten and 1.5 for fifty or more. */
export function diversityMultiplier(buyers: number): number {
  if (buyers <= 1) return 0.2;
  if (buyers >= 50) return 1.5;
  return buyers >= 10 ? 1 + (0.5 * Math.log(buyers / 10)) / Math.log(5) : 0.2 + 0.8 * Math.log10(buyers);
}

export function projectSeller({ priceIn, priceOut, volume, inputPercent, buyers, isTee }: SellerPlan) {
  const inputShare = inputPercent / 100;
  const blendedPrice = priceIn * inputShare + priceOut * (1 - inputShare);
  const gross = volume * blendedPrice;
  const daily = gross * (1 - PROTOCOL_FEE);
  // With fewer than seven buyers, each can add no more than 15% of all fees.
  const credited = Math.min(1, buyers * PAIR_CAP);
  return {
    blendedPrice,
    daily,
    monthly: daily * 30,
    annual: daily * 365,
    weeklyPoints: Math.floor(
      gross * 7 * PROTOCOL_FEE * POINTS_PER_FEE_USD * credited * diversityMultiplier(buyers) * (isTee ? TEE_BONUS : 1),
    ),
    /** Output tokens per second, around the clock. */
    sustainedOutput: (volume * 1e6 * (1 - inputShare)) / 86_400,
  };
}

/** What the CLI takes: whole nanodollars per token. */
export const toNanodollars = (usdPerMillion: number) => Math.round(usdPerMillion * 1_000);

export function averagePrice(offerings: readonly DirectoryOffering[], inputPercent: number): number | null {
  if (offerings.length === 0) return null;
  const blended = offerings.map(({ offering: { pricing_nusd: { input, output } } }) =>
    (input * inputPercent + output * (100 - inputPercent)) / 100_000);
  return blended.reduce((sum, price) => sum + price, 0) / blended.length;
}
