/** Where prices stand on a logarithmic scale, in nanodollars per token. 1,000 of those are 1 USD per 1M tokens. */

export interface PriceScale {
  /** 0 to 1 along the scale. */
  at: (nusd: number) => number;
  ticks: { nusd: number; at: number }[];
}

/** Even the cheapest listing keeps a visible stroke. */
const START = 0.08;
/** Marks per power of ten. */
const STEPS = [1, 2, 5];

/** Covers all prices, from a round number below the lowest to one above the highest. */
export function priceScale(prices: readonly number[]): PriceScale {
  const known = prices.filter(price => price > 0);
  if (known.length === 0) return { at: () => 0, ticks: [] };
  const rounds = (price: number) => STEPS.map(step => step * 10 ** Math.floor(Math.log10(price)));
  const lowest = Math.min(...known);
  const highest = Math.max(...known);
  const floor = Math.max(...rounds(lowest).filter(round => round <= lowest));
  const above = Math.min(...rounds(highest).filter(round => round > highest), 10 ** (Math.floor(Math.log10(highest)) + 1));
  const from = Math.log10(floor);
  const length = Math.log10(above) - from;
  const at = (nusd: number) => nusd <= 0 ? 0 : Math.min(1, Math.max(START, START + ((1 - START) * (Math.log10(nusd) - from)) / length));
  const ticks: PriceScale["ticks"] = [];
  for (let power = Math.floor(from + 1e-9); power <= Math.ceil(from + length); power += 1) {
    for (const step of STEPS) {
      const nusd = Number((step * 10 ** power).toPrecision(3));
      if (nusd >= floor * 0.999 && nusd <= above * 1.001) ticks.push({ nusd, at: at(nusd) });
    }
  }
  return { at, ticks };
}

const MICRO = 1_000_000;

/** The most output that `usdc` can pay for, before any input. */
export function outputTokens(usdc: number, nusdPerToken: number): number {
  // Whole micro-USDC on both sides keep 0.2 / 0.45 from losing a token to rounding.
  return nusdPerToken > 0 ? Math.floor((Math.round(usdc * MICRO) * 1_000) / nusdPerToken) : 0;
}
