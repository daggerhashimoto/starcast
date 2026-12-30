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
 * - The route chooses the week and role. The newest week and buyers are the defaults.
 * - `lookupAccount(G...)`: the points of one account and why some channels do not count. It resolves to
 *   null if that failed. An account error must not dismiss a stale ranking warning.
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
  leaderboardError: boolean;
  refresh: () => Promise<void>;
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
  leaderboardError: false,
};

export function usePoints(selected?: string, role: PointsRole = "buyer"): PointsHook {
  const [state, setState] = useState(EMPTY);
  const reads = useRef(0);

  // A new one for each choice, so that `usePolling` runs it at once.
  const refresh = useCallback(async () => {
    const { points } = services();
    const read = ++reads.current;
    setState(old => ({ ...old, loading: true }));
    // The weekly audit and totals are useful even if health or the board is unavailable.
    const [status, weeks] = await Promise.allSettled([points.getHealth(), points.getEpochs()]);
    if (read !== reads.current) return;
    const health = status.status === "fulfilled" ? status.value : null;
    if (weeks.status === "rejected") {
      setState(old => ({ ...old, health, loading: false, error: errorText(weeks.reason) }));
      return;
    }
    const epochs = weeks.value;
    const epochId = selected ?? epochs[0]?.epochId ?? null;
    const hasWeek = !!epochId && epochs.some(epoch => epoch.epochId === epochId);
    setState(old => ({
      health, epochs, epochId, loading: hasWeek, error: null, leaderboardError: false,
      leaderboard: hasWeek && old.leaderboard?.epochId === epochId && old.leaderboard.role === role ? old.leaderboard : null,
    }));
    if (!hasWeek || !epochId) return;
    try {
      const leaderboard = await points.getLeaderboard(epochId, role);
      if (read === reads.current) setState(old => ({ ...old, leaderboard, loading: false }));
    } catch {
      if (read === reads.current) setState(old => ({ ...old, loading: false, leaderboardError: true }));
    }
  }, [selected, role]);
  usePolling(refresh, REFRESH_MS);

  const lookupAccount = useCallback(async (address: string): Promise<AccountPoints | null> => {
    try {
      return await services().points.getAccount(address.trim());
    } catch {
      return null;
    }
  }, []);

  return useMemo(
    () => ({ ...state, role, refresh, lookupAccount }),
    [state, role, refresh, lookupAccount],
  );
}
