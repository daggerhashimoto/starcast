import { useState } from "react";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import { parseDeposit, replyCap } from "../../lib/mppChat";
import { removeSensitiveText } from "../../lib/mpp";
import type { ChatController } from "../../lib/useChats";
import { DismissButton, Fact, Sheet } from "../Controls";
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
  const valid = proposed >= chat.price;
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
            Enter at least {xlm(chat.price)} XLM, with up to 7 decimal places.
          </p>
        )}
      </div>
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
        <Fact label="Previous rate">{xlm(change.previous)} XLM</Fact>
        <Fact label="New rate">
          <span className="sc-gold">{xlm(change.current)} XLM</span>
        </Fact>
        <Fact label={`Maximum for ${limit} tokens`}>
          {xlm(replyCap(limit, change.current, chat.deposit))} XLM
        </Fact>
      </dl>
      <div className="sc-actions">
        <DismissButton className="sc-text-action">Cancel</DismissButton>
        <button className="sc-primary" onClick={onReview}>
          Review deposit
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
}: ReviewProps & { confirm: () => void; retiring: boolean }) {
  const [change, setChange] = useState(false);
  const { settings, draft } = chat.current;
  const price = chat.price;
  const lock = amount(chat.deposit);
  const cap = replyCap(settings.maxTokens, price, chat.deposit);
  if (change) return <DepositSheet nested chat={chat} onClose={() => setChange(false)} />;
  return (
    <Sheet
      retiring={retiring}
      className={lock.length > 8 ? "sc-review sc-long-deposit" : "sc-review"}
      title="First message"
      backLabel="Edit message"
      icon="channel"
      compact
      onClose={onClose}
    >
      <div className="sc-quote" dir="auto">
        {chat.findings.length ? "Sensitive message hidden" : draft.trim()}
      </div>
      <section className="sc-cap">
        <div className="sc-split">
          <h3>
            Lock <span>{lock}</span> test XLM
          </h3>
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
          When you settle, the provider gets paid for the tokens you used. The rest returns to your
          wallet.
        </p>
        <dl>
          <Fact label="Rate per token">{xlm(price)} XLM</Fact>
          <Fact label="Reply limit">{settings.maxTokens} tokens</Fact>
          <Fact label="Maximum for this reply">
            <span className="sc-mint">{xlm(cap)} XLM</span>
          </Fact>
        </dl>
        {cap === 0n && (
          <p className="sc-gold" role="alert">
            Increase your deposit to cover at least one token.
          </p>
        )}
        <div className="sc-caption">Stellar network fees are separate.</div>
      </section>
      <div className="sc-notes">
        <div>
          <Icon name="guard" size={17} />
          <span>The GPU host can read the full conversation.</span>
        </div>
        <div>
          <Icon name="chats" size={17} />
          <span>
            <strong>Keep this tab open until you settle.</strong> Reloading clears the vouchers
            needed to close the channel.
          </span>
        </div>
        {settings.fraud && (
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
        <button className="sc-primary" disabled={!chat.canSend} onClick={confirm}>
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
