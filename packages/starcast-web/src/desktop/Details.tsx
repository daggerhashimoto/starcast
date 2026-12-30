import { memo, useEffect, useRef, useSyncExternalStore } from "react";
import { amount, number, shorten } from "../components/format.js";
import { exactNusd, statuses } from "../lib/activity_views.js";
import type { DirectoryOffering, OfferingTelemetry } from "../lib/directory.js";
import type { ChatThread } from "../lib/chat.js";
import { billed, lastReply } from "./files.js";
import { factsOf, modelName } from "./models.js";
import { exact } from "./money.js";
import { Facts } from "./parts.js";
import { services } from "./services.js";
import { SettleResults, type Settling, useHeldBy } from "./settling.js";

interface DetailsProps {
  chat: ChatThread;
  offerings: DirectoryOffering[];
  telemetry: OfferingTelemetry[];
  buyer: string | null;
  lockedStroops: bigint;
  /** The reply whose cost was clicked. */
  receiptId: string | null;
  settling: Settling;
  onSaveReceipts: () => void;
  onActivity: (messageId?: string) => void;
}

export const Details = memo(function Details(props: DetailsProps) {
  const { chat, offerings, telemetry, settling, receiptId } = props;
  const receipts = billed(chat.messages);
  const { activity } = services();
  const { entries } = useSyncExternalStore(activity.subscribe, activity.getSnapshot);
  const requests = entries.filter(e => e.threadId === chat.id && e.client === "desktop" && e.source === "chat");
  const last = lastReply(chat.messages);
  const seller = receipts.at(-1)?.receipt.sellerAddress ?? offerings.find(({ id }) => id === chat.offeringId)?.sellerAddress ?? null;
  const offering = offerings.find((item) => item.sellerAddress === seller && item.offering.service_id === last?.model);
  const facts = offering && factsOf(offering, telemetry.find(({ id }) => id === offering.id));
  const held = useHeldBy(seller, props.buyer, props.lockedStroops);
  const answers = chat.messages.filter((message) => message.role === "assistant");
  const encrypted = answers.filter((message) => message.encrypted).length;

  const chosen = useRef<HTMLDivElement>(null);
  // In newer browsers `scrollIntoView` returns a promise, and an effect must not.
  useEffect(() => void chosen.current?.scrollIntoView({ block: "nearest" }), [receiptId]);

  const cost = receipts.reduce((sum, { receipt }) => sum + receipt.turnCostUsdc, 0);
  const tokens = receipts.reduce((sum, { receipt }) => sum + Object.values(receipt.usage).reduce((a, b) => a + b, 0), 0);
  return (
    <aside className="info" aria-label="Details">
      <h2 className="bar" data-tauri-drag-region>Details</h2>
      <section>
        <h3>This chat</h3>
        <Facts rows={[
          ["Cost", `${amount(cost)} USDC`],
          ["Tokens", number(tokens)],
          encrypted > 0 && encrypted === answers.length && ["Messages", "Encrypted"],
        ]} />
      </section>
      {last && (
        <section>
          <h3>Who answered</h3>
          <Facts rows={[
            ["Model", modelName(last.model)],
            seller && ["Seller", shorten(seller)],
            facts && ["GPU", facts.gpu],
            facts?.speed && ["Speed", facts.speed],
            facts?.checks && ["Checks passed", facts.checks],
          ].filter(Boolean) as [string, string][]} />
          {!facts && <p className="hint">This offer is no longer listed.</p>}
        </section>
      )}
      <section>
        <h3>Payment</h3>
        <Facts rows={[["Held for this seller", held === null ? "–" : `${exact(held)} USDC`]]} />
        <p className="hint">Ask each seller to collect the amount you approved and close their channels. To close just one, go to Activity.</p>
        <button type="button" className="btn" disabled={settling.isBlocked || props.lockedStroops === 0n} onClick={() => void settling.settle()}>
          {settling.isRunning ? "Closing channels…" : "Pay Sellers and Close Channels"}
        </button>
        <SettleResults settling={settling} />
      </section>
      {requests.length > 0 && (
        <section>
          <h3>Requests</h3>
          {requests.map(entry => <button className="entry" type="button" key={entry.requestId}
            aria-current={entry.messageId === receiptId} onClick={() => props.onActivity(entry.messageId)}>
            <span>{statuses[entry.stage]}</span>
            {entry.bill && entry.stage !== "disputed" && <b className="num">{exactNusd(BigInt(entry.bill.turnNusd))} USDC</b>}
            <small>{entry.partial && "Partial · "}{shorten(entry.requestId)}</small>
          </button>)}
        </section>
      )}
      {receipts.length > 0 && (
        <section>
          <h3>Receipts</h3>
          <dl className="facts">
            {receipts.map(({ id, receipt }, i) => (
              <div key={id} ref={id === receiptId ? chosen : undefined} data-chosen={id === receiptId}>
                <dt>Reply {i + 1}</dt><dd className="num">{amount(receipt.turnCostUsdc)} USDC</dd>
              </div>
            ))}
          </dl>
          <button type="button" className="btn" onClick={props.onSaveReceipts}>Save Receipts…</button>
        </section>
      )}
    </aside>
  );
});
