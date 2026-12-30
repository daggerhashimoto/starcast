import { useState } from "react";
import { number } from "../components/format.js";
import { useChannel } from "../hooks/useChannel.js";
import type { V2ChatHook } from "../hooks/useV2Chat.js";
import type { Attempt } from "../lib/activity.js";
import type { SettleResult } from "../lib/session.js";
import { Events } from "./Events.js";
import { exact } from "./money.js";
import { Facts } from "./parts.js";
import type { Settling } from "./settling.js";
import { sentence } from "./words.js";

export interface RecoveryProps {
  buyer: string | null;
  settling: Settling;
  settleChannel: V2ChatHook["settleChannel"];
  error: string | null;
}

function outcome(result: SettleResult | null) {
  if (!result) return "This device has no record of the channel. You can still request closure on Stellar.";
  switch (result.status) {
    case "settled": return `Closed. The seller reports ${exact(result.spentStroops)} USDC paid.`;
    case "nothing_to_do": return "No payment to collect. Check the channel on Stellar.";
    case "needs_request_close": return `${sentence(result.reason)} Request closure without the seller.`;
    case "failed": return `Couldn’t confirm payment. ${sentence(result.reason)}`;
  }
}

type Action = "settle" | "close" | "refund";

const confirmation = {
  settle: "Confirm Payment",
  close: "Confirm Close Request",
  refund: "Confirm Refund",
};

/** Re-read the actual contract through the app's existing bridge. A local receipt never authorizes a recovery. */
export function Recovery({ id, expectedSeller, buyer, settling, settleChannel, error, attempt }: RecoveryProps & {
  id: string;
  expectedSeller: string;
  attempt: Attempt | undefined;
}) {
  const live = useChannel(id);
  const [revision, revise] = useState(0);
  const refresh = () => {
    revise(n => n + 1);
    return live.refresh();
  };
  const [review, setReview] = useState<{ id: string; action: Action; reserve: bigint }>();
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState("");
  const record = live.channel;
  const owned = !!record && record.channelIdHex === id && record.buyer === buyer;
  const mismatch = !!record && !!expectedSeller && record.seller !== expectedSeller;
  const closed = record?.status === "closed";
  const due = live.unlock !== undefined && live.ledger !== undefined && live.ledger >= live.unlock;
  const waiting = record?.status === "close_requested" && !due;
  const allowed = owned && !closed && !live.failed && live.ledger !== undefined && live.unlock !== undefined;
  const busy = running || live.loading || settling.isBlocked;
  const choice = review?.id === id && review.reserve === record?.reservedStroops && (
    review.action === "settle" ? !due && !mismatch : review.action === "refund" ? due : !waiting && !due
  ) ? review.action : null;

  async function submit() {
    if (!allowed || !choice || !review || busy) return;
    setRunning(true);
    setReview(undefined);
    setResult("");
    try {
      if (choice === "settle") setResult(outcome(await settleChannel(id)));
      else {
        const own = await settling.takeBack({ channelId: id, action: choice, reservedStroops: review.reserve });
        if (!own) setResult("The transaction couldn’t be confirmed. Refresh before retrying.");
        else if (own.status === "changed") setResult("The channel changed. Nothing was signed. Review the reserved amount and try again.");
        else if (own.status === "returned") setResult("Refund confirmed. The full reserve is back in your balance.");
        else if (own.status === "waiting") setResult(`Close requested. Check again at ledger ${number(own.unlockLedger)}.`);
        else if (own.status === "closed") setResult("Already closed. Check your available balance.");
        else setResult("Channel not found. Refresh to check again.");
      }
    } catch {
      setResult("Couldn’t confirm this action. Refresh the ledger before trying again.");
    } finally {
      await refresh();
      setRunning(false);
    }
  }

  return (
    <><section aria-label="Channel details">
      <div className="section-title">
        <h3>Testnet channel</h3>
        <button type="button" className="link" disabled={running || live.loading} onClick={() => void refresh()}>Refresh Ledger</button>
      </div>
      <Facts rows={[
        ["Channel", <span className="mono">{id}</span>],
        ["Status", live.failed ? "Unknown" : !record ? live.loading ? "Checking…" : "No record found" :
          closed ? "Closed" : due ? "Refund available" : waiting ? "Close requested" : "Open"],
        !!record && ["Buyer", <span className="mono">{record.buyer}</span>],
        !!record && ["Seller", <span className="mono">{record.seller}</span>],
        !!record && [closed ? "Last reserve" : "Reserved", `${exact(record.reservedStroops)} USDC`],
        !!record && ["Opened / expires", `Ledger ${number(record.openedLedger)} / ${number(record.expiryLedger)}`],
        live.ledger !== undefined && ["Latest ledger", number(live.ledger)],
        live.unlock !== undefined && ["Refund from ledger", number(live.unlock)],
      ]} />
      {live.failed && <p className="warn" role="alert">Can’t reach Stellar. Refresh the ledger before taking action.</p>}
      {record && !owned && <p className="warn">Connect the wallet that opened this channel to manage its funds.</p>}
      {mismatch && <p className="warn">The seller here differs from the one on Stellar. Check this payment against the address on Stellar.</p>}
      {closed && <p className="hint">Check the history below for a payment or refund.</p>}
      {allowed && record && <>
        {waiting && <p className="hint">The seller can still collect payment. If the channel stays open, confirm the refund at ledger {number(live.unlock)}.</p>}
        {choice ? <div className="confirmation">
          <p>{choice === "settle" ? "Ask this seller to collect the last amount you approved on this channel. Unused USDC returns to your balance." :
            choice === "close" ? "Request closure on Stellar. The seller can still collect payment during the waiting period. After that, confirm the refund separately." :
              `Sign to return ${exact(record.reservedStroops)} USDC to your balance. The seller may already be collecting payment.`}</p>
          <div className="actions">
            <button type="button" className="btn" onClick={() => setReview(undefined)}>Cancel</button>
            <button type="button" className="btn main-btn" disabled={busy} onClick={() => void submit()}>{confirmation[choice]}</button>
          </div>
        </div> : <div className="actions">
          {!due && !mismatch && <button type="button" className="btn" disabled={busy}
            onClick={() => setReview({ id, action: "settle", reserve: record.reservedStroops })}>Pay and Close</button>}
          {!waiting && <button type="button" className="btn" disabled={busy}
            onClick={() => setReview({ id, action: due ? "refund" : "close", reserve: record.reservedStroops })}>
            {due ? "Claim Refund" : "Request Closure"}
          </button>}
        </div>}
      </>}
      {(running || result) && <p className="hint" role="status">{running ? "Checking the transaction…" : result}</p>}
      {result && error && <p className="warn" role="alert">{sentence(error)}</p>}
    </section>
    <Events id={id} record={record} attempt={attempt} revision={revision} /></>
  );
}
