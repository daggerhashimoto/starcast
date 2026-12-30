/** What connects a model server to the node. The built-in plugins and any custom one implement it. */

import type { CanonicalInferRequest, OfferingSpec, PluginEvent } from "@starcast/protocol";
import type { ExpenseContext, ProviderBudget } from "./plugins/provider_budget.js";

export interface PluginHealth {
  ok: boolean;
  /** Seller-facing reason for withholding an offer. */
  reason?: string;
  /** Requests waiting for a free slot. */
  queue_depth: number;
  vram_free_mb?: number;
  /** Local inspection only. Never put account state or real expenses in buyer traffic. */
  pilot?: {
    provider: string;
    model: string;
    authorized: boolean;
    eligible_quotes: number | null;
    account: "unchecked" | "unavailable" | "insufficient" | "ready";
    catalog: boolean | null;
    minimum_hold_micro: string;
    maximum_hold_micro: string;
    available_micro: string | null;
    last_attempt: { at: string; outcome: string } | null;
    last_measured_at: string | null;
  };
}

export interface SellerPlugin {
  readonly name: string;
  readonly budget?: ProviderBudget;
  /** A private processor path must bind the authenticated buyer before the reserve is sent. */
  readonly privateRoute?: { provider: string; model: string; admits: (buyer: string) => boolean };
  health(): Promise<PluginHealth>;
  /** What it can serve now. Asked again before every manifest. */
  offerings(): Promise<OfferingSpec[]>;
  /**
   * Yields deltas and usage counts, then one `done`. The last usage before `done` is what the buyer
   * pays for, with each token counted once (see `Usage`). Throws `PluginError` when it cannot
   * finish, and then the buyer pays nothing. Must stop when `signal` aborts.
   */
  infer(request: CanonicalInferRequest, signal: AbortSignal, context?: ExpenseContext): AsyncIterable<PluginEvent>;
}

/** Its message goes to the buyer, so it must not hold anything private. */
export class PluginError extends Error {
  constructor(
    message: string,
    /** Whether the same request may work later. */
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = "PluginError";
  }
}
