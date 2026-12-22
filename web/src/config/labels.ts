import type { ChannelTier } from "../types/soroban";
import { formatUsdcUnits, type TokenMoney } from "./contracts";

export type Proof = ChannelTier | "Mixed";

/**
 * The one set of words for what a reply's receipt lets you do. Contract and wire names such as
 * `OpmlVerified` and `UNVERIFIED_RELAY` stay in the code and never reach the screen.
 */
export const PROOF: Record<Proof, { label: string; detail: string }> = {
  OpmlVerified: {
    label: "Can be disputed",
    detail:
      "Each receipt commits to the model’s calculation, layer by layer. You can challenge a mismatch on Stellar.",
  },
  UnverifiedRelay: {
    label: "Can’t be disputed",
    detail:
      "This relay’s receipts record hashes of your prompt and the reply. They leave out the model’s calculation, so there is nothing to challenge.",
  },
  Mixed: {
    label: "Partly disputable",
    detail: "Some replies in this chat came from a relay and can’t be disputed.",
  },
};

/** A channel opened before tiers existed records only that its host was a relay. */
export function channelProof(channel: {
  channelTier?: ChannelTier;
  unverifiedRelay?: boolean;
}): ChannelTier {
  return channel.unverifiedRelay ? "UnverifiedRelay" : (channel.channelTier ?? "OpmlVerified");
}

const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 5,
});

/** USDC units per token as dollars per 1M tokens: `1n` -> `$0.10`. */
export function perMillion(units: bigint): string {
  return usd.format(Number(formatUsdcUnits(units * 1_000_000n)));
}

/** A rate that a relay publishes, already per 1M tokens in units of 0.0000001 USDC: `50000000` -> `$5.00`. */
export function publishedRate(rate: number): string {
  return usd.format(rate / 1e7);
}

/** The price of a model. A chat opened in another token has no dollar price, so it stays per token. */
export function priceLabel(units: bigint, money?: TokenMoney): string {
  return !money || money.isPayment
    ? `${perMillion(units)} / 1M tokens`
    : `${money.meter(units)} ${money.unit} / token`;
}
