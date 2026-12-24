import { useState } from "react";
import { formatStroopsToXlm as xlm, truncateId } from "../../config/contracts";
import { describeOnChainModel } from "../../config/models";
import type { ChatController } from "../../lib/useChats";
import type { MppSignedVoucher } from "../../types/soroban";
import { CopyButton, Fact, PanelLink, Sheet } from "../Controls";
import { Icon } from "../Icon";
import { LayerTrace } from "./LayerTrace";
import type { Navigation } from "./navigation";

interface Props {
  chat: ChatController;
  nav: Navigation;
}

function CheckSignature({ chat, voucher }: { chat: ChatController; voucher: MppSignedVoucher }) {
  if (voucher.verifiedOnChainReadonly === true)
    return (
      <div className="sc-success sc-row" role="status">
        <Icon name="validSignature" />
        Signature valid
      </div>
    );
  if (chat.latest?.voucherSeq !== voucher.voucherSeq || !chat.open)
    return (
      <p className="sc-small">
        {voucher.verifiedOnChainReadonly === false ? "Signature invalid. " : ""}Only the latest
        voucher in an open channel can be checked.
      </p>
    );
  return (
    <>
      <button className="sc-button" disabled={chat.busy} onClick={chat.verify}>
        <Icon name="audit" size={17} />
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

function Hash({ label, value }: { label: string; value: string }) {
  return (
    <Fact label={label}>
      <span title={value}>{truncateId(value, 7, 7)}</span>
      <CopyButton label={"Copy " + label.toLowerCase()} value={value} />
    </Fact>
  );
}

export function ReplyReceipt({ chat, nav }: Props) {
  const { turns, vouchers, channel } = chat.current;
  const turn = turns.find((t) => t.streamId === nav.receiptStream);
  const r = turn?.receipt;
  if (!r) return null;
  if (!channel) {
    if (!r.free_tier && !turn?.freeTier) return null;
    const modeLabel =
      (r.free_tier_mode ?? turn?.freeTierMode) === "wallet" ? "Free · Wallet" : "Free · Guest";
    return (
      <Sheet title="Reply receipt" className="sc-reply" icon="spark" onClose={() => nav.show(null)}>
        <div className="sc-split sc-caption">
          <span>
            {modeLabel} <span className="sc-sep">/</span> Reply {r.turn_index}
          </span>
          {turn?.modelLabel ?? r.model_id ?? chat.activeModel.shortName} · UNVERIFIED_RELAY
        </div>
        <div className="sc-ticket">
          <h3>
            0 <small>XLM · Free</small>
          </h3>
          <p>
            {r.turn_tokens} tokens · {r.tok_per_sec.toFixed(1)} tok/s
            {r.stopped ? " · Stopped" : ""}
          </p>
        </div>
        <section className="sc-track">
          <div className="sc-split">
            <strong>Relay commitment</strong>
            <span className="sc-small">UNVERIFIED_RELAY</span>
          </div>
          <p>
            Tier B free-tier relay. No Stellar deposit or vouchers were used for this turn; SHA-256
            prompt and response hashes verify the delivered output.
          </p>
        </section>
        <dl>
          <Hash label="Response hash" value={r.response_hash} />
          <Hash label="Prompt hash" value={r.prompt_hash} />
          <Hash label="Trace root" value={r.trace_root} />
        </dl>
      </Sheet>
    );
  }
  const final = vouchers
    .slice()
    .reverse()
    .find(
      (v) =>
        v.streamId === r.stream_id &&
        v.isFinal &&
        v.cumulativeTokens === r.channel_cumulative_tokens,
    );
  const modelDesc = describeOnChainModel(channel.model, {
    unverifiedRelay: channel.unverifiedRelay,
    bedrockModelId: channel.bedrockModelId,
    region: channel.bedrockRegion,
  });
  const isRelay = Boolean(channel.unverifiedRelay || r.layer_hashes.length === 0);
  return (
    <Sheet title="Reply receipt" className="sc-reply" icon="voucher" onClose={() => nav.show(null)}>
      <div className="sc-split sc-caption">
        <span>
          Channel #{String(channel.channelId)} <span className="sc-sep">/</span> Reply{" "}
          {r.turn_index}
        </span>
        {isRelay ? `${modelDesc.shortName} · UNVERIFIED_RELAY` : `${modelDesc.shortName} · Slot #${r.model_slot}`}
      </div>
      <div className="sc-ticket">
        <h3>
          {xlm(r.turn_amount_stroops)} <small>XLM</small>
        </h3>
        <p>
          {r.turn_tokens} tokens at {xlm(chat.price)} XLM each{r.stopped ? " · Stopped" : ""}
        </p>
      </div>
      <section className="sc-track">
        {isRelay ? (
          <>
            <div className="sc-split">
              <strong>Relay commitment</strong>
              <span className="sc-small">UNVERIFIED_RELAY</span>
            </div>
            <p>
              Tier B closed-weight relay. The final voucher commits SHA-256 prompt and response
              hashes only (no OPML layer trace).
            </p>
          </>
        ) : (
          <>
            <div className="sc-split">
              <strong>Model trace</strong>
              <span className="sc-small">{r.layer_hashes.length} layers</span>
            </div>
            <LayerTrace
              layer={r.bait_and_switch_tampered ? (r.tampered_layer ?? undefined) : undefined}
              count={r.layer_hashes.length}
            />
            <p>
              The final voucher links the reply to these {r.layer_hashes.length} layer hashes. It
              records what the provider returned.
            </p>
            {r.bait_and_switch_tampered && (
              <p className="sc-gold sc-row">
                <Icon name="disputedRow" />
                Test mismatch at layer {r.tampered_layer}, row {r.tampered_row}.
              </p>
            )}
          </>
        )}
      </section>
      <section className="sc-verify">
        {final ? (
          <>
            <div className="sc-split">
              <strong className="sc-row">
                <Icon name="signature" size={17} />
                Final voucher #{final.voucherSeq}
              </strong>
              <span className={final.verifiedByServer ? "sc-mint" : "sc-gold"}>
                {final.verifiedByServer ? "Acknowledged" : "Unconfirmed"}
              </span>
            </div>
            <p>
              Check the signature with a read-only Stellar simulation. This won’t judge the answer.
            </p>
            <CheckSignature chat={chat} voucher={final} />
          </>
        ) : (
          <p>Waiting for a signed final voucher.</p>
        )}
      </section>
      <PanelLink icon="channel" onClick={() => nav.show("vouchers")}>
        Hashes and vouchers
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
        <span>{xlm(v.cumulativeAmountStroops)}</span>
        <Icon name="down" size={14} />
      </summary>
      <div className="sc-stack">
        <div className="sc-split">
          <span>Preimage format</span>
          <span>{v.voucherVersion === 2 ? "v2 · 184B (BTSR_MPP_VOUCH_2)" : "v1 · 120B"}</span>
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
                {xlm(r.turn_amount_stroops)} XLM for this reply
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
  return (
    <Sheet title="Signed vouchers" icon="voucher" onClose={() => nav.show(null)}>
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
          <div className="sc-stack">
            <h3 className="sc-heading">
              {list.length} {list.length === 1 ? "signature" : "signatures"}
            </h3>
            <p>
              Each voucher includes the previous tokens. The last one covers{" "}
              {xlm(list.at(-1)!.cumulativeAmountStroops)} XLM in total.
              {r &&
                r.prior_channel_tokens > 0 &&
                ` This reply cost ${xlm(r.turn_amount_stroops)} XLM.`}
            </p>
          </div>
          <div className="sc-vouchers">
            <div className="sc-voucher-head">
              <span>Voucher</span>
              <span>Tokens</span>
              <span>Total XLM</span>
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
            Vouchers appear as tokens arrive. Each Ed25519 signature records a running total. The
            final one also links the answer to its model trace.
          </p>
          <p>
            Only the latest voucher in an open channel can be checked with a read-only Stellar
            simulation.
          </p>
        </>
      )}
      {!r && (
        <div className="sc-settings-links">
          {channel && (
            <PanelLink icon="channel" onClick={() => nav.show("channel")}>
              Payment channel
            </PanelLink>
          )}
          {!chat.current.settlement && (
            <PanelLink
              icon="tune"
              detail={`Every ${chat.current.settings.cadence} tokens`}
              onClick={() => nav.show("settings")}
            >
              Voucher settings
            </PanelLink>
          )}
        </div>
      )}
    </Sheet>
  );
}
