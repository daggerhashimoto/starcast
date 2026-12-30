import { useEffect, useRef, useState } from "react";
import type { SettleResult, V2ChatHook, VaultHook, WalletHook } from "../hooks/index.js";
import { services } from "../hooks/services.js";
import { useChannel } from "../hooks/useChannel.js";
import type { Attempt } from "../lib/activity.js";
import { channelEventNames, paymentMatch } from "../lib/activity_views.js";
import { type ChannelEvent, type IndexedChannel, matchPayment } from "../lib/lifecycle.js";
import { exactUsdc } from "../lib/market.js";
import type { ChannelStatus } from "../lib/soroban.js";
import { dateTime, number } from "./format.js";
import { CopyValue, Notice, Refresh } from "./ui.js";

const money = (value: bigint) => exactUsdc(value) + " USDC";
function eventAmount(e: ChannelEvent) {
  switch (e.type) {
    case "channel_opened": return money(e.reserved);
    case "channel_topped_up": return "+" + money(e.added);
    case "channel_close_requested": return "Unlock at ledger " + number(e.unlock);
    case "channel_settled": return money(e.spent);
    case "channel_timeout_refunded":
    case "channel_cancelled": return money(e.refunded);
  }
}

function History({ index }: { index: IndexedChannel }) {
  const last = index.events.at(-1);
  return <>
    <div className="event-heading">
      <h3>Channel history</h3>
      <p>Through ledger {number(index.indexLedger)} · {dateTime(index.indexedAt)}</p>
    </div>
    {(!index.complete || index.stale || index.reconciliation !== "matched") &&
      <Notice tone="warning">{!index.complete && "Some events may be missing. "}{index.stale && "This history may be out of date. "}
        {index.reconciliation === "mismatch" ? "These events don’t match Stellar’s records." :
          index.reconciliation === "unknown" && "We couldn’t check these events against Stellar."}</Notice>}
    <ol className="channel-events" aria-label="Channel events">
      {index.events.map(e => <li key={e.id}>
        <div className="between"><strong>{channelEventNames[e.type]}</strong> {eventAmount(e)}</div>
        <p>Ledger {number(e.ledger)} · {dateTime(e.time)} · <CopyValue label="transaction" value={e.tx} /></p>
        {e.type === "channel_settled" && <dl className="data-list">
          <div><dt>Seller payout</dt><dd>{money(e.payout)}</dd></div>
          <div><dt>Protocol fee{e.deferred ? " · deferred" : ""}</dt><dd>{money(e.fee)}</dd></div>
          {index.reserved !== undefined && <div><dt>Released</dt><dd>{money(index.reserved - e.spent)}</dd></div>}
          <div><dt>Final sequence</dt><dd>{e.seq.toString()}</dd></div>
          <div><dt>Final receipt hash</dt><dd><CopyValue label="final receipt hash" value={e.receiptHash} /></dd></div>
          <div><dt>Usage hash</dt><dd><CopyValue label="usage hash" value={e.usageHash} /></dd></div>
        </dl>}
      </li>)}
    </ol>
    {last?.type === "channel_settled" && <>
      <p>Only the channel total rounds up to the nearest 0.0000001 USDC. Individual bills keep their full precision.</p>
      <p>Stellar records only the final receipt ID. Keep your earlier receipts to check individual replies.</p>
    </>}
  </>;
}

function outcome(result: SettleResult | null) {
  if (!result) return "This device has no record of that session. You can still request a close on Stellar.";
  switch (result.status) {
    case "settled": return `Closed. The seller reports ${money(result.spentStroops)}. Check the payment in the channel history.`;
    case "nothing_to_do": return "No payment to send. Check the channel history on Stellar.";
    case "needs_request_close": return result.reason + ". Request closure on Stellar to start the waiting period.";
    case "failed": return result.reason + ". Refresh the ledger before trying again.";
  }
}

export function ChannelInspector({ id, wallet, vault, chat, focus, refreshList }: {
  id: string; wallet: WalletHook; vault: VaultHook; chat: V2ChatHook; focus?: Attempt; refreshList?: () => void;
}) {
  const live = useChannel(id);
  const [index, setIndex] = useState<IndexedChannel | null>();
  const [revision, revise] = useState(0);
  const observed = useRef<{ id: string; status: ChannelStatus | "absent" } | null>(null);
  const [review, setReview] = useState<{ id: string; action: "ask" | "close" | "refund"; reserve: bigint }>();
  const [working, setWorking] = useState(false);
  const [result, setResult] = useState("");
  const record = live.channel;
  useEffect(() => {
    if (live.loading || live.failed) return;
    const status = record?.status ?? "absent";
    if (status === "closed") services().activity.resolved(id);
    // The first RPC result establishes a baseline. History already started independently.
    const previous = observed.current;
    observed.current = { id, status };
    if (previous?.id === id && previous.status !== status) revise(v => v + 1);
  }, [id, record, live.loading, live.failed]);
  const owned = !!record && record.buyer === wallet.active?.address;
  const unlocked = live.unlock !== undefined && live.ledger !== undefined && live.ledger >= live.unlock;
  const wait = record?.status === "close_requested" && !unlocked;
  const canAct = owned && record?.status !== "closed" && !live.failed && live.ledger !== undefined && live.unlock !== undefined;
  const busy = working || live.loading || chat.isStreaming || chat.isSettling || wallet.isConnecting || vault.pending !== null;
  const action = review?.id === id && review.reserve === record?.reservedStroops && (
    review.action === "ask" ? !unlocked : review.action === "refund" ? unlocked : !wait && !unlocked
  ) ? review.action : null;

  useEffect(() => {
    const read = new AbortController();
    setIndex(undefined);
    // Do not issue the lookup if this view was already replaced or remounted.
    queueMicrotask(async () => {
      if (read.signal.aborted) return;
      const value = await services().index.channel(id, read.signal).catch(() => null);
      if (!read.signal.aborted) setIndex(value);
    });
    return () => read.abort();
  }, [id, revision]);

  async function refresh() {
    observed.current = null;
    revise(v => v + 1);
    await live.refresh();
    refreshList?.();
  }
  async function submit() {
    if (!canAct || busy || !action || !review) return;
    setWorking(true);
    setResult("");
    setReview(undefined);
    try {
      if (action === "ask") setResult(outcome(await chat.settleChannel(id)));
      else {
        chat.retireChannel(id);
        const res = await vault.reclaimChannel({ channelId: id, action, reservedStroops: review.reserve });
        if (res) setResult(res.status === "waiting" ? `Close requested. Check again at ledger ${number(res.unlockLedger)}.` :
          res.status === "changed" ? "The channel changed. Nothing was signed. Check the amount held and try again." :
          res.status === "returned" ? "Refund confirmed. The held USDC is available in your balance." :
          res.status === "closed" ? "The channel had already closed. Check its history for a payment or refund." : "No channel on the ledger. Refresh before retrying.");
      }
    } catch { setResult("Couldn’t confirm the action. Check the ledger before retrying."); }
    finally { await refresh(); setWorking(false); }
  }

  return <section className="drawer-section channel-inspector" aria-label="Channel details">
    <div className="between"><h3>Testnet channel</h3><Refresh loading={live.loading || working} refresh={refresh} /></div>
    <dl className="data-list">
      <div><dt>Contract status</dt><dd><span role="status" className={live.failed || wait ? "warning" : "contract-status"}>
        {live.failed ? "Unknown" : !record ? live.loading ? "Checking…" : "No record found" :
        record.status === "closed" ? "Closed" : unlocked ? "Refund available" : wait ? "Close requested" : "Open"}</span></dd></div>
      {record && <div><dt>{record.status === "closed" ? "Last reserve" : "Reserved"}</dt><dd>{money(record.reservedStroops)}</dd></div>}
      <div><dt>Channel ID</dt><dd><CopyValue label="channel ID" value={id} /></dd></div>
      {record && <>
        <div><dt>Buyer</dt><dd><CopyValue label="buyer" value={record.buyer} /></dd></div>
        <div><dt>Seller</dt><dd><CopyValue label="seller" value={record.seller} /></dd></div>
      </>}
    </dl>
    {live.failed && <Notice tone="warning">Can’t reach Stellar. You can view saved history, but payment actions need a live connection. Try again shortly.</Notice>}
    {index && focus && <Notice tone="info">{paymentMatch[matchPayment(focus, index, record ?? null)]}</Notice>}
    {record && !owned && record.status !== "closed" && <p>Connect the wallet that opened this channel to manage the funds held here.</p>}
    {canAct && record && <>
      {wait && <p>The seller can still collect payment. You can claim a refund starting at ledger {number(live.unlock)} if the channel stays open.</p>}
      {chat.isStreaming && <p>Wait for the reply to finish or stop generation before closing.</p>}
      {action && <div className="review-action">
        <p>{action === "ask" ? "Ask the seller to collect the last amount you approved and close this channel. Any unused USDC returns to your balance." : action === "refund" ?
          `Sign to return ${money(record.reservedStroops)} to your available balance. The seller may already be collecting payment.` :
          "Sign a request to close this channel. The seller can still collect payment during the waiting period. After it ends, come back to claim any refund."}</p>
        <div className="inline">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void submit()}>Confirm {action === "ask" ? "payment" : action === "refund" ? "refund" : "close request"}</button>
          <button type="button" className="btn" onClick={() => setReview(undefined)}>Cancel</button>
        </div>
      </div>}
      {!action && <div className="channel-actions">
        {!unlocked && <button type="button" className="btn primary" disabled={busy}
          onClick={() => setReview({ id, action: "ask", reserve: record.reservedStroops })}>Pay and close</button>}
        {!wait && <button type="button" className="btn" disabled={busy}
          onClick={() => setReview({ id, action: unlocked ? "refund" : "close", reserve: record.reservedStroops })}>
          {unlocked ? "Claim refund" : "Request closure"}
        </button>}
      </div>}
    </>}
    {working && <span role="status">Checking the transaction…</span>}
    {result && <p role="status">{result}</p>}
    {owned && vault.error && <Notice>{vault.error}</Notice>}
    {record && <details className="history-ledger ledger-timing" open={wait || unlocked}>
      <summary>Ledger timing</summary>
      <dl className="data-list">
        <div><dt>Opened at ledger</dt><dd>{number(record.openedLedger)}</dd></div>
        <div><dt>Expires at ledger</dt><dd>{number(record.expiryLedger)}</dd></div>
        {live.ledger !== undefined && <div><dt>Latest ledger</dt><dd>{number(live.ledger)}</dd></div>}
        {live.unlock !== undefined && <div><dt>Refund from ledger</dt><dd>{number(live.unlock)}</dd></div>}
      </dl>
    </details>}
    {index === undefined && <p role="status">Checking channel events…</p>}
    {index === null && <p>Couldn’t load channel history. We can’t tell whether a closed channel paid the seller or refunded the buyer.</p>}
    {index && <History index={index} />}
  </section>;
}
