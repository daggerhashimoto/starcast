import { type PricingNusd, type TokenRates, turnNanodollars } from "../lib/metering.js";

/** Recorded single-stream samples in the market study. They say nothing about demand. */
export const SAMPLES = [
  { title: "Qwen3 · 30 tok/s", model: "Qwen/Qwen3-8B", tps: "30", out: "0.24", captured: "28 Dec 2026, 23:00 UTC" },
  { title: "Qwen4 · 173.9 tok/s", model: "qwen/qwen4-35b-a3b", tps: "173.9", out: "0.45", captured: "28 Dec 2026, 23:00 UTC" },
  { title: "Qwen4 · 78.7 tok/s", model: "qwen/qwen4-35b-a3b", tps: "78.7", out: "0.45", captured: "29 Dec 2026, 00:00 UTC" },
] as const;

export const DEFAULT_SCENARIO = {
  priceIn: "0.08", priceOut: "0.24", priceRead: "0.016", priceWrite: "0.08",
  threshold: "", longIn: "0.16", longOut: "0.48", longRead: "0.032", longWrite: "0.16",
  input: "0", read: "0", write: "0", output: "128",
  hours: "24", utilization: "50", tps: "30", volume: "",
  watts: "0", idle: "0", electricity: "0", rent: "0", network: "0", provider: "0", probes: "0",
};

export type Scenario = typeof DEFAULT_SCENARIO;

export const scaled = (value: string, digits: number, max: number, min = 0): bigint => {
  const raw = value.trim();
  if (!/^\d{1,16}(?:\.\d*)?$/.test(raw)) throw new Error();
  const [whole, fraction = ""] = raw.split(".");
  if (fraction.length > digits) throw new Error();
  const quantity = BigInt(whole!) * (10n ** BigInt(digits)) + BigInt(fraction.padEnd(digits, "0"));
  if (quantity < BigInt(min) || quantity > BigInt(max)) throw new Error();
  return quantity;
};

export function validField(value: string, digits: number, max: number, min = 0) {
  try { scaled(value, digits, max, min); return true; } catch { return false; }
}

/** Display a rational amount once, rounding half up only for the requested display precision. */
export function fixed(numerator: bigint, denominator = 1_000_000_000n, digits = 6): string {
  const factor = 10n ** BigInt(digits);
  const rounded = (numerator * factor + denominator / 2n) / denominator;
  return String(rounded / factor) + (digits ? "." + String(rounded % factor).padStart(digits, "0") : "");
}

export function economics(s: Scenario) {
  const price = (rate: string) => Number(scaled(rate, 3, 1_000_000_000));
  const tokenCount = (value: string, min = 0) => Number(scaled(value, 0, 100_000_000, min));
  const expense = (value: string) => scaled(value, 6, 1_000_000_000_000) * 1_000n;
  const rates = (a: string, b: string, c: string, d: string): TokenRates =>
    ({ input: price(a), output: price(b), cache_read: price(c), cache_write: price(d) });
  const pricing: PricingNusd = {
    ...rates(s.priceIn, s.priceOut, s.priceRead, s.priceWrite),
    long_context_threshold: s.threshold ? tokenCount(s.threshold, 1) : 0,
    ...(s.threshold ? { long_context: rates(s.longIn, s.longOut, s.longRead, s.longWrite) } : {}),
  };
  const input = tokenCount(s.input), read = tokenCount(s.read), write = tokenCount(s.write);
  const out = tokenCount(s.output, 1);
  const usage = { input_tokens: input, cache_read_tokens: read, cache_write_tokens: write, output_tokens: out, reasoning_tokens: 0 };
  const turn = turnNanodollars(usage, pricing);
  const speed = scaled(s.tps, 3, 1_000_000_000, 1);
  const hours = scaled(s.hours, 2, 2_400);
  const utilization = scaled(s.utilization, 0, 100);
  const cap = s.volume === "" ? null : scaled(s.volume, 6, 100_000_000_000);
  const capacity = (pct: bigint) => speed * 3600n * hours * pct / 10_000_000n;
  const gross = (tokens: bigint) => turn * tokens / BigInt(out);
  const net = (tokens: bigint) => fixed(gross(tokens) * 975n, 1_000_000_000_000n);
  const projected = (pct: bigint) => {
    const available = capacity(pct);
    const generated = cap !== null && cap < available ? cap : available;
    return { pct: Number(pct), available, generated, gross: gross(generated), net: net(generated) };
  };
  const partial = projected(utilization);
  const full = capacity(100n);
  const busy = full ? partial.generated * 10_000n / full : 0n;
  const watts = scaled(s.watts, 0, 1_000_000) * busy + scaled(s.idle, 0, 1_000_000) * (10_000n - busy);
  const power = watts * expense(s.electricity) * hours / 1_000_000_000n;
  const rental = expense(s.rent) * hours / 100n;
  const service = expense(s.network) + expense(s.provider);
  const allowance = expense(s.probes);
  const daily = power + rental + service;
  return {
    ...partial, full, pricing, input: input + read + write, out, turn,
    long: !!s.threshold && input + read + write > pricing.long_context_threshold,
    cap, power, rental, service, allowance, daily,
    hourly: fixed(turn * speed * 3_600n * 975n, BigInt(out) * 1_000_000_000_000_000n),
    sensitivity: [10n, 50n, 90n].map(projected),
  };
}

export function rateFlags(p: PricingNusd) {
  const base = `--price-in ${p.input} --price-out ${p.output} --cache-read ${p.cache_read} --cache-write ${p.cache_write}`;
  const long = p.long_context;
  return long ? base + ` --long-threshold ${p.long_context_threshold} --long-in ${long.input} --long-out ${long.output}` +
    ` --long-read ${long.cache_read} --long-write ${long.cache_write}` : base;
}
