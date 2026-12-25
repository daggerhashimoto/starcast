import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import {
  amount,
  DEFAULT_OPML_WORKER_URL,
  formatHostLabel,
  formatUsdcMeter as usdc,
  hasNonDefaultContracts,
  truncateId,
} from "../../config/contracts";
import { PROOF, inputRate, priceLabel, publishedRate } from "../../config/labels";
import { formatFileMeta, type AttachmentMeta } from "../../lib/attachments";
import { parseDeposit } from "../../lib/mppChat";
import { removeSensitiveText } from "../../lib/mpp";
import type { ChatController } from "../../lib/useChats";
import { DismissButton, Fact, Sheet } from "../Controls";
import { Icon } from "../Icon";
import { AmountPlate, Assurance, Covers, TechnicalDetails } from "./Money";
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
      <AmountPlate
        value={value}
        choices={[1, 2, 5, 10]}
        chosen={proposed}
        onChange={setValue}
        field={
          <input
            inputMode="decimal"
            aria-label="Deposit in test USDC"
            maxLength={18}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            aria-invalid={!valid}
          />
        }
      >
        {valid && chat.price ? (
          <Covers
            tokens={proposed / chat.price}
            price={priceLabel(chat.price, chat.money)}
          />
        ) : valid ? (
          <p className="sc-plate-note" aria-live="polite">
            The provider must confirm the price before you can send.
          </p>
        ) : (
          <p className="sc-plate-note sc-gold" role="alert">
            Enter {chat.price ? `at least ${usdc(chat.price)} USDC` : "a positive amount"}, with up to
            7 decimal places.
          </p>
        )}
        <dl className="sc-plate-foot">
          <div>
            <dt>Current deposit</dt>
            <dd>{amount(chat.deposit)} USDC</dd>
          </div>
          <div>
            <dt>New deposit</dt>
            <dd>{valid ? amount(proposed) + " USDC" : "—"}</dd>
          </div>
        </dl>
      </AmountPlate>
      <Assurance detail="The first message locks this amount on Stellar Testnet.">
        The unused balance returns when you settle.
      </Assurance>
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
    <Sheet title="The price changed" compact onClose={onClose}>
      <p>
        {chat.needsReview
          ? "The provider quoted a new price. Nothing was deposited. Review the new maximum before sending."
          : "The provider quoted a new price. Your vault wasn’t charged, and your message wasn’t sent."}
      </p>
      <dl className="sc-change">
        <div>
          <dt>Previous price</dt>
          <dd>{priceLabel(change.previous)}</dd>
        </div>
        <Icon name="send" size={17} />
        <div>
          <dt>New price</dt>
          <dd className="is-new sc-gold">{priceLabel(change.current)}</dd>
        </div>
      </dl>
      <dl className="sc-lines">
        <Fact label="Model">{chat.activeModel.name}</Fact>
        <Fact label={`Maximum for ${tokens} tokens`}>{usdc(cost)} USDC</Fact>
      </dl>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <button className="sc-primary" onClick={onReview}>
          {chat.needsReview ? "Review cost" : "Accept new price"}
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}

function MessagePreview({
  text,
  attachments,
  hidden,
}: {
  text: string;
  attachments?: readonly AttachmentMeta[];
  hidden?: boolean;
}) {
  const content = useRef<HTMLSpanElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [clipped, setClipped] = useState(false);
  const displayText = hidden
    ? "Sensitive message hidden"
    : text || (attachments?.length ? "" : "");
  useLayoutEffect(() => {
    const el = content.current;
    if (!el) return;
    const measure = () => {
      if (!expanded) setClipped(el.scrollHeight > el.clientHeight + 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [displayText, expanded]);
  return (
    <div className="sc-message-preview">
      {!hidden && !!attachments?.length && (
        <ul className="sc-preview-files" aria-label="Attached files">
          {attachments.map((file, idx) => (
            <li key={`${file.name}-${idx}`}>
              <Icon name="file" size={14} />
              <span>{file.name}</span>
              <small>{formatFileMeta(file)}</small>
            </li>
          ))}
        </ul>
      )}
      {displayText && (
        <>
          <span ref={content} dir="auto" className={expanded ? "" : "is-clamped"}>
            {displayText}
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
        </>
      )}
    </div>
  );
}

interface FirstMessageProps extends ReviewProps {
  confirm: () => void;
  retiring: boolean;
  onSwitchModel?: () => void;
}

/** Any provider but the built-in one is the user's own choice, so who runs it and who gets paid stay in view. */
const ownProvider = (chat: ChatController) => chat.activeWorkerUrl !== DEFAULT_OPML_WORKER_URL;

/** What to know before sending. Warnings come first and stay above the button. */
function ReviewNotes({ chat, children }: { chat: ChatController; children?: ReactNode }) {
  return (
    <div className="sc-review-notes">
      {children}
      {chat.isRelay && (
        <div className="sc-gold">
          <Icon name="attention" size={17} />
          <span>
            <strong>{PROOF.UnverifiedRelay.label}.</strong> {PROOF.UnverifiedRelay.detail}
          </span>
        </div>
      )}
      {chat.current.settings.fraud && !chat.isRelay && (
        <div className="sc-gold">
          <Icon name="dispute" size={17} />
          <span>Dispute test enabled for this reply.</span>
        </div>
      )}
      <div>
        <Icon name="guard" size={17} />
        <span>The provider can read the full conversation.</span>
      </div>
    </div>
  );
}

/** A free message costs nothing, so only settings that came from a link need a check. */
export function FreeReview({ chat, onClose, confirm, retiring, onSwitchModel }: FirstMessageProps) {
  const [trusted, setTrusted] = useState(false);
  return (
    <Sheet
      retiring={retiring}
      className="sc-review"
      title="Check this provider"
      backLabel="Edit message"
      compact
      onClose={onClose}
    >
      <MessagePreview
        text={chat.current.draft.trim()}
        attachments={chat.attachments}
        hidden={chat.findings.length > 0}
      />
      <dl className="sc-lines">
        <Fact label="This reply costs">
          <strong>Nothing</strong>
        </Fact>
        {chat.webSearch && chat.webSearchInfo && (
          <Fact label="Web search">{chat.webSearchInfo.providerName}</Fact>
        )}
        <div className="sc-fact">
          <dt>
            <span className="sr-only">Model </span>
            <strong>{chat.activeModel.name}</strong>
            {onSwitchModel && (
              <button type="button" className="sc-text-action sc-mint" onClick={onSwitchModel}>
                Switch
              </button>
            )}
          </dt>
        </div>
      </dl>
      <OverrideCheck chat={chat} checked={trusted} onChange={setTrusted} before="sending" />
      <ReviewNotes chat={chat} />
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Back</DismissButton>
        <button className="sc-primary" disabled={!chat.canSend || !trusted} onClick={confirm}>
          Send
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}

/**
 * Funds the vault with the first message. With a funded vault, only a custom link needs a check, and
 * a model that was free until now.
 */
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
  const tokens = price > 0n ? deposit / price : 0n;
  const custom = chat.urlOverrides.hasUntrustedOverride || hasNonDefaultContracts(chat.config);
  return (
    <Sheet
      retiring={retiring}
      className="sc-review"
      title={custom ? "Check this provider" : vault.ready ? "Review cost" : "Fund your vault"}
      backLabel="Edit message"
      compact
      onClose={onClose}
    >
      <MessagePreview
        text={draft.trim()}
        attachments={chat.attachments}
        hidden={chat.findings.length > 0}
      />
      {!vault.ready && (
        <section className="sc-fund">
          <VaultAmount
            title="Fund your Starcast Vault once to chat across all models"
            value={chat.depositInput}
            onChange={chat.setDeposit}
          >
            {cap === 0n && price > 0n ? (
              <p className="sc-plate-note sc-gold" role="alert">
                Add enough to cover at least one token.
              </p>
            ) : tokens ? (
              <Covers tokens={tokens} price={priceLabel(price, chat.money)} />
            ) : (
              <p className="sc-plate-note" aria-live="polite">
                {price ? "Choose how much to put in." : "Waiting for a confirmed price."}
              </p>
            )}
          </VaultAmount>
          <Assurance detail="Later messages need no approval.">
            Withdraw what you don’t use at any time.
          </Assurance>
        </section>
      )}
      <dl className="sc-lines" aria-live="polite">
        <Fact label="This reply costs at most">
          <strong>{cap ? `${usdc(cap)} USDC` : "—"}</strong>
        </Fact>
        {chat.usageRates && (
          <Fact label="Input, added at the end">
            <span>
              {publishedRate(chat.usageRates.input_stroops_per_1m)} / 1M tokens
              {chat.usageRates.cache_write_stroops_per_1m > chat.usageRates.input_stroops_per_1m &&
                `, ${publishedRate(chat.usageRates.cache_write_stroops_per_1m)} if cached for later`}
            </span>
          </Fact>
        )}
        <div className="sc-fact">
          <dt>
            <span className="sr-only">Model </span>
            <strong>{chat.activeModel.name}</strong>
            {onSwitchModel && (
              <button type="button" className="sc-text-action sc-mint" onClick={onSwitchModel}>
                Switch
              </button>
            )}
          </dt>
          <dd>
            <TierBadge tier={chat.isRelay ? "UnverifiedRelay" : "OpmlVerified"} />
          </dd>
        </div>
      </dl>
      {vault.ready && cap === 0n && price > 0n && (
        <p className="sc-small sc-gold" role="alert">
          Add enough to cover at least one token.
        </p>
      )}
      <KeyNotice vault={vault} />
      {custom && <OverrideCheck chat={chat} checked={trusted} onChange={setTrusted} />}
      <ReviewNotes chat={chat}>
        {!vault.ready && chat.storage.unavailable && (
          <div className="sc-gold">
            <Icon name="attention" size={17} />
            <strong>Keep this tab open until you withdraw. Browser storage is off.</strong>
          </div>
        )}
      </ReviewNotes>
      <TechnicalDetails open={custom || ownProvider(chat)}>
        <Fact label="Provider host">
          <code>{formatHostLabel(chat.activeWorkerUrl)}</code>
        </Fact>
        <Fact label="Payout">
          <code title={chat.payoutAddress}>{truncateId(chat.payoutAddress)}</code>
        </Fact>
        <Fact label="Price">{price ? priceLabel(price, chat.money) : chat.rateLabel}</Fact>
      </TechnicalDetails>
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
      <MessagePreview
        text={draft.trim()}
        attachments={chat.attachments}
        hidden={chat.findings.length > 0}
      />
      {chat.current.context.length > 0 && (
        <p className="sc-small sc-context-info">
          This opens a separate channel. The provider will see {chat.current.context.length} earlier{" "}
          {chat.current.context.length === 1 ? "reply and its prompt" : "replies and their prompts"}
          .
        </p>
      )}
      <div className="sc-plate">
        <div className="sc-plate-in">
          <dl className="sc-most" aria-live="polite">
            <dt>Maximum for this reply</dt>
            <dd style={{ "--len": usdc(cap).length } as CSSProperties}>
              {cap ? (
                <>
                  {usdc(cap)} <small>USDC</small>
                </>
              ) : (
                "—"
              )}
            </dd>
            <dd className="sc-plate-note">
              {price ? (
                <>
                  <span>{`${tokens} ${tokens === 1n ? "token" : "tokens"}`}</span> at{" "}
                  {priceLabel(price, chat.money)}
                  {chat.usageRates &&
                    `, plus your input at ${inputRate(chat.usageRates)}`}{" "}
                  · Network fees extra
                </>
              ) : (
                "Waiting for a confirmed price."
              )}
            </dd>
          </dl>
          <div className="sc-plate-foot">
            <strong>{lock} test USDC deposit</strong>
            <button
              className="sc-text-action sc-mint"
              aria-label="Change deposit"
              onClick={() => setChange(true)}
            >
              Change
              <Icon name="down" size={13} />
            </button>
            {tokens > 0 && tokens < settings.maxTokens && (
              <p>
                This deposit covers {String(tokens)} of {settings.maxTokens} tokens.
              </p>
            )}
            {cap === 0n && price > 0n && (
              <p className="sc-gold" role="alert">
                Increase your deposit to cover at least one token.
              </p>
            )}
          </div>
        </div>
      </div>
      <Assurance detail="One deposit covers every reply in this chat.">
        Settle to get unused USDC back.
      </Assurance>
      <dl className="sc-lines">
        <div className="sc-fact">
          <dt>
            <span className="sr-only">Model </span>
            <strong>{chat.activeModel.name}</strong>
            {onSwitchModel && (
              <button type="button" className="sc-text-action sc-mint" onClick={onSwitchModel}>
                Switch
              </button>
            )}
          </dt>
          {!chat.isRelay && (
            <dd>
              <TierBadge tier="OpmlVerified" />
            </dd>
          )}
        </div>
      </dl>
      {needsOverrideAck && (
        <OverrideCheck chat={chat} checked={ackOverride} onChange={setAckOverride} />
      )}
      <ReviewNotes chat={chat}>
        <div className="sc-gold">
          <Icon name="attention" size={17} />
          <span>
            {chat.storage.unavailable ? (
              <strong>Don’t reload or close this tab before settling. Recovery is off.</strong>
            ) : (
              <>
                <strong>Settle before closing this tab.</strong> The signed payments that close this
                chat stay here.
              </>
            )}
          </span>
        </div>
      </ReviewNotes>
      <TechnicalDetails open={needsOverrideAck || chat.externalProvider || ownProvider(chat)}>
        <Fact label="Provider host">
          <code>{hostLabel}</code>
        </Fact>
        <Fact label="Payout">
          <span>{chat.externalProvider ? "External provider" : "Demo Testnet signer"}</span>
          <code title={chat.payoutAddress}>{truncateId(chat.payoutAddress)}</code>
        </Fact>
      </TechnicalDetails>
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
  const sensitiveIds = new Set(chat.sensitiveAttachmentIds);
  const sensitiveFiles = chat.attachments.filter((f) => sensitiveIds.has(f.id));
  const labels = [...new Set(chat.findings.map((f) => f.label))].join(", ");
  const fileNames = sensitiveFiles.map((f) => `“${f.name}”`).join(", ");
  const primaryLabel = chat.inHistory
    ? "New chat"
    : sensitiveFiles.length > 0 && chat.draftHasSecrets
      ? "Remove sensitive items"
      : sensitiveFiles.length > 0
        ? sensitiveFiles.length === 1
          ? "Remove file and review"
          : "Remove files and review"
        : cleaned
          ? "Remove and review"
          : "Clear draft";
  return (
    <Sheet title="Review sensitive text" compact onClose={onClose}>
      <p>
        {chat.inHistory
          ? "An earlier message appears to contain sensitive text. Start a new chat to leave that history behind."
          : sensitiveFiles.length > 0 && chat.draftHasSecrets
            ? `Your message and attached ${sensitiveFiles.length === 1 ? "file" : "files"} (${fileNames}) may contain private information.`
            : sensitiveFiles.length > 0
              ? `Attached ${sensitiveFiles.length === 1 ? "file" : "files"} ${fileNames} may contain private information.`
              : "This message may contain private information."}{" "}
        The provider can read the full chat.
      </p>
      <p className="sc-found">
        <Icon name="attention" size={18} />
        <span>
          <strong>{labels}</strong> found and hidden here
        </span>
      </p>
      {!cleaned && chat.draftHasSecrets && !chat.inHistory && (
        <p className="sc-small">
          The end of the secret is unclear. Removing it will clear this draft.
        </p>
      )}
      <details open={options} onToggle={(e) => setOptions(e.currentTarget.open)}>
        <summary>
          Other options
          <Icon name="down" size={15} />
        </summary>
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
                  if (sensitiveFiles.length > 0) chat.removeSensitiveItems();
                  else chat.edit(cleaned);
                  onClose();
                }
          }
        >
          {primaryLabel}
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
}
