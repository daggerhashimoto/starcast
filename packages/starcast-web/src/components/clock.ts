import { useEffect, useMemo, useState } from "react";
import { manifestExpiresAt } from "../lib/manifest.js";
import type { DirectoryOffering } from "../lib/directory.js";

/** Refresh a displayed price at expiry, even between directory polls. */
export function useOfferTime(offers: readonly DirectoryOffering[]): number {
  const [revision, update] = useState(0);
  const { now, next } = useMemo(() => {
    const now = Date.now();
    let next = Infinity;
    for (const item of offers) {
      const expiry = manifestExpiresAt(item.manifest) * 1_000;
      if (expiry > now && expiry < next) next = expiry;
    }
    return { now, next };
  }, [offers, revision]);
  useEffect(() => {
    if (next === Infinity) return;
    let timer: number;
    const tick = () => {
      const remaining = next - Date.now();
      if (remaining <= 0) update(n => n + 1);
      else timer = window.setTimeout(tick, Math.min(remaining, 2_147_483_647));
    };
    tick();
    return () => window.clearTimeout(timer);
  }, [next]);
  return now;
}

/** The time, again every `everyMs`. Use it in the smallest component that shows a time. */
export function useNow(everyMs: number, active = true): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), everyMs);
    return () => window.clearInterval(timer);
  }, [everyMs, active]);
  return now;
}

export const seconds = (ms: number) => `${(Math.max(0, ms) / 1000).toFixed(1)}s`;

/** `6d 4h`, `3h 12m` or `8m`. */
export function duration(totalSeconds: number): string {
  const minutes = Math.max(0, Math.ceil(totalSeconds / 60));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days) return `${days}d ${hours}h`;
  return hours ? `${hours}h ${minutes % 60}m` : `${minutes}m`;
}
