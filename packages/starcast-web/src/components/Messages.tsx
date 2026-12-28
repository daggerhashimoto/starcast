import { lazy, memo, Suspense } from "react";
import type { ChatMessage, V2ChatHook } from "../hooks/index.js";
import type { WebSource } from "../lib/web_search.js";
import { seconds, useNow } from "./clock.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { FileChips } from "./Attachments.js";
import { amount, number, plural } from "./format.js";
import { needsPlainText } from "./markdownGuard.js";
import { PlainText } from "./PlainText.js";
import { Sources } from "./Sources.js";
import { Icon, Star } from "./StarcastIcon.js";
import { ThinkingBlock } from "./ThinkingBlock.js";
import { CopyButton, Money, Notice, RelayBadge, Seal, Spinner } from "./ui.js";
import { SearchActivity } from "./WebSearch.js";

const NO_SOURCES: WebSource[] = [];
const RichText = lazy(() => import("./RichText.js"));

interface MessagesProps {
  chat: V2ChatHook;
  openReceipts: (id: string) => void;
  openVault: () => void;
  /** Puts a message back into the message box. */
  draft: (message: ChatMessage) => void;
}

export function Messages({ chat, openReceipts, openVault, draft }: MessagesProps) {
  const asked = chat.selectedOffering?.offering;
  return (
    <ol className="messages" aria-label="Messages">
      {chat.messages.map((message, i) => (
        <li data-role={message.role} data-status={message.status} key={message.id}>
          {message.role === "user" ? (
            <>
              {message.text && <CopyButton value={message.text} label="message" />}
              <div className="user-turn">
                {message.attachments && <ul className="file-chips" aria-label="Attached files"><FileChips files={message.attachments} /></ul>}
                {message.text && <div className="user-text" dir="auto">{message.text}</div>}
              </div>
            </>
          ) :
            <>
              <Answer message={message} />
              {message.status === "streaming" && (message.search ? <SearchActivity progress={message.search} /> :
                <LiveMeter message={message} nusdPerToken={asked?.service_id === message.model ? asked.pricing_nusd.output : null} />
              )}
              {message.error && (
                <Notice>
                  {message.error.message}
                  {["insufficient_funds", "no_deposit", "module_not_approved", "session_key_not_authorized"].includes(message.error.code) &&
                    <button className="text-link" onClick={openVault}>Open vault</button>}
                  {message.error.retryable && chat.messages[i - 1]?.role === "user" && (
                    <button className="text-link" onClick={() => draft(chat.messages[i - 1]!)}>
                      <Icon name="again" size={14} />Edit and retry
                    </button>
                  )}
                </Notice>
              )}
              {message.status !== "streaming" && (message.text || message.relay || message.receipt) && (
                <div className="answer-foot">
                  {message.text && <CopyButton value={message.text} label="reply" />}
                  {message.relay && <RelayPill message={message} openReceipts={openReceipts} />}
                  {message.receipt && (
                    <button type="button" className="receipt-pill" onClick={() => openReceipts(message.id)} title="Open the signed receipt">
                      <Seal encrypted={message.encrypted} />
                      <span className="sr-only">Inspect receipt for</span>
                      <span><Money value={amount(message.receipt.turnCostUsdc)} /> USDC</span>
                      <span>{plural(Object.values(message.receipt.usage).reduce((a, b) => a + b, 0), "token")}</span>
                      <Icon name="down" size={12} className="receipt-arrow" />
                    </button>
                  )}
                </div>
              )}
            </>
          }
        </li>
      ))}
    </ol>
  );
}

/** In the place of a receipt. Nothing was paid, and the relay signs nothing. */
function RelayPill({ message: { id, relay, sources }, openReceipts }: { message: ChatMessage; openReceipts: (id: string) => void }) {
  if (!relay?.responseHash) return <RelayBadge />;
  return (
    <button type="button" className="receipt-pill relay-pill" onClick={() => openReceipts(id)}>
      <span className="sr-only">Inspect free reply</span>
      <RelayBadge />
      <span>{plural(relay.tokens, "token")}</span>
      {relay.tokensPerSec !== null && <span className="relay-speed">{number(Math.round(relay.tokensPerSec))} tok/s</span>}
      {sources && <span>{plural(sources.length, "source")}</span>}
    </button>
  );
}

/** About right for English and code. The receipt has the exact count. */
const CHARS_PER_TOKEN = 4;
/** Nanodollars in a USDC. */
const NANO = 1_000_000_000;

function Elapsed({ since }: { since: number }) {
  return <>{seconds(useNow(100) - since)}</>;
}

/** What the reply comes to so far. The receipt that takes its place has the signed numbers. */
function LiveMeter({ message, nusdPerToken }: { message: ChatMessage; nusdPerToken: number | null }) {
  const tokens = message.relay?.tokens ?? Math.round((message.text.length + message.reasoning.length) / CHARS_PER_TOKEN);
  if (tokens === 0) return <span role="status" className="inline message-note"><Spinner />Generating…</span>;
  return (
    <div className="meter" title={message.relay ? "Free" : "Estimated from the length of the reply so far. Your input is billed too."}>
      <span className="dot busy" />
      <span className="sr-only" role="status">Generating…</span>
      {nusdPerToken !== null && <span><Money value={((tokens * nusdPerToken) / NANO).toFixed(7)} /> USDC</span>}
      <span>{message.relay ? "" : "≈ "}{plural(tokens, "token")}</span>
      <span><Elapsed since={message.createdAt} /></span>
    </div>
  );
}

const Answer = memo(function Answer({ message }: { message: ChatMessage }) {
  const { text, reasoning, status, omittedMessages, withheldMessages, sources = NO_SOURCES } = message;
  const streaming = status === "streaming";
  const plain = <PlainText text={text} className="plain-text" />;
  return (
    <>
      <p className="answer-head">
        {message.relay ? <Icon name="relay" size={17} className="warning" /> :
          message.encrypted ? <Star size={18} /> : <Icon name="exposed" size={17} className="warning" />}
        {message.model}
      </p>
      {omittedMessages > 0 && <p className="message-note">
        {plural(omittedMessages, "earlier message")} left out to fit this model’s context window.
      </p>}
      {!!withheldMessages && <p className="message-note">
        {plural(withheldMessages, "end-to-end encrypted message")} of this chat stayed out{message.relay ? " of the relay." : ". This seller is not encrypted."}
      </p>}
      {reasoning && <ThinkingBlock text={reasoning} active={streaming && !text} tokens={message.receipt?.usage.reasoning_tokens} />}
      {text && (needsPlainText(text) ? plain : (
        <ErrorBoundary key={message.id} fallback={plain}>
          <Suspense fallback={plain}>
            <RichText text={text} streaming={streaming} sources={sources} fallback={plain} />
          </Suspense>
        </ErrorBoundary>
      ))}
      <Sources sources={sources} />
      {status === "stopped" && <p className="message-note">
        {message.relay ? "Stopped. Nothing is billed." : "Stopped. Partial replies are billed with your next message."}
      </p>}
      {message.finishReason === "length" && <p className="message-note">This reply reached the output limit.</p>}
    </>
  );
});
