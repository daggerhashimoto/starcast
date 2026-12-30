import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { reviewReason } from "../lib/activity_views.js";
import { services } from "./services.js";

const AGE = 15 * 60_000;

/** No background requests. Only the connected account's local recovery records can create a channel reminder. */
export function useActivityAlerts(address: string | null, activeChannels: number, streamingChat: string | null) {
  const { activity, records } = services();
  const { alerts, entries, settlementIssues } = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const [now, tick] = useState(Date.now);
  useEffect(() => {
    if (!alerts) return;
    tick(Date.now());
    const interval = setInterval(() => tick(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, [alerts]);
  return useMemo(() => {
    const requests = alerts ? entries.flatMap(entry => {
      const reason = reviewReason(entry, now, streamingChat);
      return reason ? [{ reason, entry }] : [];
    }) : [];
    const channels = alerts && address ? [...settlementIssues].filter(([, buyer]) => buyer === address).map(([id]) => id) : [];
    const oldReserve = !!(alerts && address && activeChannels > 0 && !channels.length &&
      records.list(address).some(row => now - row.createdAtUnix * 1000 >= AGE));
    return { requests, channels, oldReserve, count: requests.length + channels.length + Number(oldReserve) };
  }, [alerts, entries, now, activeChannels, records, streamingChat, address, settlementIssues]);
}

export type ActivityAlerts = ReturnType<typeof useActivityAlerts>;
