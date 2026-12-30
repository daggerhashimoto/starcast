import type { FreeRelayHook } from "../hooks/useFreeRelay.js";

/**
 * The app has sellers only. The free relay reads every message, and Rust neither reaches its host nor
 * signs its proofs, see `network.rs` and `keys/rules.rs` of `starcast-desktop`.
 */
export const NO_RELAY: FreeRelayHook = {
  models: [],
  globalCapReached: false,
  search: null,
  loading: false,
  allowance: () => null,
  quota: () => null,
  loadQuota: async () => {},
  noteQuota: () => {},
  canCountByWallet: false,
  countsByWallet: false,
  setCountsByWallet: () => {},
  prove: async () => null,
  refresh: async () => {},
};
