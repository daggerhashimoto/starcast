/** The public index is read-only. Only the actual Stellar contract can authorize a close or refund. */
import { useEffect, useState } from "react";
import { dateTime, number } from "../components/format.js";
import type { Attempt } from "../lib/activity.js";
import { channelEventNames, paymentMatch } from "../lib/activity_views.js";
import { ActivityIndex, type ChannelEvent, type IndexedChannel, matchPayment } from "../lib/lifecycle.js";
import type { ChannelRecord } from "../lib/soroban.js";
import { exact } from "./money.js";
import { Facts } from "./parts.js";
import { services } from "./services.js";

function value(e: ChannelEvent) {
  switch (e.type) {
    case "channel_opened": return exact(e.reserved) + " USDC";
    case "channel_topped_up": return "+" + exact(e.added) + " USDC";
    case "channel_close_requested": return "Unlock at ledger " + number(e.unlock);
    case "channel_settled": return exact(e.spent) + " USDC";
    case "channel_cancelled":
    case "channel_timeout_refunded": return exact(e.refunded) + " USDC";
  }
}

function consistent(index: IndexedChannel, record: ChannelRecord) {
  const last = index.events.at(-1);
  if (!last || index.id !== record.channelIdHex || index.buyer !== record.buyer || index.seller !== record.seller ||
      index.reserved !== record.reservedStroops) return false;
  if (last.type === "channel_settled") return record.status === "closed" && record.highestSeq === last.seq;
  if (last.type === "channel_cancelled" || last.type === "channel_timeout_refunded") {
    return record.status === "closed" && record.highestSeq === 0n;
  }
  if (last.type === "channel_close_requested") return record.status === "close_requested";
  return record.status === "active";
}

export function Events({ id, record, attempt, revision }: {
  id: string;
  record: ChannelRecord | null | undefined;
  attempt: Attempt | undefined;
  revision: number;
}) {
  const [index, setIndex] = useState<IndexedChannel | null>();
  useEffect(() => {
    const read = new AbortController();
    setIndex(undefined);
    new ActivityIndex(services().config).channel(id, read.signal).then(
      result => { if (!read.signal.aborted) setIndex(result); },
      () => { if (!read.signal.aborted) setIndex(null); },
    );
    return () => read.abort();
  }, [id, record?.status, revision]);

  if (!index) return <section><p className="hint">{index === null ? "Couldn’t verify channel history. Check the Stellar record above." : "Checking channel history…"}</p></section>;
  const reliable = !!record && index.complete && !index.stale && index.reconciliation === "matched" &&
    index.indexLedger >= index.latest && consistent(index, record);
  return <section>
    <h3>Channel history</h3>
    <p className="hint">Through ledger {number(index.indexLedger)} · {dateTime(index.indexedAt)}</p>
    {!reliable ? <p className="warn">This history is {index.stale ? "out of date" : !index.complete ? "incomplete" : "not yet verified against Stellar"}.
      Refresh to check the payment or refund.</p> : <>
      {attempt && <p className="hint">{paymentMatch[matchPayment(attempt, index, record)]}</p>}
      <ol aria-label="Channel events">
        {index.events.map(event => (
          <li key={event.id}>
            <Facts rows={[[channelEventNames[event.type], value(event)]]} />
            <details>
              <summary>Ledger {number(event.ledger)} · {dateTime(event.time)}</summary>
              <Facts rows={[["Transaction", <span className="mono">{event.tx}</span>]]} />
              {event.type === "channel_settled" && <Facts rows={[
                ["Seller payout", exact(event.payout) + " USDC"],
                [event.deferred === null ? "Fee · payment unconfirmed" : event.deferred ? "Fee · collection pending" : "Protocol fee", exact(event.fee) + " USDC"],
                index.reserved !== undefined && ["Released", exact(index.reserved - event.spent) + " USDC"],
                ["Final sequence", event.seq.toString()],
                ["Final receipt hash", <span className="mono">{event.receiptHash}</span>],
                ["Usage hash", <span className="mono">{event.usageHash}</span>],
              ]} />}
            </details>
          </li>
        ))}
      </ol>
    </>}
  </section>;
}
