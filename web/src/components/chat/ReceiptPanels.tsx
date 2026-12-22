import { useState } from "react";
import { describeOnChainModel } from "../../config/models";
import type { ChatController } from "../../lib/useChats";
import type { MppSignedVoucher } from "../../types/soroban";
import { CopyButton, Fact, PanelLink, Sheet } from "../Controls";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";
import { FinalChargeBill } from "./FinalChargeBill";
import { PaymentSteps } from "./PaymentSteps";
import {
  Hash,
  ReceiptHashes,
  Signature,
  Slip,
  Standing,
  Technical,
  Ticket,
  Trace,
  TraceLink,
} from "./ReceiptParts";

interface Props {
  chat: ChatController;
  nav: Navigation;
}

function CheckSignature({ chat, voucher }: { chat: ChatController; voucher: MppSignedVoucher }) {
  if (voucher.verifiedOnChainReadonly === true)
    return (
      <div className="sc-valid" role="status">
        <svg viewBox="0 0 74 21" aria-hidden="true">
          {Array.from({ length: 16 }, (_, n) => (
            <path
              key={n}
              d={`M${1 + n * 4.6} 18.5l3.75-15`}
              style={{ animationDelay: n * 14 + "ms" }}
            />
          ))}
        </svg>
        <strong>Signature valid</strong>
        <Icon name="check" size={18} />
      </div>
    );
  if (chat.latest?.voucherSeq !== voucher.voucherSeq || !chat.open)
    return (
      <p className="sc-small">
        {voucher.verifiedOnChainReadonly === false ? "Signature invalid. " : ""}Stellar can check
        only the latest signature in an open channel.
      </p>
    );
  return (
    <>
      <button className="sc-button" disabled={chat.busy} onClick={chat.verify}>
        <Icon name={chat.busy ? "loading" : "signature"} className={chat.busy ? "sc-spin" : ""} size={17} />
        {chat.busy ? "Working…" : "Check signature"}
      </button>
      {chat.current.error && (
        <p className="sc-gold" role="alert">
          {chat.current.error}
        </p>
      )}
    </>
  );
}

export function ReplyReceipt({ chat, nav }: Props) {
  const { turns, vouchers, channel } = chat.current;
  const turn = turns.find((t) => t.streamId === nav.receiptStream);
  const r = turn?.receipt;
  if (!turn || !r || !channel) return null;
  const final = vouchers
    .slice()
    .reverse()
    .find(
      (v) =>
        v.streamId === r.stream_id &&
        v.isFinal &&
        v.cumulativeTokens === r.channel_cumulative_tokens,
    );
  const model = describeOnChainModel(channel.model, {
    unverifiedRelay: channel.unverifiedRelay,
    bedrockModelId: channel.bedrockModelId,
    region: channel.bedrockRegion,
  });
  const relay = Boolean(channel.unverifiedRelay || r.layer_hashes.length === 0);
  return (
    <Sheet title="Reply receipt" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      <Slip>
        <Ticket
          receipt={r}
          model={model.shortName}
          tokens={r.turn_tokens}
          price={chat.price}
          money={chat.money}
          reply={r.turn_index}
          signedAt={final?.signedAtMs}
          charged={!!turn.charge?.units}
        />
        <FinalChargeBill turn={turn} price={channel.price} money={chat.money} />
        <Trace receipt={r} relay={relay} />
      </Slip>
      <Standing relay={relay} />
      {final ? (
        <Signature accepted={final.verifiedByServer}>
          <p>
            Stellar can check it for free, without a transaction. This won’t judge the answer.
          </p>
          <CheckSignature chat={chat} voucher={final} />
        </Signature>
      ) : (
        <section className="sc-signature">
          <h4>Your signature</h4>
          <p>Waiting for a signed final voucher.</p>
        </section>
      )}
      <Technical>
        {!relay && <TraceLink count={r.layer_hashes.length} />}
        <dl>
          <Fact label="Channel">#{String(channel.channelId)}</Fact>
          {final && (
            <Fact label={`Final voucher #${final.voucherSeq}`}>
              {final.verifiedByServer ? "Acknowledged" : "Unconfirmed"}
            </Fact>
          )}
          <Fact label="Model slot">#{r.model_slot}</Fact>
          <ReceiptHashes
            receipt={r}
            traceRoot={final?.traceRootHex ?? r.trace_root}
            responseHash={final?.responseHashHex ?? r.response_hash}
            signature={final?.clientSigHex}
            relay={relay}
          />
        </dl>
      </Technical>
      <PanelLink icon="channel" onClick={() => nav.show("vouchers")}>
        Signed vouchers
      </PanelLink>
    </Sheet>
  );
}

function Voucher({
  v,
  chat,
  initial,
}: {
  v: MppSignedVoucher;
  chat: ChatController;
  initial: boolean;
}) {
  const [open, setOpen] = useState(initial);
  const [hashes, setHashes] = useState(false);
  const r = chat.current.turns.find((t) => t.streamId === v.streamId)?.receipt;
  return (
    <details className="sc-voucher" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span>
          <strong>#{v.voucherSeq}</strong> {v.isFinal ? "Final" : "Interim"}
        </span>
        <span>{v.cumulativeTokens}</span>
        <span>{chat.money.meter(v.cumulativeAmountStroops)}</span>
        <Icon name="down" size={14} />
      </summary>
      <div className="sc-stack">
        <div className="sc-split">
          <span>Preimage format</span>
          <span>{v.voucherVersion === 2 ? "Version 2" : "Version 1"}</span>
        </div>
        <div className="sc-split">
          <span>Host acknowledgement</span>
          {v.verifiedByServer ? (
            <span className="sc-row">
              <Icon name="acknowledged" size={15} />
              Received
            </span>
          ) : (
            <span className="sc-gold">Unconfirmed</span>
          )}
        </div>
        <div className="sc-split">
          <span>Read-only check</span>
          {v.verifiedOnChainReadonly === true ? (
            <span className="sc-mint sc-row">
              <Icon name="validSignature" size={15} />
              Signature valid
            </span>
          ) : v.verifiedOnChainReadonly === false ? (
            "Invalid"
          ) : (
            "Unchecked"
          )}
        </div>
        {v.verifiedOnChainReadonly !== true && chat.latest === v && chat.open && (
          <CheckSignature chat={chat} voucher={v} />
        )}
        <div className="sc-split">
          <CopyButton label="Copy signature" value={v.clientSigHex} showLabel />
          {v.isFinal && (
            <button
              type="button"
              className="sc-text-action"
              aria-expanded={hashes}
              onClick={() => setHashes(!hashes)}
            >
              View hashes
              <Icon name="down" className={hashes ? "" : "sc-next"} size={13} />
            </button>
          )}
        </div>
        {v.isFinal && hashes && (
          <div className="sc-hashes sc-stack">
            {r && (
              <div className="sc-caption">
                Reply {r.turn_index} ·{" "}
                {Number.isFinite(r.tok_per_sec) ? r.tok_per_sec.toFixed(1) + " tokens/s · " : ""}
                {chat.money.meter(r.turn_amount_stroops)} {chat.money.unit} for this reply
              </div>
            )}
            <dl>
              <Hash label="Trace root" value={v.traceRootHex} />
              <Hash label="Response hash" value={v.responseHashHex} />
              {r && (
                <>
                  <Fact label="Model slot">#{r.model_slot}</Fact>
                  <Hash label="Prompt hash" value={r.prompt_hash} />
                  <Hash label="Weights root" value={r.weights_root} />
                </>
              )}
            </dl>
            {r && r.layer_hashes.length > 0 && (
              <CopyButton
                label={`Copy ${r.layer_hashes.length} layer hashes`}
                value={r.layer_hashes.join("\n")}
                showLabel
              />
            )}
          </div>
        )}
      </div>
    </details>
  );
}

export function Vouchers({ chat, nav }: Props) {
  const [more, setMore] = useState(false);
  const { channel, vouchers, turns } = chat.current;
  const r = turns.find((t) => t.streamId === nav.receiptStream)?.receipt;
  const list = r ? vouchers.filter((v) => v.streamId === r.stream_id) : vouchers;
  const visible = list.slice(more ? 0 : -6).reverse();
  const charged = turns.some((t) => !!t.charge?.units);
  return (
    <Sheet title="Signed vouchers" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      {r && (
        <div className="sc-split sc-caption">
          <button className="sc-text-action sc-mint" onClick={() => nav.inspect(r.stream_id)}>
            <Icon name="send" size={14} className="sc-back" />
            Reply {r.turn_index}
          </button>
          Channel #{r.channel_id}
        </div>
      )}
      {list.length ? (
        <>
          <PaymentSteps vouchers={list} money={chat.money} from={r?.prior_channel_tokens ?? 0} charged={charged} />
          <section>
            <h3>
              {list.length} {list.length === 1 ? "signature" : "signatures"}
            </h3>
            <p>
              Your browser signs a new running total as words arrive. Each one replaces the one
              before, and the last one covers{" "}
              {chat.money.meter(list.at(-1)!.cumulativeAmountStroops)} {chat.money.unit} in total.
              {r &&
                r.prior_channel_tokens > 0 &&
                ` This reply cost ${chat.money.meter(r.turn_amount_stroops)} ${chat.money.unit}.`}
            </p>
          </section>
          <Technical open>
            <p>
              Each voucher carries an Ed25519 signature over a running total. The final one also{" "}
              {channel?.unverifiedRelay
                ? "holds the hashes of your prompt and the reply."
                : "links the answer to its model trace."}
              {charged && " A final charge counts here as the output tokens it would buy."}
            </p>
            <div className="sc-vouchers">
              <div className="sc-voucher-head">
                <span>Voucher</span>
                <span>{charged ? "Token units" : "Tokens"}</span>
                <span>Total {chat.money.unit}</span>
              </div>
              {visible.map((v, i) => (
                <Voucher key={v.voucherSeq} chat={chat} v={v} initial={i === 0} />
              ))}
              {list.length > 6 && (
                <button className="sc-text-action sc-mint" onClick={() => setMore(!more)}>
                  {more ? "Show latest six" : `Show ${list.length - 6} earlier vouchers`}
                  <Icon name="down" size={13} />
                </button>
              )}
            </div>
          </Technical>
          {r && vouchers.length > list.length && (
            <button className="sc-text-action sc-mint" onClick={() => nav.show("vouchers")}>
              See all {vouchers.length} channel vouchers
              <Icon name="send" size={15} />
            </button>
          )}
        </>
      ) : (
        <>
          <p>
            Your browser signs a running total as each reply arrives. Those signatures will show up
            here, and the last one of a reply also links it to its model trace.
          </p>
          <p>
            Stellar can check the latest signature in an open channel for free, without a
            transaction.
          </p>
        </>
      )}
      {!r && channel && (
        <div className="sc-settings-links">
          <PanelLink icon="channel" onClick={() => nav.show("channel")}>
            Payment channel
          </PanelLink>
        </div>
      )}
    </Sheet>
  );
}
