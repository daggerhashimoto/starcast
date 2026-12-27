import { lazy, memo, Suspense } from "react";
import type { ChatMessage, V2ChatHook } from "../hooks/index.js";
import { seconds, useNow } from "./clock.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { amount, number, plural, shorten } from "./format.js";
import { liveTokens } from "./LiveStrip.js";
import { needsPlainText } from "./markdownGuard.js";
import { PlainText } from "./PlainText.js";
import { Icon, Star } from "./StarcastIcon.js";
import { ThinkingBlock } from "./ThinkingBlock.js";
import { TokenRibbon } from "./TokenRibbon.js";
import { CopyButton, Encryption, Money, Notice, Spinner } from "./ui.js";

const RichText = lazy(() => import("./RichText.js"));

interface MessagesProps {
  chat: V2ChatHook;
  openReceipts: (id: string) => void;
  openVault: () => void;
  draft: (text: string) => void;
}

export function Messages({ chat, openReceipts, openVault, draft }: MessagesProps) {
  const asked = chat.selectedOffering?.offering;
  return (
    <ol className="messages" aria-label="Messages">
      {chat.messages.map((message, i) => (
        <li data-role={message.role} data-status={message.status} key={message.id}>
          {message.role === "user" ? <div className="user-text cut" dir="auto">{message.text}</div> :
            <>
              <Answer message={message} />
              {message.status === "streaming" && (
                <LiveMeter message={message} nusdPerToken={asked?.service_id === message.model ? asked.pricing_nusd.output : null} />
              )}
              {message.error && (
                <Notice>
                  {message.error.message}
                  {["insufficient_funds", "no_deposit", "module_not_approved", "session_key_not_authorized"].includes(message.error.code) &&
                    <button className="text-link" onClick={openVault}>Open vault</button>}
                  {message.error.retryable && chat.messages[i - 1]?.role === "user" && (
                    <button className="text-link" onClick={() => draft(chat.messages[i - 1]!.text)}>
                      <Icon name="again" size={14} />Edit and retry
                    </button>
                  )}
                </Notice>
              )}
              {message.receipt && (
                <button type="button" className="receipt-pill cut" onClick={() => openReceipts(message.id)}
                  aria-label={`Inspect receipt for ${amount(message.receipt.turnCostUsdc)} USDC`}>
                  <TokenRibbon done />
                  <strong><Money value={amount(message.receipt.turnCostUsdc)} /> USDC</strong>
                  <span className="receipt-summary">
                    <span>{number(Object.values(message.receipt.usage).reduce((a, b) => a + b, 0))} tokens</span>
                    <span className="mono">{shorten(message.receipt.receiptHash, 6, 4)}</span>
                  </span>
                  <Encryption active={message.encrypted} /><Icon name="down" size={13} className="next" />
                </button>
              )}
            </>
          }
        </li>
      ))}
    </ol>
  );
}

/** Tokens that one stroke of the ribbon stands for. */
const TOKENS_PER_STROKE = 4;
/** Nanodollars in a USDC. */
const NANO = 1_000_000_000;

function Elapsed({ since }: { since: number }) {
  return <>{seconds(useNow(100) - since)}</>;
}

/** What the reply comes to so far. The receipt that takes its place has the signed numbers. */
function LiveMeter({ message, nusdPerToken }: { message: ChatMessage; nusdPerToken: number | null }) {
  const tokens = liveTokens(message);
  if (tokens === 0) return <span role="status" className="inline message-note"><Spinner />Generating…</span>;
  return (
    <div className="meter" title="Estimated from the length of the reply so far. Your input is billed too.">
      <span className="sr-only" role="status">Generating…</span>
      <span className="meter-text">
        {nusdPerToken !== null &&
          <strong><Money value={((tokens * nusdPerToken) / NANO).toFixed(7)} /> <small>USDC</small></strong>}
        <span className="meter-note">≈ {plural(tokens, "token")} · <Elapsed since={message.createdAt} /></span>
      </span>
      <TokenRibbon drawn={Math.ceil(tokens / TOKENS_PER_STROKE)} />
    </div>
  );
}

const Answer = memo(function Answer({ message }: { message: ChatMessage }) {
  const { text, reasoning, status, omittedMessages } = message;
  const streaming = status === "streaming";
  const plain = <PlainText text={text} className="plain-text" />;
  return (
    <>
      <div className="answer-head">
        <Star size={19} className={streaming ? "wake" : ""} /><strong>{message.model}</strong>
        {text && !streaming && <CopyButton value={text} label="reply" />}
      </div>
      {omittedMessages > 0 && <p className="message-note">
        {plural(omittedMessages, "earlier message")} left out to fit this model’s context window.
      </p>}
      {reasoning && <ThinkingBlock text={reasoning} active={streaming && !text} tokens={message.receipt?.usage.reasoning_tokens} />}
      {text && (needsPlainText(text) ? plain : (
        <ErrorBoundary key={message.id} fallback={plain}>
          <Suspense fallback={plain}>
            <RichText text={text} streaming={streaming} fallback={plain} />
          </Suspense>
        </ErrorBoundary>
      ))}
      {status === "stopped" && <p className="message-note">Stopped. Partial replies are billed with your next message.</p>}
      {message.finishReason === "length" && <p className="message-note">This reply reached the output limit.</p>}
    </>
  );
});
