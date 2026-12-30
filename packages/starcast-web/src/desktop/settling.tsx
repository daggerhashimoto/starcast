/** Paying sellers what they are owed, which brings back what they hold but did not earn. */

import { useCallback, useEffect, useState } from "react";
import type { V2ChatHook } from "../hooks/useV2Chat.js";
import type { VaultHook } from "../hooks/useVault.js";
import { number } from "../components/format.js";
import type { SettleResult } from "../lib/session.js";
import type { ReclaimIntent, ReclaimResult } from "../lib/soroban.js";
import { exact } from "./money.js";
import { services } from "./services.js";
import { sentence } from "./words.js";

export interface Settling {
  isRunning: boolean;
  /** Another payment is on its way, or a reply is. */
  isBlocked: boolean;
  /** Of the last time, null before that. */
  results: SettleResult[] | null;
  takenBack: Record<string, ReclaimResult>;
  settle: () => Promise<SettleResult[]>;
  /** One reviewed close request or refund, without the seller. */
  takeBack: (intent: ReclaimIntent) => Promise<ReclaimResult | null>;
  inspect: (channelId?: string) => void;
}

export function useSettling(chat: V2ChatHook, vault: VaultHook, isSettingUp: boolean, inspect: Settling["inspect"]): Settling {
  const { settleOpenChannels, isSettling, isStreaming, retireChannel } = chat;
  const { reclaimChannel, pending } = vault;
  const [results, setResults] = useState<SettleResult[] | null>(null);
  const [takenBack, setTakenBack] = useState<Record<string, ReclaimResult>>({});
  const settle = useCallback(async () => {
    setResults(null);
    const settled = await settleOpenChannels();
    setResults(settled);
    return settled;
  }, [settleOpenChannels]);
  const takeBack = useCallback(async (intent: ReclaimIntent) => {
    retireChannel(intent.channelId);
    const result = await reclaimChannel(intent);
    if (result) setTakenBack((all) => ({ ...all, [intent.channelId]: result }));
    return result;
  }, [retireChannel, reclaimChannel]);
  return {
    isRunning: isSettling,
    isBlocked: isSettling || isStreaming || pending !== null || isSettingUp,
    results,
    takenBack,
    settle,
    takeBack,
    inspect,
  };
}

export const isUnsettled = (result: SettleResult): boolean =>
  result.status === "needs_request_close" || result.status === "failed";

/** What came of it, for each seller that needs more than a line. */
export function SettleResults({ settling }: { settling: Settling }) {
  const { results, takenBack, isBlocked } = settling;
  if (!results) return null;
  const settled = results.filter((result) => result.status === "settled");
  const reported = settled.reduce((sum, { spentStroops }) => sum + spentStroops, 0n);
  const open = results.filter(isUnsettled);
  return (
    <div className="results" role="status">
      {settled.length > 0 && <>
        <p className="good">{settled.length === 1 ? `Closed. The seller reports ${exact(reported)} USDC.` :
          `${settled.length} channels closed. Sellers report ${exact(reported)} USDC in total.`}</p>
        <p>Check final payments and refunds in Activity.</p>
      </>}
      {settled.length === 0 && open.length === 0 && <p>No pending payments on this device. Check Activity for other channels.</p>}
      {open.map((result) => {
        if (result.status === "failed") return <p key={result.channelId}>Couldn’t check a payment. {sentence(result.reason)}</p>;
        const own = takenBack[result.channelId];
        if (own?.status === "absent") return <p key={result.channelId}>Channel not found. Refresh to check again.</p>;
        if (own?.status === "closed") return <p key={result.channelId}>Channel already closed. Check the available balance.</p>;
        if (own?.status === "returned") return <p className="good" key={result.channelId}>The money is back in your balance.</p>;
        return (
          <div key={result.channelId}>
            <p>{own?.status === "changed" ? "The channel changed. Check the reserved amount again." :
              own ? `Check the channel at ledger ${number(own.unlockLedger)}. If it’s still open, you can confirm the refund.`
              : `A seller hasn’t collected payment. ${sentence("reason" in result ? result.reason : "")} You can request a close without the seller.`}</p>
            <button type="button" className="btn" disabled={isBlocked} onClick={() => settling.inspect(result.channelId)}>Review Channel…</button>
          </div>
        );
      })}
    </div>
  );
}

/** What this seller holds of the balance right now, in stroops, or null while that is unknown. */
export function useHeldBy(seller: string | null, buyer: string | null, lockedStroops: bigint): bigint | null {
  const [held, setHeld] = useState<bigint | null>(null);
  useEffect(() => {
    let isOver = false;
    setHeld(null);
    if (!seller || !buyer) return;
    const { records, ledger } = services();
    const own = lockedStroops === 0n ? [] : records.list(buyer).filter(({ sellerAddress }) => sellerAddress === seller);
    if (lockedStroops && own.length === 0) return;
    Promise.all(own.map(({ channelIdHex }) => ledger.getChannel(channelIdHex))).then(
      (channels) => {
        if (channels.some(channel => !channel || channel.buyer !== buyer || channel.seller !== seller)) return;
        const open = channels.filter((channel) => channel !== null && channel.status !== "closed");
        if (!isOver) setHeld(open.reduce((sum, channel) => sum + channel!.reservedStroops, 0n));
      },
      () => {},
    );
    return () => {
      isOver = true;
    };
  }, [seller, buyer, lockedStroops]);
  return held;
}
