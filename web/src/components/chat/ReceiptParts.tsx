import type { ReactNode } from "react";
import { truncateId, type TokenMoney } from "../../config/contracts";
import { PROOF, priceLabel } from "../../config/labels";
import type { MppStreamReceiptEvent } from "../../types/soroban";
import { CopyButton, Fact } from "../Controls";
import { Icon } from "../Icon";
import { LayerTrace } from "./LayerTrace";

// The shared design of a reply's receipt. `ReplyReceipt` and `VaultReceipt` compose these parts.

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function took(ms: number) {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const seconds = ms / 1000;
  return `${seconds < 10 ? seconds.toFixed(1) : Math.round(seconds)} seconds`;
}

export function countOf(count: number, one: string, many = one + "s") {
  return `${count.toLocaleString("en-US")} ${count === 1 ? one : many}`;
}

export function Hash({ label, value }: { label: string; value: string }) {
  return (
    <Fact label={label}>
      <span title={value}>{truncateId(value, 7, 7)}</span>
      <CopyButton label={"Copy " + label.toLowerCase()} value={value} />
    </Fact>
  );
}

/** The glass slip that holds what a reply cost and what is on record about it. */
export function Slip({ children }: { children: ReactNode }) {
  return (
    <div className="sc-glass sc-slip">
      <div className="sc-entry">{children}</div>
    </div>
  );
}

export function Ticket({
  receipt,
  model,
  tokens,
  price,
  money,
  reply,
  signedAt,
  charged,
}: {
  receipt: MppStreamReceiptEvent;
  model: string;
  tokens: number;
  /** Left out for a free reply. */
  price?: bigint;
  money?: TokenMoney;
  reply: number;
  /** When the final signature was made, if it was kept. */
  signedAt?: number;
  /** A final charge was paid on top of the tokens. The bill below the ticket lists it. */
  charged?: boolean;
}) {
  const time = took(receipt.elapsed_ms);
  return (
    <div className="sc-ticket">
      <div className="sc-split sc-small">
        <span>You paid</span>
        <span>Reply {reply}</span>
      </div>
      <h3>
        {money ? (
          <>
            {money.meter(receipt.turn_amount_stroops)} <small>{money.unit}</small>
          </>
        ) : (
          "Nothing"
        )}
      </h3>
      <p className="sc-ticket-model">{model}</p>
      <p>
        {charged
          ? `${countOf(tokens, "streamed token")} plus a final charge`
          : price === undefined
            ? `${countOf(tokens, "token")} · Free from this relay`
            : `${countOf(tokens, "token")} at ${priceLabel(price, money)}`}
      </p>
      {(signedAt || time || receipt.stopped) && (
        <p className="sc-ticket-when">
          {signedAt ? (
            <time dateTime={new Date(signedAt).toISOString()}>{day.format(signedAt)}</time>
          ) : null}
          {time && <span>{signedAt ? `took ${time}` : `Took ${time}`}</span>}
          {receipt.stopped && <span>Stopped</span>}
        </p>
      )}
    </div>
  );
}

/** A hash drawn as 32 strokes, one per byte. Two hashes look alike only if they match. */
export function HashRibbon({ value }: { value: string }) {
  const bytes = value.match(/../g)?.map((pair) => parseInt(pair, 16) || 0) ?? [];
  return (
    <svg className="sc-hash-ribbon" viewBox="0 0 322 30" preserveAspectRatio="none" aria-hidden="true">
      {bytes.slice(0, 32).map((byte, i) => {
        const height = 7 + ((byte >> 4) / 15) * 21;
        return (
          <path
            key={i}
            d={`M${2 + i * 10} ${29}l${height * 0.24} ${-height}`}
            opacity={0.42 + ((byte & 15) / 15) * 0.58}
          />
        );
      })}
    </svg>
  );
}

function ReplyHash({ label, copy, value }: { label: string; copy: string; value: string }) {
  return (
    <div className="sc-reply-hash">
      <div className="sc-split">
        <span>{label}</span>
        <span className="sc-row">
          <code title={value}>{truncateId(value, 7, 7)}</code>
          <CopyButton label={copy} value={value} />
        </span>
      </div>
      <HashRibbon value={value} />
    </div>
  );
}

/** The two hashes a relay's receipt holds. There is no trace to show. */
export function ReplyHashes({ receipt }: { receipt: MppStreamReceiptEvent }) {
  return (
    <div className="sc-reply-hashes">
      <ReplyHash label="Your prompt" copy="Copy prompt hash" value={receipt.prompt_hash} />
      <ReplyHash label="The reply" copy="Copy response hash" value={receipt.response_hash} />
    </div>
  );
}

export function Trace({ receipt, relay }: { receipt: MppStreamReceiptEvent; relay: boolean }) {
  const mismatch = receipt.bait_and_switch_tampered;
  return (
    <section className="sc-record">
      <div className="sc-split">
        <h4>{relay ? "Reply hashes" : "Model trace"}</h4>
        {!relay && <span className="sc-small">{receipt.layer_hashes.length} layers</span>}
      </div>
      {relay ? (
        <ReplyHashes receipt={receipt} />
      ) : (
        <>
          <LayerTrace
            key={receipt.stream_id}
            layer={mismatch ? (receipt.tampered_layer ?? undefined) : undefined}
            count={receipt.layer_hashes.length}
            hashes={receipt.layer_hashes}
            inspect
            reveal
          />
          {mismatch && (
            <p className="sc-gold sc-row">
              <Icon name="disputedRow" />
              Test mismatch at layer {receipt.tampered_layer}, row {receipt.tampered_row}.
            </p>
          )}
        </>
      )}
    </section>
  );
}

/** What ties the signature to the trace, and what that is worth. */
export function TraceLink({ count }: { count: number }) {
  return (
    <p>
      The final voucher links the reply to these {count} layer hashes. It records what the provider
      returned.
    </p>
  );
}

/** What this receipt lets its owner do. */
export function Standing({ relay }: { relay: boolean }) {
  const { label, detail } = PROOF[relay ? "UnverifiedRelay" : "OpmlVerified"];
  return (
    <section className="sc-standing">
      <h4>{label}</h4>
      <p>{detail}</p>
    </section>
  );
}

/** The buyer's own signature on this payment, and whether the provider took it. */
export function Signature({
  accepted,
  children,
}: {
  accepted: boolean;
  children: ReactNode;
}) {
  return (
    <section className="sc-signature">
      <div className="sc-split">
        <h4>Your signature</h4>
        <span className={accepted ? "sc-row sc-small" : "sc-row sc-small sc-gold"}>
          <Icon name={accepted ? "acknowledged" : "attention"} size={16} />
          {accepted ? "Accepted by the provider" : "Not confirmed"}
        </span>
      </div>
      {children}
    </section>
  );
}

export function Technical({ open, children }: { open?: boolean; children: ReactNode }) {
  return (
    <details className="sc-disclosure sc-technical" open={open}>
      <summary>
        Technical details
        <Icon name="down" size={15} />
      </summary>
      {children}
    </details>
  );
}

/** The hashes that every receipt carries. */
export function ReceiptHashes({
  receipt,
  traceRoot,
  responseHash,
  signature,
  relay,
}: {
  receipt: MppStreamReceiptEvent;
  traceRoot: string;
  responseHash: string;
  signature?: string;
  relay: boolean;
}) {
  return (
    <>
      <Hash label="Trace root" value={traceRoot} />
      {/* A relay receipt already shows these two in full view. */}
      {!relay && <Hash label="Response hash" value={responseHash} />}
      {!relay && <Hash label="Prompt hash" value={receipt.prompt_hash} />}
      <Hash label="Weights root" value={receipt.weights_root} />
      {signature && <Hash label="Signature" value={signature} />}
    </>
  );
}
