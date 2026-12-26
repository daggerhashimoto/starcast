import { lazy, memo, Suspense, useState } from "react";
import { ChevronRight, ReceiptText, RotateCcw } from "lucide-react";
import type { ChatMessage, V2ChatHook } from "../hooks/index.js";
import { seconds, useNow } from "./clock.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { amount, number, plural, shorten } from "./format.js";
import { needsPlainText } from "./markdownGuard.js";
import { PlainText } from "./PlainText.js";
import { CopyButton, Encryption, Mark, Notice, Spinner } from "./ui.js";

const RichText = lazy(() => import("./RichText.js"));

interface MessagesProps {
  chat: V2ChatHook;
  openReceipts: (id: string) => void;
  openVault: () => void;
  draft: (text: string) => void;
}

export function Messages({ chat, openReceipts, openVault, draft }: MessagesProps) {
  return (
    <ol className="messages" aria-label="Messages">
      {chat.messages.map((message, i) => (
        <li data-role={message.role} data-status={message.status} key={message.id}>
          {message.role === "user" ? <div className="user-text" dir="auto">{message.text}</div> :
            <>
              <Answer message={message} />
              {message.error && (
                <Notice>
                  {message.error.message}
                  {["insufficient_funds", "no_deposit", "module_not_approved", "session_key_not_authorized"].includes(message.error.code) &&
                    <button className="text-link" onClick={openVault}>Open vault</button>}
                  {message.error.retryable && chat.messages[i - 1]?.role === "user" && (
                    <button className="text-link" onClick={() => draft(chat.messages[i - 1]!.text)}>
                      <RotateCcw size={13} />Edit and retry
                    </button>
                  )}
                </Notice>
              )}
              {message.receipt && (
                <button type="button" className="receipt-pill" onClick={() => openReceipts(message.id)}
                  aria-label={`Inspect receipt for ${amount(message.receipt.turnCostUsdc)} USDC`}>
                  <ReceiptText size={14} />
                  <strong>{amount(message.receipt.turnCostUsdc)} USDC</strong>
                  <span className="receipt-summary">
                    <span>{number(Object.values(message.receipt.usage).reduce((a, b) => a + b, 0))} tokens</span>
                    <span className="mono">{shorten(message.receipt.receiptHash, 6, 4)}</span>
                  </span>
                  <Encryption active={message.encrypted} /><ChevronRight size={13} />
                </button>
              )}
            </>
          }
        </li>
      ))}
    </ol>
  );
}

/** Counts from when the first thought came in, which is when this appears. */
function Thinking() {
  const [start] = useState(Date.now);
  return <>Thinking… <span className="mono">{seconds(useNow(100) - start)}</span></>;
}

const Answer = memo(function Answer({ message }: { message: ChatMessage }) {
  const { text, reasoning, status, omittedMessages } = message;
  const streaming = status === "streaming";
  const thinking = streaming && !text && reasoning;
  const plain = <PlainText text={text} className="plain-text" />;
  return (
    <>
      <div className="answer-head">
        <span className={streaming ? "emblem working" : "emblem"}><Mark size={17} /></span><strong>{message.model}</strong>
        {text && !streaming && <CopyButton value={text} label="reply" />}
      </div>
      {omittedMessages > 0 && <p className="message-note">
        {plural(omittedMessages, "earlier message")} left out to fit this model’s context window.
      </p>}
      {reasoning && (
        <details className="reasoning">
          <summary>
            <ChevronRight className="expand" size={14} />
            {thinking ? <Thinking /> : "Reasoning"}
            {!!message.receipt?.usage.reasoning_tokens &&
              <span className="mono">{plural(message.receipt.usage.reasoning_tokens, "token")}</span>}
          </summary>
          <PlainText text={reasoning} />
        </details>
      )}
      {text && (needsPlainText(text) ? plain : (
        <ErrorBoundary key={message.id} fallback={plain}>
          <Suspense fallback={plain}>
            <RichText text={text} streaming={streaming} fallback={plain} />
          </Suspense>
        </ErrorBoundary>
      ))}
      {streaming && !thinking && <span role="status" className="inline message-note"><Spinner />Generating…</span>}
      {status === "stopped" && <p className="message-note">Stopped. Partial replies are billed with your next message.</p>}
      {message.finishReason === "length" && <p className="message-note">This reply reached the output limit.</p>}
    </>
  );
});
