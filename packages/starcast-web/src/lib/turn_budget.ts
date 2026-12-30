/** The budget the buyer sees is computed over exactly the request the channel will serialize. */
import { utf8Length } from "./bytes.js";
import type { TurnRequest } from "./channel.js";
import type { DirectoryOffering } from "./directory.js";
import { offerTerms } from "./market.js";
import type { Filter } from "./navigation.js";
import {
  type PricingNusd, ZERO_USAGE, estimateInputTokens, maxTurnNanodollars,
  nanodollarsToStroopsCeil, turnNanodollars,
} from "./metering.js";

export const DEFAULT_RESERVE_STROOPS = 500_000n;
export const MIN_RESERVE_STROOPS = 100_000n;
export const MAX_RESERVE_STROOPS = 50_000_000n;

export interface TurnApproval {
  /** Constraints selected in Market travel with the quote. They never form part of a voucher. */
  filters?: Filter[];
  /** Canonical seller, route, processor, limits and price. */
  terms: string;
  maxTurnStroops: bigint;
  /** A sent reserve without a seller response does not count as a confirmed balance. */
  reviewedLockStroops: bigint;
  /** Signed authorizations may raise a single reserve by at most this much. */
  maxAdditionalLockStroops: bigint;
  /** Null only when approving the first lock for a seller. */
  channelId: string | null;
}

export interface CurrentLock {
  channelId: string;
  reservedStroops: bigint;
  usedNusd: bigint;
  unconfirmed?: boolean;
}

export function requestBudget(request: TurnRequest, pricing: PricingNusd) {
  // The ID is always 12 random bytes encoded as 24 lowercase hexadecimal characters.
  const bytes = utf8Length(JSON.stringify({ request_id: "0".repeat(24), ...request }));
  const estimatedInput = estimateInputTokens(bytes);
  const estimatedNusd = turnNanodollars({ ...ZERO_USAGE, input_tokens: estimatedInput,
    output_tokens: request.max_output_tokens }, pricing);
  const maxNusd = maxTurnNanodollars(bytes, request.max_output_tokens, pricing);
  return { bytes, estimatedInput, estimatedNusd, maxNusd, maxTurnStroops: nanodollarsToStroopsCeil(maxNusd) };
}

export function planTurn(item: DirectoryOffering, request: TurnRequest, lock: CurrentLock | null) {
  const budget = requestBudget(request, item.offering.pricing_nusd);
  const previous = lock?.unconfirmed ? 0n : lock?.reservedStroops ?? 0n;
  const needed = nanodollarsToStroopsCeil((lock?.usedNusd ?? 0n) + budget.maxNusd);
  const floor = lock?.reservedStroops ?? DEFAULT_RESERVE_STROOPS;
  const additional = (needed > floor ? needed : floor) - previous;
  const approval: TurnApproval = {
    terms: offerTerms(item), maxTurnStroops: budget.maxTurnStroops,
    reviewedLockStroops: previous, maxAdditionalLockStroops: additional, channelId: lock?.channelId ?? null,
  };
  return {
    ...budget, approval, lockedStroops: previous, unconfirmed: !!lock?.unconfirmed, reservedAfterStroops: previous + additional,
    minAdditionalStroops: lock ? additional : (needed > MIN_RESERVE_STROOPS ? needed : MIN_RESERVE_STROOPS),
    exceedsLimit: needed > MAX_RESERVE_STROOPS,
  };
}
