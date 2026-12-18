import { lazy, Suspense, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { formatStroopsToXlm as xlm } from "../config/contracts";
import type { ChatController } from "../lib/useChats";
import type { MppStreamReceiptEvent } from "../types/soroban";
import { CopyButton } from "./Controls";
import { Icon, Star } from "./Icon";
import { Home } from "./chat/Home";
import { useDraftActions, type DraftActions } from "./chat/useDraftActions";
import { useChatEntrance } from "./chat/useChatEntrance";
import { ChatError, Composer } from "./chat/Composer";
import type { Navigation } from "./chat/navigation";
import "./MppStreamWorkbench.css";

const Answer = lazy(() => import("./chat/Answer"));

interface ChatProps {
  chat: ChatController;
  nav: Navigation;
  offline: boolean;
}

function Receipt({
  receipt,
  chat,
  nav,
}: {
  receipt: MppStreamReceiptEvent;
  chat: ChatController;
  nav: Navigation;
}) {
  const mismatch = receipt.bait_and_switch_tampered;
  const selected = nav.panel === "receipt" && nav.receiptStream === receipt.stream_id;
  return (
    <button
      className="sc-receipt"
      aria-expanded={selected}
      onClick={() => (selected ? nav.show(null) : nav.inspect(receipt.stream_id))}
    >
      <svg
        className="sc-ribbon"
        width="58"
        height="21"
        viewBox="0 0 74 21"
        fill="none"
        aria-hidden="true"
      >
        {Array.from({ length: 16 }, (_, n) => (
          <path
            key={n}
            d={`M${1 + n * 4.6} 18.5l3.75-15`}
            stroke={
              mismatch && Math.floor((receipt.tampered_layer ?? 0) / 3) === n
                ? "#ffb885"
                : "currentColor"
            }
            strokeWidth="1.9"
            opacity={0.49 + (0.51 * (1 + Math.cos((n + 1) * 0.68))) / 2}
          />
        ))}
      </svg>
      <strong>{receipt.stopped ? "Stopped" : "Receipt"}</strong>
      <i />
      <span>
        {receipt.turn_tokens.toLocaleString()} {receipt.turn_tokens === 1 ? "token" : "tokens"}
      </span>
      <span>{xlm(receipt.turn_amount_stroops)} XLM</span>
      <Icon name="down" size={12} className="sc-next" />
      <span className="sr-only">
        Reply {receipt.turn_index} receipt · Channel {String(chat.current.channel?.channelId)}
      </span>
    </button>
  );
}

function Assistant({ working = false }: { working?: boolean }) {
  return (
    <h3 className={`sc-assistant${working ? " is-working" : ""}`}>
      <Star size={24} />
      Starcast <span>Qwen3 30B</span>
    </h3>
  );
}

function Conversation({
  chat,
  nav,
  editor,
}: {
  chat: ChatController;
  nav: Navigation;
  editor: DraftActions;
}) {
  const { turns } = chat.current;
  const thread = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  const [showJump, setShowJump] = useState(false);
  const [menu, setMenu] = useState("");
  function jump() {
    follow.current = true;
    const el = thread.current;
    if (el) el.scrollTop = el.scrollHeight;
    setShowJump(false);
  }
  useLayoutEffect(() => {
    const el = thread.current!;
    const body = content.current!;
    // Follow a live answer until the reader scrolls back to a previous message.
    const observer = new ResizeObserver(() => {
      if (follow.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(body);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (chat.pendingPrompt) jump();
  }, [chat.pendingPrompt]);
  const { reuse } = editor;
  return (
    <div className="sc-log-frame">
      <div
        className="sc-thread"
        ref={thread}
        role="log"
        aria-label="Conversation"
        tabIndex={0}
        aria-live="off"
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 68;
          setShowJump(!follow.current);
        }}
      >
        <div className="sc-thread-content" ref={content}>
          {turns.map((turn, i) => {
            const streaming = chat.streamId === turn.streamId;
            return (
              <article
                key={turn.streamId}
                aria-label={`Turn ${i + 1}`}
                className={streaming ? "is-streaming" : undefined}
              >
                <div className="sc-user">
                  <span className="sr-only">You</span>
                  <button
                    className="sc-user-bubble"
                    dir="auto"
                    aria-expanded={menu === turn.streamId}
                    onClick={() => setMenu(menu === turn.streamId ? "" : turn.streamId)}
                    onBlur={() => setMenu("")}
                  >
                    {turn.prompt}
                  </button>
                  <div className="sc-user-tools">
                    <CopyButton value={turn.prompt} label="Copy prompt" />
                    {chat.open && (
                      <button
                        className="sc-icon-button"
                        onClick={() => reuse(turn.prompt)}
                        title="Edit as a new message"
                        aria-label="Edit as a new message"
                        disabled={chat.busy}
                      >
                        <Icon name="edit" size={15} />
                      </button>
                    )}
                  </div>
                </div>
                <Assistant working={streaming} />
                {turn.answer ? (
                  <Suspense fallback={<div className="sc-plain">{turn.answer}</div>}>
                    <Answer text={turn.answer} />
                  </Suspense>
                ) : (
                  <p className="sc-muted">
                    {streaming
                      ? "Waiting for the first token…"
                      : turn.receipt
                        ? "No text delivered."
                        : "Connection interrupted."}
                  </p>
                )}
                {turn.receipt ? (
                  <>
                    <div className="sc-answer-tools">
                      <Receipt receipt={turn.receipt} chat={chat} nav={nav} />
                      <CopyButton value={turn.answer} label="Copy answer" />
                      <button
                        className="sc-icon-button sc-desktop-only"
                        title="Hashes and vouchers"
                        aria-label="Hashes and vouchers"
                        onClick={() => nav.inspect(turn.streamId, "vouchers")}
                      >
                        <Icon name="more" size={17} />
                      </button>
                    </div>
                    {turn.receipt.bait_and_switch_tampered && (
                      <div className="sc-tamper">
                        <Icon name="disputedRow" size={18} />
                        <span>
                          Test mismatch at layer {turn.receipt.tampered_layer}, row{" "}
                          {turn.receipt.tampered_row}.
                        </span>
                        {chat.open && (
                          <button
                            className="sc-text-action"
                            disabled={chat.busy || !chat.lastTurn?.receipt}
                            onClick={() => nav.show("settle")}
                          >
                            Dispute and refund <Icon name="send" size={15} />
                          </button>
                        )}
                      </div>
                    )}
                  </>
                ) : streaming ? (
                  <div className="sc-token-count">
                    <Icon name="meter" size={16} />
                    {turn.tokens} tokens · {xlm(BigInt(turn.tokens) * chat.price)} XLM
                  </div>
                ) : (
                  <div className="sc-recovery" role="alert">
                    <strong>
                      <Icon name="attention" size={16} />
                      Final voucher withheld
                    </strong>
                    <p>
                      We couldn’t match the receipt to this answer. {turn.tokens} tokens metered.{" "}
                      {chat.open &&
                        !chat.lastTurn?.receipt &&
                        "This channel needs a valid receipt to settle."}
                    </p>
                    <div className="sc-row">
                      <button className="sc-text-action" onClick={() => nav.show("channel")}>
                        Channel details
                        <Icon name="down" className="sc-next" size={12} />
                      </button>
                      {chat.open && (
                        <button
                          className="sc-text-action"
                          disabled={chat.busy}
                          onClick={() => reuse(turn.prompt)}
                        >
                          Reuse prompt
                          <Icon name="send" size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </article>
            );
          })}
          {chat.pendingPrompt && (
            <article>
              <div className="sc-user">
                <p dir="auto">{chat.pendingPrompt}</p>
              </div>
              <Assistant working />
              <div className="sc-progress">
                <Icon name="loading" className="sc-spin" size={16} />
                {chat.status || "Connecting…"}
              </div>
            </article>
          )}
        </div>
      </div>
      {showJump && (
        <button
          onClick={jump}
          className="sc-jump"
          title="Jump to latest"
          aria-label="Jump to latest"
        >
          <Icon name="arrowDown" size={17} />
        </button>
      )}
    </div>
  );
}

function Thread({
  chat,
  nav,
  offline,
  footer,
}: ChatProps & {
  footer: RefObject<HTMLDivElement | null>;
}) {
  const editor = useDraftActions(chat);
  const { channel, settlement } = chat.current;
  const hasReceipt = !!chat.lastTurn?.receipt;
  const missing = chat.lastTurn && !hasReceipt && !chat.streamId;
  const settling = !!settlement && !chat.closed;
  return (
    <section className="sc-live">
      <h1 className="sr-only">Chat with Qwen3</h1>
      <div className="sc-chat-bar">
        <button className="sc-channel-key" onClick={() => nav.show("channel")} disabled={!channel}>
          <Icon name="channel" size={18} />
          {channel ? (
            <>
              <span>
                <span className="sc-desktop-only">Channel </span>#{String(channel.channelId)}
              </span>
              <span
                className={`sc-bar-meter${chat.remaining < chat.price || chat.current.syncPending ? " sc-gold" : ""}`}
              >
                {chat.closed
                  ? "Settled"
                  : settling
                    ? "Closing"
                    : chat.current.syncPending
                      ? "Sync pending"
                      : missing
                        ? `${chat.total} tokens metered`
                        : `${xlm(chat.remaining)} XLM left`}
              </span>
              <Icon name="down" size={13} />
            </>
          ) : (
            "Opening channel"
          )}
        </button>
        <div className="sc-row">
          {channel && !settlement && (
            <button
              className="sc-text-action sc-top-up"
              disabled={chat.busy}
              onClick={() => nav.show("topup")}
            >
              <Icon name={chat.current.syncPending ? "refresh" : "plus"} size={15} />
              {chat.current.syncPending ? "Sync balance" : "Top up"}
            </button>
          )}
          {channel &&
            (settlement ? (
              <button className="sc-button" onClick={() => nav.go("settlement")}>
                <Icon name="proof" size={16} />
                {chat.closed ? "Receipt" : "Settlement"}
              </button>
            ) : (
              <button
                className={`sc-button${chat.tampered ? " sc-danger" : ""}`}
                disabled={!hasReceipt || chat.busy}
                title={!hasReceipt ? "Complete a turn to obtain a receipt" : undefined}
                onClick={() => nav.show("settle")}
              >
                {chat.tampered ? "Dispute" : "Settle"}
              </button>
            ))}
          <button
            className="sc-icon-button sc-new"
            title="New chat"
            aria-label="Start new chat"
            disabled={chat.busy}
            onClick={nav.newChat}
          >
            <Icon name="compose" />
          </button>
        </div>
      </div>
      <Conversation chat={chat} nav={nav} editor={editor} />
      <div className="sc-chat-foot" ref={footer}>
        <div
          className={chat.busy && !chat.streamId && !chat.pendingPrompt ? "sc-status" : "sr-only"}
          role="status"
        >
          {chat.busy ? (
            chat.stopping ? (
              "Stopping and signing this turn…"
            ) : chat.pendingPrompt ? (
              <span className="sr-only">{chat.status}</span>
            ) : (
              chat.status
            )
          ) : (
            chat.lastTurn?.receipt && (
              <span className="sr-only">
                Reply {chat.current.turns.length}{" "}
                {chat.lastTurn.receipt.stopped ? "stopped" : "complete"}, {chat.lastTurn.tokens}{" "}
                tokens.
              </span>
            )
          )}
        </div>
        {settlement ? (
          <div className="sc-closed">
            <ChatError chat={chat} nav={nav} />
            <p>{chat.closed ? "This channel has settled." : "Your channel is closing."}</p>
            <button
              className="sc-primary"
              disabled={chat.busy}
              onClick={chat.closed ? nav.newChat : () => nav.go("settlement")}
            >
              {chat.closed ? "New chat" : "View settlement"}
              <Icon name="send" />
            </button>
          </div>
        ) : (
          <Composer chat={chat} nav={nav} editor={editor} offline={offline} />
        )}
      </div>
    </section>
  );
}

export function MppStreamWorkbench(props: ChatProps) {
  const { chat } = props;
  const inChat = !!(chat.current.channel || chat.pendingPrompt);
  const { depart, departure, footer } = useChatEntrance(inChat, chat);
  return (
    <>
      {(!inChat || departure) && (
        <Home
          key={chat.current.id}
          {...props}
          chat={departure?.snapshot ?? chat}
          departure={departure}
          onDepart={depart}
        />
      )}
      {inChat && <Thread key={`thread-${chat.current.id}`} {...props} footer={footer} />}
    </>
  );
}
