import { useCallback, useMemo, useRef, useState } from "react";
import type {
  DirectoryHealth,
  DirectoryOffering,
  OfferingTelemetry,
  RejectedManifest,
} from "../lib/directory.js";
import { errorText } from "../lib/validate.js";
import { services } from "./services.js";
import { usePolling } from "./usePolling.js";

/** Everything the directory knows about one seller. */
export interface SellerView {
  sellerPk: string;
  sellerAddress: string;
  offerings: DirectoryOffering[];
  telemetry: OfferingTelemetry[];
}

/**
 * `useDirectory()`: which models are for sale right now, by whom, for how much and how well they run.
 *
 * - `offerings`: only sellers whose signed manifest was verified in this browser. Prices are
 *   `offering.pricing_nusd`, in nanodollars per token (80 = $0.08 per million tokens).
 * - `rejected`: sellers that were left out because their manifest did not hold.
 * - `telemetry`: what the directory's probes found, also about sellers that are not listed. Unsigned.
 * - `health`: the directory itself, or null if it does not say.
 * - `loading`: true until the first answer, and during `refresh()`.
 * - `error`: why the last refresh failed. The offerings of the one before stay on show.
 *
 * It refreshes itself every minute.
 */
export interface DirectoryHook {
  complete: boolean;
  received: number;
  total: number | null;
  generatedAtUnix: number | null;
  fetchedAt: number | null;
  offerings: DirectoryOffering[];
  rejected: RejectedManifest[];
  telemetry: OfferingTelemetry[];
  health: DirectoryHealth | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
  /** By Stellar address (`G...`) or Ed25519 key (hex). Null if the directory knows no such seller. */
  lookupSeller: (addressOrPk: string) => SellerView | null;
}

const REFRESH_MS = 60_000;

const EMPTY = {
  complete: false,
  received: 0,
  total: null as number | null,
  generatedAtUnix: null as number | null,
  fetchedAt: null as number | null,
  offerings: [] as DirectoryOffering[],
  rejected: [] as RejectedManifest[],
  telemetry: [] as OfferingTelemetry[],
  health: null as DirectoryHealth | null,
  loading: true,
  error: null as string | null,
};

export function useDirectory(): DirectoryHook {
  const [state, setState] = useState(EMPTY);
  const reads = useRef(0);

  const refresh = useCallback(async () => {
    const { directory } = services();
    const read = ++reads.current;
    setState((old) => ({ ...old, loading: true }));
    const [listed, telemetry, health] = await Promise.allSettled([
      directory.getOfferings(),
      directory.getTelemetry(),
      directory.getHealth(),
    ]);
    // A newer refresh is under way.
    if (read !== reads.current) return;
    setState((old) => ({
      ...old,
      ...(listed.status === "fulfilled"
        ? { ...listed.value, fetchedAt: Date.now(), error: null }
        : { complete: false, error: errorText(listed.reason) }),
      telemetry: telemetry.status === "fulfilled" ? telemetry.value : old.telemetry,
      health: health.status === "fulfilled" ? health.value : null,
      loading: false,
    }));
  }, []);
  usePolling(refresh, REFRESH_MS);

  const { offerings, telemetry } = state;
  const lookupSeller = useCallback(
    (addressOrPk: string): SellerView | null => {
      const wanted = addressOrPk.trim();
      const isWanted = (seller: { sellerPk: string; sellerAddress: string }) =>
        seller.sellerAddress === wanted || seller.sellerPk === wanted.toLowerCase();
      const own = { offerings: offerings.filter(isWanted), telemetry: telemetry.filter(isWanted) };
      const seller = own.offerings[0] ?? own.telemetry[0];
      return seller ? { sellerPk: seller.sellerPk, sellerAddress: seller.sellerAddress, ...own } : null;
    },
    [offerings, telemetry],
  );

  return useMemo(() => ({ ...state, refresh, lookupSeller }), [state, refresh, lookupSeller]);
}
