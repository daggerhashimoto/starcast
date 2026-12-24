/** What connects a model server to the node. The built-in plugins and any custom one implement it. */

import type { CanonicalInferRequest, OfferingSpec, PluginEvent } from "@starcast/protocol";

export interface PluginHealth {
  ok: boolean;
  /** Requests waiting for a free slot. */
  queue_depth: number;
  vram_free_mb?: number;
}

export interface SellerPlugin {
  readonly name: string;
  health(): Promise<PluginHealth>;
  /** What it can serve now. Asked again before every manifest. */
  offerings(): Promise<OfferingSpec[]>;
  /**
   * Yields deltas and usage counts, then one `done`. The last usage before `done` is what the buyer
   * pays for, with each token counted once (see `Usage`). Throws `PluginError` when it cannot
   * finish, and then the buyer pays nothing. Must stop when `signal` aborts.
   */
  infer(request: CanonicalInferRequest, signal: AbortSignal): AsyncIterable<PluginEvent>;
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
