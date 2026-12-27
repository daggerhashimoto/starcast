import { memo, useEffect, useRef } from "react";
import { amount, number } from "../components/format.js";
import type { DirectoryOffering, OfferingTelemetry } from "../lib/directory.js";
import type { ChatThread } from "../lib/chat.js";
import { billed, lastReply } from "./files.js";
import { factsOf, modelName } from "./models.js";
import { exact } from "./money.js";
import { Facts } from "./parts.js";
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
}

export const Details = memo(function Details(props: DetailsProps) {
  const { chat, offerings, telemetry, settling, receiptId } = props;
  const receipts = billed(chat.messages);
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
          ["Encrypted", encrypted === answers.length ? "End to end" : encrypted === 0 ? "No" : `${encrypted} of ${answers.length} replies`],
        ]} />
      </section>
      {last && (
        <section>
          <h3>Who answered</h3>
          <Facts rows={[
            ["Model", modelName(last.model)],
            facts && ["GPU", facts.gpu],
            facts?.speed && ["Speed", facts.speed],
            facts?.checks && ["Checks passed", facts.checks],
          ].filter(Boolean) as [string, string][]} />
          {!facts && <p className="hint">This seller is offline now.</p>}
        </section>
      )}
      <section>
        <h3>Payment</h3>
        <Facts rows={[["Held for this seller", held === null ? "–" : `${exact(held)} USDC`]]} />
        <p className="hint">You pay only for the tokens you used. The rest comes back when it settles.</p>
        <button type="button" className="btn" disabled={settling.isBlocked || props.lockedStroops === 0n} onClick={() => void settling.settle()}>
          {settling.isRunning ? "Settling…" : "Settle Now"}
        </button>
        <SettleResults settling={settling} />
      </section>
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
