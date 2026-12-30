import { useCallback, useMemo, useRef, useState } from "react";
import { type FreeAllowance, type FreeProof, type FreeQuota, type RelayInfo, type RelayModel, signFreeProof, utcDay } from "../lib/free_relay.js";
import { services } from "./services.js";
import { usePolling } from "./usePolling.js";
import type { WalletHook } from "./useWallet.js";

/**
 * `useFreeRelay(wallet)`: models that answer without a wallet, through a relay that can read the chat.
 *
 * - `models` is empty while the relay is down or gives nothing away. All else works without it.
 * - `search` says who runs the relay's web search, or null if it has none.
 * - `allowance(model)` is what one gets a day, and `quota(model)` what is left once the relay said so.
 * - Replies count by network address, unless the user has the wallet sign for the day: `setCountsByWallet(true)`.
 *   The relay then learns the public key of the wallet, so this never happens by itself.
 */
export interface FreeRelayHook extends RelayInfo {
  loading: boolean;
  allowance: (model: RelayModel) => FreeAllowance | null;
  quota: (model: RelayModel) => FreeQuota | null;
  loadQuota: (model: RelayModel) => Promise<void>;
  noteQuota: (model: RelayModel, quota: FreeQuota) => void;
  /** Somebody is connected who could sign. */
  canCountByWallet: boolean;
  countsByWallet: boolean;
  setCountsByWallet: (on: boolean) => void;
  /** Null to be counted by network address. */
  prove: () => Promise<FreeProof | null>;
  refresh: () => Promise<void>;
}

const REFRESH_MS = 300_000;
const NOTHING: RelayInfo = { models: [], search: null, globalCapReached: false };

export function useFreeRelay(wallet: Pick<WalletHook, "active">): FreeRelayHook {
  const [info, setInfo] = useState(NOTHING);
  const [loading, setLoading] = useState(true);
  const [quotas, setQuotas] = useState<Record<string, FreeQuota>>({});
  /** The key that the user lets the relay know. Another wallet is asked for again. */
  const [signedKey, setSignedKey] = useState<string | null>(null);
  const reads = useRef(0);
  const signer = wallet.active?.session ?? null;
  const countsByWallet = signer !== null && signer.publicKeyHex === signedKey;

  const refresh = useCallback(async () => {
    const read = ++reads.current;
    setLoading(true);
    // A relay that is down is no error: the models for sale do not need it.
    const next = await services().relay.getInfo().catch(() => NOTHING);
    if (read !== reads.current) return;
    setInfo(next);
    setLoading(false);
  }, []);
  usePolling(refresh, REFRESH_MS);

  const prove = useCallback(async () => (countsByWallet && signer ? signFreeProof(signer) : null), [countsByWallet, signer]);
  const mode = countsByWallet ? "wallet" : "guest";
  const noteQuota = useCallback((model: RelayModel, quota: FreeQuota) => {
    setQuotas((old) => ({ ...old, [`${model.id} ${quota.mode} ${utcDay()}`]: quota }));
  }, []);
  const loadQuota = useCallback(async (model: RelayModel) => {
    const quota = await services().relay.getQuota(model, await prove()).catch(() => null);
    if (quota) noteQuota(model, quota);
  }, [prove, noteQuota]);

  return useMemo(() => ({
    ...info,
    // A quota response may announce the shared limit before the next catalog refresh.
    globalCapReached: info.globalCapReached || Object.entries(quotas).some(([key, value]) => value.isClosed && key.endsWith(utcDay())),
    loading,
    allowance: (model: RelayModel) => model[mode],
    quota: (model: RelayModel) => quotas[`${model.id} ${mode} ${utcDay()}`] ?? null,
    loadQuota,
    noteQuota,
    canCountByWallet: signer !== null,
    countsByWallet,
    setCountsByWallet: (on: boolean) => setSignedKey(on && signer ? signer.publicKeyHex : null),
    prove,
    refresh,
  }), [info, loading, mode, quotas, loadQuota, noteQuota, countsByWallet, signer, prove, refresh]);
}
