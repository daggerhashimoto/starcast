/**
 * Exact integer metering. Rates are whole nanodollars per token (1 nUSD per token is $0.001 per
 * million tokens), and 100 nUSD make one stroop of USDC. A channel adds up nanodollars and rounds
 * only the running total, so rounding never costs a buyer more than one stroop per channel.
 */

import { readInteger, readRecord } from "./validate.js";

export const NUSD_PER_STROOP = 100n;

export interface TokenRates {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

export interface PricingNusd extends TokenRates {
  /** Total input tokens above which `long_context` applies to the whole turn. 0 turns it off. */
  long_context_threshold: number;
  long_context?: TokenRates;
}

/**
 * Tokens of one turn, each counted once: `input_tokens` leaves out cached tokens, and
 * `output_tokens` leaves out reasoning.
 */
export interface Usage {
  input_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
}

export const ZERO_USAGE: Readonly<Usage> = Object.freeze({
  input_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
  output_tokens: 0,
  reasoning_tokens: 0,
});

/** $1 per token. Far above any real price, and it keeps every rate a small exact number. */
const MAX_RATE_NUSD = 1_000_000_000;
const MAX_TOKENS_PER_TURN = 1_000_000_000;

function readRates(raw: Record<string, unknown>, label: string): TokenRates {
  const rate = (name: keyof TokenRates) => readInteger(raw[name], `${label}.${name}`, 0, MAX_RATE_NUSD);
  return {
    input: rate("input"),
    cache_read: rate("cache_read"),
    cache_write: rate("cache_write"),
    output: rate("output"),
  };
}

export function readPricing(value: unknown, label = "pricing_nusd"): PricingNusd {
  const raw = readRecord(value, label);
  const threshold = readInteger(raw.long_context_threshold, `${label}.long_context_threshold`);
  const pricing: PricingNusd = { ...readRates(raw, label), long_context_threshold: threshold };
  if (threshold > 0) {
    const long = `${label}.long_context`;
    pricing.long_context = readRates(readRecord(raw.long_context, long), long);
  }
  return pricing;
}

export function readUsage(value: unknown, label = "usage"): Usage {
  const raw = readRecord(value, label);
  const count = (name: keyof Usage) => readInteger(raw[name], `${label}.${name}`, 0, MAX_TOKENS_PER_TURN);
  return {
    input_tokens: count("input_tokens"),
    cache_read_tokens: count("cache_read_tokens"),
    cache_write_tokens: count("cache_write_tokens"),
    output_tokens: count("output_tokens"),
    reasoning_tokens: count("reasoning_tokens"),
  };
}

export function totalInputTokens(usage: Usage): number {
  return usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens;
}

export function totalOutputTokens(usage: Usage): number {
  return usage.output_tokens + usage.reasoning_tokens;
}

export function turnNanodollars(usage: Usage, pricing: PricingNusd): bigint {
  const isLong = pricing.long_context_threshold > 0 && totalInputTokens(usage) > pricing.long_context_threshold;
  const rates = isLong && pricing.long_context ? pricing.long_context : pricing;
  return (
    BigInt(usage.input_tokens) * BigInt(rates.input) +
    BigInt(usage.cache_read_tokens) * BigInt(rates.cache_read) +
    BigInt(usage.cache_write_tokens) * BigInt(rates.cache_write) +
    BigInt(totalOutputTokens(usage)) * BigInt(rates.output)
  );
}

/** Fewer bytes per token than text or code in practice, so the estimate errs on the high side. */
const MIN_BYTES_PER_TOKEN = 3;

export function estimateInputTokens(bodyBytes: number): number {
  return Math.ceil(bodyBytes / MIN_BYTES_PER_TOKEN);
}

/**
 * The most one turn is expected to cost, from the size of its request before encryption. A seller
 * holds this much of the reserve free before it starts the turn.
 */
export function turnCeilingNanodollars(bodyBytes: number, maxOutputTokens: number, pricing: PricingNusd): bigint {
  const tokens = estimateInputTokens(bodyBytes);
  const output = { ...ZERO_USAGE, output_tokens: maxOutputTokens };
  const fresh = turnNanodollars({ ...output, input_tokens: tokens }, pricing);
  const cached = turnNanodollars({ ...output, cache_write_tokens: tokens }, pricing);
  return fresh > cached ? fresh : cached;
}

/** Input tokens that a chat template and tool preamble may add on top of the request's own bytes. */
const TEMPLATE_TOKEN_ALLOWANCE = 4_096;

/** The most input a buyer pays for: no tokenizer makes more than one token out of a byte. */
export function maxBillableInputTokens(bodyBytes: number): number {
  return bodyBytes + TEMPLATE_TOKEN_ALLOWANCE;
}

/** The signer's upper bound, distinct from the seller's reserve heuristic. Any input might be a cache write. */
export function maxTurnNanodollars(bodyBytes: number, maxOutputTokens: number, pricing: PricingNusd): bigint {
  const input = maxBillableInputTokens(bodyBytes);
  const bound = (price: TokenRates, tokens: number) =>
    BigInt(tokens) * BigInt(Math.max(price.input, price.cache_read, price.cache_write)) +
    BigInt(maxOutputTokens) * BigInt(price.output);
  const threshold = pricing.long_context_threshold;
  if (!pricing.long_context || !threshold || input <= threshold) return bound(pricing, input);
  const short = bound(pricing, threshold);
  const long = bound(pricing.long_context, input);
  return short > long ? short : long;
}

export function nanodollarsToStroopsCeil(nusd: bigint): bigint {
  if (nusd < 0n) throw new RangeError(`Nanodollars cannot be negative: ${nusd}`);
  return (nusd + NUSD_PER_STROOP - 1n) / NUSD_PER_STROOP;
}
