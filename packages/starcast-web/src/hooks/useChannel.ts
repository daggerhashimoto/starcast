import { useCallback, useEffect, useRef, useState } from "react";
import { type ChannelRecord, refundLedger } from "../lib/soroban.js";
import { services } from "./services.js";

interface Snapshot {
  id: string;
  channel?: ChannelRecord | null;
  ledger?: number;
  unlock?: number;
  failed?: boolean;
  loading: boolean;
}

/** Read one contract record. Aggregate wallet counts cannot tell us whether a particular channel closed. */
export function useChannel(id?: string, watch = true) {
  const [state, set] = useState<Snapshot>();
  const count = useRef(0);
  const refresh = useCallback(async () => {
    if (!id || !/^[a-f0-9]{64}$/.test(id)) return;
    const read = ++count.current;
    const { ledger } = services();
    set(last => ({ ...(last?.id === id ? last : {}), id, loading: true }));
    try {
      const channel = await ledger.getChannel(id);
      if (read !== count.current) return;
      if (!channel || channel.status === "closed") { set({ id, channel, loading: false }); return; }
      const [height, config] = await Promise.all([ledger.latestLedger(), ledger.getChannelsConfig()]);
      if (read === count.current) set({ id, channel, ledger: height, unlock: refundLedger(channel, config.closeTimeoutLedgers), loading: false });
    } catch {
      if (read === count.current) set({ id, loading: false, failed: true });
    }
  }, [id]);
  useEffect(() => {
    void refresh();
    return () => { count.current++; };
  }, [refresh]);
  const snapshot = state?.id === id ? state : undefined;
  const waiting = snapshot?.channel?.status === "close_requested";
  const stopped = snapshot?.channel?.status === "closed" || snapshot?.loading;
  useEffect(() => {
    if (!id || !watch || stopped) return;
    const timer = setTimeout(() => { void refresh(); }, waiting ? 10_000 : 30_000);
    return () => clearTimeout(timer);
  }, [id, watch, stopped, waiting, refresh]);
  return { ...snapshot, loading: !!id && (!snapshot || snapshot.loading), refresh };
}
