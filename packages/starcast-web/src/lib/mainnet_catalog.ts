/**
 * Paid models priced at upstream rates for Mainnet launch.
 * Displayed greyed out as "Mainnet only" on Testnet so no test funds or real provider spend
 * can be burned before Mainnet goes live.
 */

import type { PricingNusd } from "./metering.js";
import type { Filter } from "./navigation.js";

export interface MainnetOnlyModel {
  readonly service_id: string;
  readonly context_length: number;
  readonly max_output_tokens: number;
  /** Whole nanodollars per token (exact upstream rates, zero margin). */
  readonly pricing_nusd: PricingNusd;
  readonly supports_tools: boolean;
  readonly supports_reasoning: boolean;
  readonly is_uncensored?: boolean;
}

const rate = (input: number, output: number): PricingNusd => ({
  input,
  output,
  cache_read: input,
  cache_write: input,
  long_context_threshold: 0,
});

export const MAINNET_ONLY_MODELS: readonly MainnetOnlyModel[] = [
  {
    service_id: "Qwen/Qwen3.8-27B",
    context_length: 262_144,
    max_output_tokens: 16_384,
    pricing_nusd: rate(400, 3_000),
    supports_tools: true,
    supports_reasoning: true,
  },
  {
    service_id: "zai-org/GLM-5.4",
    context_length: 262_144,
    max_output_tokens: 16_384,
    pricing_nusd: rate(1_000, 4_000),
    supports_tools: true,
    supports_reasoning: true,
  },
  {
    service_id: "deepseek-ai/DeepSeek-V4-Pro",
    context_length: 262_144,
    max_output_tokens: 16_384,
    pricing_nusd: rate(1_600, 3_200),
    supports_tools: true,
    supports_reasoning: true,
  },
  {
    service_id: "moonshotai/Kimi-K3.1-Pro",
    context_length: 262_144,
    max_output_tokens: 16_384,
    pricing_nusd: rate(2_000, 10_000),
    supports_tools: false,
    supports_reasoning: true,
  },
  {
    service_id: "OBLITERATUS/Qwen3.8-27B-OBLITERATED",
    context_length: 32_768,
    max_output_tokens: 8_192,
    pricing_nusd: rate(1_600, 12_000),
    supports_tools: true,
    supports_reasoning: false,
    is_uncensored: true,
  },
];

export function mainnetMatches(model: MainnetOnlyModel, search: string): boolean {
  const q = search.trim().toLowerCase();
  if (!q) return true;
  const text = `${model.service_id} mainnet paid ${model.is_uncensored ? "uncensored abliterated" : ""}`.toLowerCase();
  return text.includes(q);
}

export function filterMainnetModels(
  models: readonly MainnetOnlyModel[],
  search: string,
  wanted: readonly Filter[],
): MainnetOnlyModel[] {
  if (wanted.some((f) => f === "Verified TEE" || f === "Local")) return [];
  return models.filter((m) =>
    mainnetMatches(m, search) &&
    (!wanted.includes("Tools") || m.supports_tools) &&
    (!wanted.includes("Reasoning") || m.supports_reasoning),
  );
}
