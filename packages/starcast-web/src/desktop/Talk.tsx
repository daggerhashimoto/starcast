import { memo, useLayoutEffect, useRef } from "react";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { amount, plural } from "../components/format.js";
import { needsPlainText } from "../components/markdownGuard.js";
import { PlainText } from "../components/PlainText.js";
import RichText from "../components/RichText.js";
import { ThinkingBlock } from "../components/ThinkingBlock.js";
import { CopyButton } from "../components/ui.js";
import type { ChatMessage } from "../lib/chat.js";
import type { WebSource } from "../lib/web_search.js";
import { Ic } from "./icons.js";
import { modelName } from "./models.js";
import { type Remedy, replyProblem } from "./words.js";

/** Sellers do not search the web, so a reply cites nothing. */
const NO_SOURCES: readonly WebSource[] = [];

interface TalkProps {
  chatId: string;
  messages: ChatMessage[];
  /** The last reply can be asked for again. */
  canRetry: boolean;
  onRetry: (text: string) => void;
  onReceipt: (messageId: string) => void;
  onRemedy: (remedy: Remedy) => void;
}

export const Talk = memo(function Talk({ chatId, messages, canRetry, onRetry, onReceipt, onRemedy }: TalkProps) {
  const scroller = useFollowing(chatId, messages.length);
  return (
    <div className="scroll" ref={scroller}>
      <ol className="column talk" aria-label="Messages">
        {messages.map((message, i) => {
          const question = messages[i - 1];
          return message.role === "user" ? (
            <li className="me text" data-role="user" dir="auto" key={message.id}>{message.text}</li>
          ) : (
            <Reply key={message.id} message={message} onReceipt={onReceipt} onRemedy={onRemedy} onRetry={onRetry}
              question={canRetry && i === messages.length - 1 && question?.role === "user" ? question.text : null} />
          );
        })}
      </ol>
    </div>
  );
});

interface ReplyProps extends Pick<TalkProps, "onRetry" | "onReceipt" | "onRemedy"> {
  message: ChatMessage;
  /** What it answers, if that may be sent again. */
  question: string | null;
}

const Reply = memo(function Reply({ message, question, onRetry, onReceipt, onRemedy }: ReplyProps) {
  const { text, reasoning, status, receipt, error, omittedMessages, withheldMessages } = message;
  const isStreaming = status === "streaming";
  const isPlain = needsPlainText(text);
  const plain = isPlain ? <PlainText text={text} className="plain-text" /> : <Paragraphs text={text} />;
  const problem = error && replyProblem(error);
  return (
    <li className="reply" data-role="assistant" data-turn={message.id} tabIndex={-1} data-status={status} aria-busy={isStreaming}>
      {omittedMessages > 0 && <p className="aside">{plural(omittedMessages, "earlier message")} left out to fit this model.</p>}
      {!!withheldMessages && <p className="aside">{plural(withheldMessages, "earlier message")} left out of this reply.</p>}
      {reasoning && <ThinkingBlock text={reasoning} active={isStreaming && !text} tokens={receipt?.usage.reasoning_tokens} />}
      {isStreaming && !text && !reasoning && <p className="aside" role="status">Waiting for {modelName(message.model)}…</p>}
      {text && (
        <div className="text">
          {isPlain ? plain : (
            <ErrorBoundary fallback={plain}>
              <RichText text={text} streaming={isStreaming} sources={NO_SOURCES} fallback={plain} />
            </ErrorBoundary>
          )}
        </div>
      )}
      {status === "stopped" && <p className="aside">Stopped. The seller can still charge for tokens already generated.</p>}
      {message.finishReason === "length" && <p className="aside">The reply reached the token limit.</p>}
      {problem && (
        <div className="problem" role="alert">
          <p>{problem.text}</p>
          {error.retryable && question !== null && (
            <button type="button" className="btn" onClick={() => onRetry(question)}>Edit and Send Again</button>
          )}
          {problem.remedy && (
            <button type="button" className="btn" onClick={() => onRemedy(problem.remedy!.does)}>{problem.remedy.label}</button>
          )}
        </div>
      )}
      {!isStreaming && (text || receipt) && (
        <div className="meta">
          {text && <CopyButton value={text} label="reply" text />}
          {receipt && (
            <button type="button" className="num" title="Details of this payment" onClick={() => onReceipt(message.id)}>
              <Ic name="receipt" size={13} />{amount(receipt.turnCostUsdc)} USDC
            </button>
          )}
        </div>
      )}
    </li>
  );
});

/** What shows for the moment until the Markdown is read. Spaced like it, so that nothing jumps. */
function Paragraphs({ text }: { text: string }) {
  return <div className="markdown">{text.trim().split(/\n{2,}/, 500).map((part, i) => <p className="plain-text" dir="auto" key={i}>{part}</p>)}</div>;
}

/** Stays at the end while a reply grows, unless the user has scrolled away from it. */
function useFollowing(chatId: string, count: number) {
  const scroller = useRef<HTMLDivElement>(null);
  const isFollowing = useRef(true);
  const toEnd = () => {
    // A final resize can arrive after closing the conversation has cleared the ref.
    const element = scroller.current;
    if (element) element.scrollTop = element.scrollHeight;
  };
  useLayoutEffect(() => {
    isFollowing.current = true;
    toEnd();
  }, [chatId, count]);
  useLayoutEffect(() => {
    const element = scroller.current!;
    const onScroll = () => {
      isFollowing.current = element.scrollHeight - element.scrollTop - element.clientHeight < 40;
    };
    const sizes = new ResizeObserver(() => {
      if (isFollowing.current) toEnd();
    });
    sizes.observe(element);
    sizes.observe(element.firstElementChild!);
    element.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      sizes.disconnect();
      element.removeEventListener("scroll", onScroll);
    };
  }, []);
  return scroller;
}
