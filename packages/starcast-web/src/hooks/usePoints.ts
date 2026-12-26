import { useCallback, useMemo, useRef, useState } from "react";
import type { AccountPoints, Leaderboard, PointsEpoch, PointsHealth, PointsRole } from "../lib/points.js";
import { errorText } from "../lib/validate.js";
import { services } from "./services.js";
import { usePolling } from "./usePolling.js";

/**
 * `usePoints()`: the Starcast Points leaderboard. Points are a score of loyalty and reputation and have
 * no monetary value, which the UI should say.
 *
 * - `health`: whether the indexer runs, and up to when it has read the ledger.
 * - `epochs`: one per ISO week, newest first.
 * - `leaderboard`: of `epochId` and `role`. Null until it is loaded.
 * - `selectEpoch(id)` with null for the newest, and `setRole("seller" | "buyer")`, load another one.
 * - `lookupAccount(G...)`: the points of one account and why some channels do not count. It resolves to
 *   null if that failed, and `error` says why.
 *
 * It refreshes itself every two minutes.
 */
export interface PointsHook {
  health: PointsHealth | null;
  epochs: PointsEpoch[];
  epochId: string | null;
  role: PointsRole;
  leaderboard: Leaderboard | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  selectEpoch: (epochId: string | null) => void;
  setRole: (role: PointsRole) => void;
  lookupAccount: (address: string) => Promise<AccountPoints | null>;
}

const REFRESH_MS = 120_000;

const EMPTY = {
  health: null as PointsHealth | null,
  epochs: [] as PointsEpoch[],
  epochId: null as string | null,
  leaderboard: null as Leaderboard | null,
  loading: true,
  error: null as string | null,
};

export function usePoints(): PointsHook {
  const [state, setState] = useState(EMPTY);
  const [selected, selectEpoch] = useState<string | null>(null);
  const [role, setRole] = useState<PointsRole>("seller");
  const reads = useRef(0);

  // A new one for each choice, so that `usePolling` runs it at once.
  const refresh = useCallback(async () => {
    const { points } = services();
    const read = ++reads.current;
    setState((old) => ({ ...old, loading: true }));
    try {
      const [health, epochs] = await Promise.all([points.getHealth(), points.getEpochs()]);
      const epochId = selected ?? epochs[0]?.epochId ?? null;
      const leaderboard = epochId === null ? null : await points.getLeaderboard(epochId, role);
      if (read === reads.current) setState({ health, epochs, epochId, leaderboard, loading: false, error: null });
    } catch (err) {
      if (read === reads.current) setState((old) => ({ ...old, loading: false, error: errorText(err) }));
    }
  }, [selected, role]);
  usePolling(refresh, REFRESH_MS);

  const lookupAccount = useCallback(async (address: string): Promise<AccountPoints | null> => {
    try {
      const account = await services().points.getAccount(address.trim());
      setState((old) => ({ ...old, error: null }));
      return account;
    } catch (err) {
      setState((old) => ({ ...old, error: errorText(err) }));
      return null;
    }
  }, []);

  return useMemo(
    () => ({ ...state, role, refresh, selectEpoch, setRole, lookupAccount }),
    [state, role, refresh, lookupAccount],
  );
}
