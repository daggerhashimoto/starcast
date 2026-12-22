import { useLayoutEffect, useRef, useState } from "react";
import {
  amount,
  formatHostLabel,
  formatUsdcMeter as usdc,
  hasNonDefaultContracts,
  truncateId,
  formatUsdcUnits,
} from "../../config/contracts";
import { parseDeposit } from "../../lib/mppChat";
import { removeSensitiveText } from "../../lib/mpp";
import type { ChatController } from "../../lib/useChats";
import { DismissButton, Fact, Sheet } from "../Controls";
import { Icon } from "../Icon";
import { KeyNotice, OverrideCheck, TierBadge, VaultAmount } from "./VaultPanels";

export { amount };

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
            aria-label="Deposit in test USDC"
            maxLength={18}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={!valid}
          />
          <span>test USDC</span>
        </label>
        <div className="sc-choices">
          {[1, 2, 5, 10].map((n) => (
            <button
              key={n}
              aria-pressed={proposed === BigInt(n) * 10000000n}
              onClick={() => setValue(String(n))}
            >
              {n} USDC
            </button>
          ))}
        </div>
        {!valid && (
          <p className="sc-small sc-gold" role="alert">
            Enter {chat.price ? `at least ${usdc(chat.price)} USDC` : "a positive amount"}, with up to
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
        <Fact label="Current deposit">{amount(chat.deposit)} USDC</Fact>
        <Fact label="Proposed deposit">
          <span className="sc-mint">{valid ? amount(proposed) + " USDC" : "—"}</span>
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
  const { tokens, cost } = chat.replyLimits(chat.current.settings.maxTokens, chat.deposit, {
    rate: change.current,
  });
  return (
    <Sheet title="The token rate changed" compact onClose={onClose}>
      <p>
        {chat.needsReview
          ? "The provider quoted a new rate. Nothing was deposited. Review the new maximum before sending."
          : "The provider quoted a new rate. Your vault wasn’t charged, and your message wasn’t sent."}
      </p>
      <dl>
        <Fact label="Model">
          {chat.activeModel.name} · Slot #{chat.activeModel.slot}
        </Fact>
        <Fact label="Previous rate">{usdc(change.previous)} USDC</Fact>
        <Fact label="New rate">
          <span className="sc-gold">{usdc(change.current)} USDC</span>
        </Fact>
        <Fact label={`Maximum for ${tokens} tokens`}>{usdc(cost)} USDC</Fact>
      </dl>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <button className="sc-primary" onClick={onReview}>
          {chat.needsReview ? "Review cost" : "Accept new rate"}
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

interface FirstMessageProps extends ReviewProps {
  confirm: () => void;
  retiring: boolean;
  onSwitchModel?: () => void;
}

/** Funds the vault with the first message. With a funded vault, only a custom link needs a check. */
export function VaultReview({
  chat,
  onClose,
  confirm,
  retiring,
  onSwitchModel,
}: FirstMessageProps) {
  const { vault, price, deposit } = chat;
  const [trusted, setTrusted] = useState(false);
  const { settings, draft } = chat.current;
  const { cost: cap } = chat.replyLimits(settings.maxTokens, deposit);
  const custom = chat.urlOverrides.hasUntrustedOverride || hasNonDefaultContracts(chat.config);
  return (
    <Sheet
      retiring={retiring}
      className="sc-review"
      title={vault.ready ? "Check this provider" : "Fund your vault"}
      backLabel="Edit message"
      compact
      onClose={onClose}
    >
      <MessagePreview text={chat.findings.length ? "Sensitive message hidden" : draft.trim()} />
      {!vault.ready && (
        <>
          <h3 className="sc-heading">
            Fund your Starcast Vault once to chat across all models
          </h3>
          <VaultAmount value={chat.depositInput} onChange={chat.setDeposit} />
        </>
      )}
      <dl aria-live="polite">
        <Fact label="Model">
          {chat.activeModel.name}{" "}
          {onSwitchModel && (
            <button type="button" className="sc-text-action sc-mint" onClick={onSwitchModel}>
              Switch
            </button>
          )}
        </Fact>
        <Fact label="Verification">
          <TierBadge tier={chat.isRelay ? "UnverifiedRelay" : "OpmlVerified"} />
        </Fact>
        <Fact label="Price per token">{chat.rateLabel}</Fact>
        {chat.usageRates && (
          <Fact label="Input">
            {formatUsdcUnits(chat.usageRates.input_stroops_per_1m)} USDC per 1M tokens
            {chat.usageRates.cache_write_stroops_per_1m > chat.usageRates.input_stroops_per_1m &&
              `, ${formatUsdcUnits(chat.usageRates.cache_write_stroops_per_1m)} if cached for later`}
          </Fact>
        )}
        <Fact label="Maximum for this reply">
          <span className="sc-mint">{cap ? `${usdc(cap)} USDC` : "—"}</span>
        </Fact>
        <Fact label="Payout">
          <code title={chat.payoutAddress}>{truncateId(chat.payoutAddress)}</code>
        </Fact>
      </dl>
      {cap === 0n && price > 0n && (
        <p className="sc-small sc-gold" role="alert">
          Add enough to cover at least one token.
        </p>
      )}
      <KeyNotice vault={vault} />
      {custom && <OverrideCheck chat={chat} checked={trusted} onChange={setTrusted} />}
      <div className="sc-notes">
        {chat.isRelay && (
          <div className="sc-gold">
            <Icon name="attention" size={17} />
            <span>
              <strong>UNVERIFIED_RELAY (Tier B):</strong> This relay commits to hashes only, so you
              can’t dispute its replies.
            </span>
          </div>
        )}
        <div>
          <Icon name="guard" size={17} />
          <span>The provider can read the full conversation.</span>
        </div>
        {!vault.ready && (
          <div>
            <Icon name="returned" size={17} />
            <span>
              {chat.storage.unavailable ? (
                <strong>Keep this tab open until you withdraw. Browser storage is off.</strong>
              ) : (
                "Later messages need no approval. Withdraw what you don’t use at any time."
              )}
            </span>
          </div>
        )}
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
          disabled={!chat.canSend || (custom && !trusted)}
          onClick={confirm}
        >
          {vault.ready ? "Send" : `Fund ${amount(deposit)} USDC & send`}
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}

export function FirstMessage({
  chat,
  onClose,
  confirm,
  retiring,
  onSwitchModel,
}: FirstMessageProps) {
  const [change, setChange] = useState(false);
  const [ackOverride, setAckOverride] = useState(false);
  const { settings, draft } = chat.current;
  const price = chat.price;
  const lock = amount(chat.deposit);
  const { cost: cap, tokens } = chat.replyLimits(settings.maxTokens, chat.deposit);
  const hostLabel = formatHostLabel(chat.activeWorkerUrl);
  const needsOverrideAck =
    chat.urlOverrides.hasUntrustedOverride || hasNonDefaultContracts(chat.config);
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
        <dd className="sc-mint">{cap ? usdc(cap) + " USDC" : "—"}</dd>
        <dd className="sc-caption">
          {price ? (
            <>
              <span>{`${tokens} ${tokens === 1n ? "token" : "tokens"}`}</span> × {chat.rateLabel}
              {chat.usageRates &&
                `, plus your input at ${formatUsdcUnits(chat.usageRates.input_stroops_per_1m)} USDC per 1M`}{" "}
              · Network fees extra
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
          <strong>{lock} test USDC deposit</strong>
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
          across replies. Settle to get unused USDC back.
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
        <OverrideCheck chat={chat} checked={ackOverride} onChange={setAckOverride} />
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
          Lock {lock} USDC &amp; send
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
