/** Why the points service left something out, in words. The codes are its `ExclusionReason` and `ForfeitReason`. */

import { plural } from "./format.js";

interface Reason {
  label: string;
  detail: string;
}

const linked: Reason = {
  label: "Linked wallets",
  detail: "USDC moved directly between this buyer and seller outside Starcast, so their channels don’t count.",
};
const wash: Reason = {
  label: "Circular payment guard",
  detail: "The seller’s USDC found its way back to the buyer. Money that goes in a circle doesn’t earn points.",
};

const REASONS: Readonly<Record<string, Reason>> = {
  micro_channel_spam: {
    label: "Micro-channel filter",
    detail: "Tiny channels don’t earn points. A channel has to settle at least 0.005 USDC.",
  },
  circular_wash_loop: wash,
  direct_transfer_link: linked,
  common_funder_link: {
    label: "Shared funding source",
    detail: "One wallet funded both the buyer and the seller, so they don’t count as independent.",
  },
  transfer_history_too_busy: {
    label: "Independence not confirmed",
    detail: "An account has too many transfers this week to check whether buyer and seller are independent.",
  },
  unreadable_transfer_history: {
    label: "Independence not confirmed",
    detail: "An account’s transfer history couldn’t be read, so buyer and seller can’t be shown to be independent.",
  },
  fingerprint_failed: {
    label: "Model fingerprint mismatch",
    detail: "A probe got replies that don’t match the listed model. The seller earns nothing this epoch.",
  },
  quality_below_minimum: {
    label: "Too many failed probes",
    detail: "Sellers have to pass at least 80% of Secret Shopper probes to earn points in an epoch.",
  },
  // Shorter names for the same rules.
  wash_trade: wash,
  self_dealing: linked,
  counterparty_concentration: {
    label: "Single-buyer cap",
    detail: "One buyer can add only a limited share of a seller’s points. More independent buyers lift the cap.",
  },
  unverified: {
    label: "Not measured yet",
    detail: "Secret Shopper hasn’t measured this seller often enough to give full credit.",
  },
  forfeited: {
    label: "Epoch forfeited",
    detail: "The seller failed a check of the protocol and earns nothing for this epoch.",
  },
};

export function explainReason(code: string, effect = "excluded"): Reason {
  if (Object.hasOwn(REASONS, code)) return REASONS[code]!;
  const words = code.replaceAll("_", " ").trim();
  return {
    label: words ? words[0]!.toUpperCase() + words.slice(1) : "Other rule",
    detail: effect === "forfeited"
      ? REASONS.forfeited!.detail
      : "The protocol’s audit left these channels out of this epoch.",
  };
}

export interface EligibilityFlag {
  role: string;
  reason: string;
  effect: string;
  /** Null where the rule takes the whole epoch. */
  channels: number | null;
}

/** What a flag cost: so many channels, or everything. */
export function describeEffect({ effect, channels }: Pick<EligibilityFlag, "effect" | "channels">): string {
  if (effect === "forfeited") return "Epoch forfeited";
  return channels === null ? "Whole epoch not counted" : `${plural(channels, "channel")} not counted`;
}

/** The service lists each counterparty apart. People want to know how many channels each rule hit. */
export function groupFlags<T extends EligibilityFlag>(flags: readonly T[]): T[] {
  const groups = new Map<string, T>();
  for (const flag of flags) {
    const key = [flag.role, flag.reason, flag.effect].join("\n");
    const group = groups.get(key);
    const isCounted = group && group.channels !== null && flag.channels !== null;
    groups.set(key, isCounted ? { ...group, channels: group.channels! + flag.channels! } : (group ?? flag));
  }
  return [...groups.values()];
}
