import type { Cost, Model, Units, Usage } from "./types";

export const USD = 10_000_000;

const grouped = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * balance: "$4.99", rounded down. cost: "$0.0082", enough digits to be useful.
 * live: fixed width, for meters that change many times a second.
 */
export function usd(units: Units, style: "balance" | "cost" | "live" = "cost"): string {
  const sign = units < 0 ? "−" : "";
  const n = Math.abs(units);
  const dollars = n / USD;
  if (style === "live") return `${sign}$${dollars.toFixed(6)}`;
  if (style === "balance") return `${sign}$${grouped(Math.floor(n / 100_000) / 100)}`;
  if (n === 0) return "$0";
  if (dollars >= 1) return `${sign}$${grouped(dollars)}`;
  // Below a cent, keep three significant digits: $0.00015 must not read as $0.0002.
  const digits = Math.min(7, Math.max(4, 2 - Math.floor(Math.log10(dollars))));
  return `${sign}$${dollars.toFixed(digits).replace(/(\.\d{4}\d*?)0+$/, "$1")}`;
}

/** A rate in dollars per 1M tokens: "$11", "$0.957", "$0.00308". */
export function rate(perMillion: number): string {
  if (perMillion === 0) return "$0";
  if (perMillion >= 1) return `$${perMillion.toFixed(2).replace(/\.00$/, "")}`;
  return `$${perMillion.toFixed(5).replace(/0+$/, "").replace(/\.(\d)$/, ".$10")}`;
}

export function costOf(model: Model, usage: Usage): Cost {
  // Dollars per 1M tokens times 10 is units per token.
  const input = usage.input * model.input * 10;
  const cached = usage.cached * (model.cached ?? model.input) * 10;
  const thinking = usage.thinking * model.output * 10;
  const output = usage.output * model.output * 10;
  // Trim float noise before rounding up, or a cost of exactly 12 units becomes 13.
  const total = Math.ceil(Number((input + cached + thinking + output).toFixed(4)));
  return { input, cached, thinking, output, total };
}

/** About four characters a token, which is close enough for an estimate. */
export const countTokens = (text: string) => Math.ceil(text.trim().length / 4);

/** Text sent before is cheaper to read again, but only on some models and only once there is enough. */
export function readAgain(model: Model, tokens: number): Pick<Usage, "input" | "cached"> {
  const isCached = model.cached !== null && tokens >= (model.cacheMin ?? 0);
  return isCached ? { input: 0, cached: tokens } : { input: tokens, cached: 0 };
}

/** What a message can cost before it is sent. `most` is the ceiling if the reply uses its limit. */
export function estimate(
  model: Model,
  { prompt, context = 0, maxOutput }: { prompt: string; context?: number; maxOutput: number },
) {
  const again = readAgain(model, context);
  const inputTokens = countTokens(prompt) + again.input;
  const cachedTokens = again.cached;
  const usage = { input: inputTokens, cached: cachedTokens, thinking: 0 };
  const reading = costOf(model, { ...usage, output: 0 }).total;
  const most = costOf(model, { ...usage, output: maxOutput }).total;
  return { inputTokens, cachedTokens, reading, writing: most - reading, most };
}
