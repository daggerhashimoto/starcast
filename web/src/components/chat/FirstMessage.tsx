import { useLayoutEffect, useRef, useState } from "react";
import {
  formatHostLabel,
  formatStroopsToXlm as xlm,
  hasNonDefaultContracts,
  truncateId,
} from "../../config/contracts";
import { parseDeposit, replyCap } from "../../lib/mppChat";
import { removeSensitiveText } from "../../lib/mpp";
import type { ChatController } from "../../lib/useChats";
import { DismissButton, Fact, Notice, Sheet } from "../Controls";
import { Icon } from "../Icon";

export function amount(value: bigint) {
  return xlm(value).replace(/\.?0+$/, "");
}

interface ReviewProps {
  chat: ChatController;
  onClose: () => void;
}

export function DepositSheet({ chat, onClose, nested }: ReviewProps & { nested?: boolean }) {
  const [value, setValue] = useState(chat.current.depositInput);
  const proposed = parseDeposit(value);
  const valid = proposed > 0n && proposed >= chat.price;
  return (
    <Sheet title="Change deposit" compact nested={nested} onClose={onClose}>
      <p>
        The first message locks this amount on Stellar Testnet. The unused balance returns when you
        settle.
      </p>
      <div className="sc-stack">
        <label className="sc-control">
          <input
            inputMode="decimal"
            aria-label="Deposit in test XLM"
            maxLength={18}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={!valid}
          />
          <span>test XLM</span>
        </label>
        <div className="sc-choices">
          {[1, 2, 5, 10].map((n) => (
            <button
              key={n}
              aria-pressed={proposed === BigInt(n) * 10000000n}
              onClick={() => setValue(String(n))}
            >
              {n} XLM
            </button>
          ))}
        </div>
        {!valid && (
          <p className="sc-small sc-gold" role="alert">
            Enter {chat.price ? `at least ${xlm(chat.price)} XLM` : "a positive amount"}, with up to
            7 decimal places.
          </p>
        )}
      </div>
      <p className="sc-small" aria-live="polite">
        {chat.price && valid
          ? `This covers up to ${(proposed / chat.price).toLocaleString("en-US")} tokens at ${chat.rateLabel} each.`
          : !chat.price
            ? "The provider must confirm the rate before you can send."
            : null}
      </p>
      <dl>
        <Fact label="Current deposit">{amount(chat.deposit)} XLM</Fact>
        <Fact label="Proposed deposit">
          <span className="sc-mint">{valid ? amount(proposed) + " XLM" : "—"}</span>
        </Fact>
      </dl>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <DismissButton
          className="sc-primary"
          disabled={!valid || chat.busy}
          onClick={() => chat.setDeposit(amount(proposed))}
        >
          Apply deposit
          <Icon name="send" size={16} />
        </DismissButton>
      </div>
    </Sheet>
  );
}

export function PriceReview({ chat, onClose, onReview }: ReviewProps & { onReview: () => void }) {
  const change = chat.priceChange;
  if (!change) return null;
  const limit = chat.current.settings.maxTokens;
  return (
    <Sheet title="The token rate changed" compact onClose={onClose}>
      <p>
        The provider quoted a new rate. Nothing was deposited. Review the new maximum before
        sending.
      </p>
      <dl>
        <Fact label="Model">
          {chat.activeModel.name} · Slot #{chat.activeModel.slot}
        </Fact>
        <Fact label="Previous rate">{xlm(change.previous)} XLM</Fact>
        <Fact label="New rate">
          <span className="sc-gold">{xlm(change.current)} XLM</span>
        </Fact>
        <Fact
          label={`Maximum for ${replyCap(limit, change.current, chat.deposit) / change.current} tokens`}
        >
          {xlm(replyCap(limit, change.current, chat.deposit))} XLM
        </Fact>
      </dl>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <button className="sc-primary" onClick={onReview}>
          Review cost
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}

function MessagePreview({ text }: { text: string }) {
  const content = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  useLayoutEffect(() => {
    const el = content.current!;
    const measure = () => {
      if (!expanded) setClipped(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [text, expanded]);
  return (
    <div className="sc-quote sc-message-preview">
      <span ref={content} dir="auto" className={expanded ? "" : "is-clamped"}>
        {text}
      </span>
      {clipped && (
        <button
          className="sc-text-action sc-mint"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Show less" : "Show full message"}
          <Icon name="down" size={13} />
        </button>
      )}
    </div>
  );
}

export function FirstMessage({
  chat,
  onClose,
  confirm,
  retiring,
  onSwitchModel,
}: ReviewProps & { confirm: () => void; retiring: boolean; onSwitchModel?: () => void }) {
  const [change, setChange] = useState(false);
  const [ackOverride, setAckOverride] = useState(false);
  const { settings, draft } = chat.current;
  const price = chat.price;
  const lock = amount(chat.deposit);
  const cap = replyCap(settings.maxTokens, price, chat.deposit);
  const tokens = price ? Number(cap / price) : 0;
  const hostLabel = formatHostLabel(chat.activeWorkerUrl);
  const customContracts = hasNonDefaultContracts(chat.config);
  const needsOverrideAck = chat.urlOverrides.hasUntrustedOverride || customContracts;
  const isUnilateralRelayV2 =
    chat.isRelay &&
    (chat.info?.settlement_mode === "unilateral_relay_v2" ||
      chat.info?.channel_tier === "unverified_relay");
  const isV2Voucher = chat.info?.voucher_version === 2;
  if (change) return <DepositSheet nested chat={chat} onClose={() => setChange(false)} />;
  return (
    <Sheet
      retiring={retiring}
      className={lock.length > 8 ? "sc-review sc-long-deposit" : "sc-review"}
      title="Review cost"
      backLabel="Edit message"
      compact
      onClose={onClose}
    >
      <MessagePreview text={chat.findings.length ? "Sensitive message hidden" : draft.trim()} />
      {chat.current.context.length > 0 && (
        <p className="sc-small sc-context-info">
          This opens a separate channel. The provider will see {chat.current.context.length} earlier{" "}
          {chat.current.context.length === 1 ? "reply and its prompt" : "replies and their prompts"}
          .
        </p>
      )}
      <dl className="sc-cap" aria-live="polite">
        <dt>Maximum for this reply</dt>
        <dd className="sc-mint">{cap ? xlm(cap) + " XLM" : "—"}</dd>
        <dd className="sc-caption">
          {price ? (
            <>
              <span>{`${tokens} ${tokens === 1 ? "token" : "tokens"}`}</span> × {chat.rateLabel} ·
              Network fees extra
            </>
          ) : (
            "Waiting for a confirmed rate."
          )}
        </dd>
      </dl>
      <section className="sc-chat-budget">
        <div className="sc-split sc-review-model">
          <span className="sc-small">
            {chat.isRelay
              ? `${chat.activeModel.name} · UNVERIFIED_RELAY`
              : `${chat.activeModel.name} · Slot #${chat.activeModel.slot}`}
          </span>
          {onSwitchModel && (
            <button
              type="button"
              className="sc-text-action sc-mint sc-inline-switch"
              onClick={onSwitchModel}
            >
              Switch
            </button>
          )}
        </div>
        <div className="sc-split">
          <strong>{lock} test XLM deposit</strong>
          <button
            className="sc-text-action sc-mint"
            aria-label="Change deposit"
            onClick={() => setChange(true)}
          >
            Change
            <Icon name="down" size={13} />
          </button>
        </div>
        <p>
          Provider host: <code>{hostLabel}</code>. Payout:{" "}
          <strong>
            {chat.externalProvider ? "External provider" : "Demo Testnet signer"}
          </strong>{" "}
          (<code>{truncateId(chat.payoutAddress)}</code>).
          {isV2Voucher ? " Vouchers: v2 (184B domain-separated)." : ""} This deposit is shared
          across replies. Settle to get unused XLM back.
        </p>
        {tokens > 0 && tokens < settings.maxTokens && (
          <p className="sc-caption">
            This deposit covers {tokens} of {settings.maxTokens} tokens.
          </p>
        )}
        {cap === 0n && price > 0n && (
          <p className="sc-gold" role="alert">
            Increase your deposit to cover at least one token.
          </p>
        )}
      </section>
      {needsOverrideAck && (
        <Notice warning>
          <p>
            <strong>Custom endpoint or contract override active.</strong> Verify before depositing:
            host <code>{hostLabel}</code>
            {customContracts && (
              <>
                {" "}
                · channel <code>{truncateId(chat.config.mppChannelId)}</code> · judge{" "}
                <code>{truncateId(chat.config.opmlJudgeId)}</code>
              </>
            )}
            .
          </p>
          <label className="sc-row sc-small">
            <input
              type="checkbox"
              checked={ackOverride}
              onChange={(e) => setAckOverride(e.target.checked)}
            />
            <span>I trust this custom provider and contract configuration</span>
          </label>
        </Notice>
      )}
      <div className="sc-notes">
        {chat.isRelay && (
          <div className="sc-gold">
            <Icon name="attention" size={17} />
            <span>
              <strong>UNVERIFIED_RELAY (Tier B):</strong> Closed-weight relay with SHA-256
              commitments only. OPML fraud disputes are unavailable on this provider.
              {isUnilateralRelayV2
                ? " Opens an UnverifiedRelay channel (open_relay_channel) with unilateral relay settlement."
                : ""}
            </span>
          </div>
        )}
        <div>
          <Icon name="guard" size={17} />
          <span>The GPU host can read the full conversation.</span>
        </div>
        <div>
          <Icon name="chats" size={17} />
          <span>
            {chat.storage.unavailable ? (
              <strong>Don’t reload or close this tab before settling. Recovery is off.</strong>
            ) : (
              <>
                <strong>Settle before closing this tab.</strong> Your vouchers stay here.
              </>
            )}
          </span>
        </div>
        {settings.fraud && !chat.isRelay && (
          <div className="sc-gold">
            <Icon name="dispute" size={17} />
            Dispute test enabled for this reply.
          </div>
        )}
      </div>
      <div className="sc-actions">
        <span className="sc-desktop-only sc-row sc-small">
          <i className="sc-led" />
          Stellar Testnet
        </span>
        <DismissButton className="sc-phone-only sc-text-action">Back</DismissButton>
        <button
          className="sc-primary"
          disabled={!chat.canSend || (needsOverrideAck && !ackOverride)}
          onClick={confirm}
        >
          Lock {lock} XLM &amp; send
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}

export function SensitiveReview({ chat, onClose, newChat }: ReviewProps & { newChat: () => void }) {
  const [options, setOptions] = useState(false);
  const cleaned = removeSensitiveText(chat.current.draft);
  const labels = [...new Set(chat.findings.map((f) => f.label))].join(", ");
  return (
    <Sheet title="Review sensitive text" compact onClose={onClose}>
      <p>
        {chat.inHistory
          ? "An earlier message appears to contain sensitive text. Start a new chat to leave that history behind."
          : "This message may contain private information."}{" "}
        The GPU host can read the full chat.
      </p>
      <div className="sc-quote sc-mono">[{labels} hidden]</div>
      {!cleaned && !chat.inHistory && (
        <p className="sc-small">
          The end of the secret is unclear. Removing it will clear this draft.
        </p>
      )}
      <details open={options} onToggle={(e) => setOptions(e.currentTarget.open)}>
        <summary>Other options</summary>
        <p>
          Only continue if you have reviewed the full conversation and intend to share it with the
          provider.
        </p>
        <button
          className="sc-button sc-danger"
          onClick={() => {
            chat.setOverride(true);
            onClose();
          }}
        >
          Allow sensitive text for this message
        </button>
      </details>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <button
          className="sc-primary"
          onClick={
            chat.inHistory
              ? newChat
              : () => {
                  chat.edit(cleaned);
                  onClose();
                }
          }
        >
          {chat.inHistory ? "New chat" : cleaned ? "Remove and review" : "Clear draft"}
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}
