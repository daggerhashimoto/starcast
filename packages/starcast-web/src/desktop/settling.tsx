/** Paying sellers what they are owed, which brings back what they hold but did not earn. */

import { useCallback, useEffect, useState } from "react";
import type { V2ChatHook } from "../hooks/useV2Chat.js";
import type { VaultHook } from "../hooks/useVault.js";
import { plural } from "../components/format.js";
import type { SettleResult } from "../lib/session.js";
import type { ReclaimResult } from "../lib/soroban.js";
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
  /** Without the seller. The first time asks for it, and a later one gets the money. */
  takeBack: (channelId: string) => void;
}

export function useSettling(chat: V2ChatHook, vault: VaultHook, isSettingUp: boolean): Settling {
  const { settleOpenChannels, isSettling, isStreaming } = chat;
  const { reclaimChannel, pending } = vault;
  const [results, setResults] = useState<SettleResult[] | null>(null);
  const [takenBack, setTakenBack] = useState<Record<string, ReclaimResult>>({});
  const settle = useCallback(async () => {
    setResults(null);
    const settled = await settleOpenChannels();
    setResults(settled);
    return settled;
  }, [settleOpenChannels]);
  const takeBack = useCallback((channelId: string) => {
    void reclaimChannel(channelId).then((result) => {
      if (result) setTakenBack((all) => ({ ...all, [channelId]: result }));
    });
  }, [reclaimChannel]);
  return {
    isRunning: isSettling,
    isBlocked: isSettling || isStreaming || pending !== null || isSettingUp,
    results,
    takenBack,
    settle,
    takeBack,
  };
}

export const isUnsettled = (result: SettleResult): boolean =>
  result.status === "needs_request_close" || result.status === "failed";

/** What came of it, for each seller that needs more than a line. */
export function SettleResults({ settling }: { settling: Settling }) {
  const { results, takenBack, isBlocked } = settling;
  if (!results) return null;
  const settled = results.filter((result) => result.status === "settled");
  const paid = settled.reduce((sum, { spentStroops }) => sum + spentStroops, 0n);
  const open = results.filter(isUnsettled);
  return (
    <div className="results" role="status">
      {settled.length > 0 && <p className="good">Settled. {exact(paid)} USDC paid.</p>}
      {settled.length === 0 && open.length === 0 && <p>Nothing was left to settle.</p>}
      {open.map((result) => {
        if (result.status === "failed") return <p key={result.channelId}>Couldn’t check a payment. {sentence(result.reason)}</p>;
        const own = takenBack[result.channelId];
        if (own?.status === "returned") return <p className="good" key={result.channelId}>The money is back in your balance.</p>;
        return (
          <div key={result.channelId}>
            <p>{own ? `The seller has ${plural(Math.max(1, Math.ceil(own.secondsLeft / 60)), "minute")} left to settle. Take the money back after that.`
              : `A seller didn’t settle. ${sentence("reason" in result ? result.reason : "")} You can take the money back without it, which takes about 15 minutes.`}</p>
            <button type="button" className="btn" disabled={isBlocked} onClick={() => settling.takeBack(result.channelId)}>Take It Back</button>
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
    Promise.all(own.map(({ channelIdHex }) => ledger.getChannel(channelIdHex))).then(
      (channels) => {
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
