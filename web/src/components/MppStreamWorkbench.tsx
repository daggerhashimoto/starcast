import {
  lazy,
  memo,
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import { amount, formatUsdcMeter as usdc } from "../config/contracts";
import { chatCost, chatTitle, type ChatController } from "../lib/useChats";
import type { ChatTurn } from "../lib/mppChat";
import { CopyButton } from "./Controls";
import { Icon, Star } from "./Icon";
import { Home } from "./chat/Home";
import ThinkingBlock from "./chat/ThinkingBlock";
import { useDraftActions, type DraftActions } from "./chat/useDraftActions";
import type { useChatEntrance } from "./chat/useChatEntrance";
import { ChatError, Composer } from "./chat/Composer";
import { ReplyActions } from "./chat/ReplyActions";
import { useSearchJump } from "./chat/search";
import { chatTier, TierBadge, VaultPill } from "./chat/VaultPanels";
import type { Navigation } from "./chat/navigation";
import "./MppStreamWorkbench.css";

const PlainAnswer = memo(function PlainAnswer({ text }: { text: string }) {
  return <div className="sc-plain">{text}</div>;
});

// A failed Markdown download must not unmount an active payment channel.
const Answer = lazy(() => import("./chat/Answer").catch(() => ({ default: PlainAnswer })));

interface ChatProps {
  chat: ChatController;
  nav: Navigation;
  offline: boolean;
  networkMatch: boolean;
}

function TurnMeter({ turn, chat, nav }: { turn: ChatTurn; chat: ChatController; nav: Navigation }) {
  const { receipt, tokens, payment } = turn;
  const reply = chat.current.turns.indexOf(turn) + 1;
  const [wasLive] = useState(!receipt);
  const mismatch = receipt?.bait_and_switch_tampered;
  const selected = nav.panel === "receipt" && nav.receiptStream === turn.streamId;
  return (
    <button
      className={receipt ? "sc-receipt" + (wasLive ? " is-signed" : "") : "sc-token-count"}
      disabled={!receipt}
      aria-expanded={receipt ? selected : undefined}
      onClick={() => (selected ? nav.show(null) : nav.inspect(turn.streamId))}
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
            style={{ animationDelay: n * (receipt ? 12 : -72) + "ms" }}
            d={`M${1 + n * 4.6} 18.5l3.75-15`}
            stroke={
              mismatch &&
              Math.min(
                15,
                Math.floor(
                  ((receipt.tampered_layer ?? 0) * 16) / Math.max(1, receipt.layer_hashes.length),
                ),
              ) === n
                ? "#ffb885"
                : "currentColor"
            }
            strokeWidth="1.9"
            opacity={0.49 + (0.51 * (1 + Math.cos((n + 1) * 0.68))) / 2}
          />
        ))}
      </svg>
      {receipt?.stopped && <strong>Stopped</strong>}
      <span>
        {tokens.toLocaleString()} {tokens === 1 ? "token" : "tokens"}
      </span>
      <span className="sc-turn-cost">
        {chat.money.meter(
          receipt?.turn_amount_stroops ?? BigInt(tokens) * (payment?.price ?? chat.price),
        )}{" "}
        {chat.money.unit}
      </span>
      {receipt && (
        <>
          <Icon name="down" size={12} className="sc-next" />
          <span className="sr-only">
            {payment
              ? `Reply ${reply} receipt · Vault ${payment.vaultId}`
              : `Reply ${receipt.turn_index} receipt · Channel ${chat.current.channel?.channelId}`}
          </span>
        </>
      )}
    </button>
  );
}

function Balance({ value, format = usdc }: { value: bigint; format?: (units: bigint) => string }) {
  const digits = format(value);
  return (
    <span className="sc-balance">
      {Array.from(digits, (digit, index) => (
        <span key={`${digits.length - index}-${digit}`}>{digit}</span>
      ))}
    </span>
  );
}

function Assistant({ working = false, modelLabel }: { working?: boolean; modelLabel: string }) {
  return (
    <h2
      className={`sc-assistant${working ? " is-working" : ""}`}
      aria-label={`Starcast · ${modelLabel}`}
      title={modelLabel}
    >
      <Star size={24} />
      <span>Starcast</span> <span className="sr-only">{modelLabel}</span>
    </h2>
  );
}

function RepeatNote({
  action,
  previous,
}: {
  action: NonNullable<ChatTurn["action"]>;
  previous: number;
}) {
  const regenerate = action === "regenerate";
  return (
    <div className="sc-action-note">
      <Icon name={regenerate ? "again" : "onward"} size={15} />
      {regenerate ? "New version of reply" : "Continued from reply"} {previous}
    </div>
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
  const { turns, context, source, uid } = chat.current;
  const { readingPositions } = chat;
  const thread = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const follow = useRef(!readingPositions.current.has(uid));
  const lastAutoScroll = useRef(-1);
  const [showJump, setShowJump] = useState(false);
  const [menu, setMenu] = useState("");
  function jump() {
    readingPositions.current.delete(uid);
    follow.current = true;
    const el = thread.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
      lastAutoScroll.current = el.scrollTop;
    }
    setShowJump(false);
  }
  useLayoutEffect(() => {
    const el = thread.current!;
    const body = content.current!;
    const offset = readingPositions.current.get(uid);
    if (offset !== undefined) {
      el.scrollTop = offset;
      setShowJump(el.scrollHeight - el.scrollTop - el.clientHeight >= 68);
    }
    // Follow a live answer until the reader scrolls back to a previous message.
    const observer = new ResizeObserver(() => {
      if (!follow.current) return;
      el.scrollTop = el.scrollHeight;
      lastAutoScroll.current = el.scrollTop;
    });
    observer.observe(body);
    observer.observe(el);
    return () => observer.disconnect();
  }, [readingPositions, uid]);
  useLayoutEffect(() => {
    if (chat.pendingPrompt) jump();
  }, [chat.pendingPrompt]);
  const { reuse } = editor;
  useSearchJump(nav.match, thread, follow);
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
          // A scroll event from the previous token can arrive after the next
          // paragraph has grown. It isn't a request to stop following.
          if (follow.current && Math.abs(el.scrollTop - lastAutoScroll.current) < 1) return;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 68;
          lastAutoScroll.current = -1;
          if (follow.current) readingPositions.current.delete(uid);
          else readingPositions.current.set(uid, el.scrollTop);
          setShowJump(!follow.current);
        }}
      >
        <div className="sc-thread-content" ref={content}>
          {context.map((turn, i) => (
            <article className="sc-context" key={i} aria-label={`Earlier turn ${i + 1}`}>
              <div className="sc-user">
                <p dir="auto">{turn.prompt}</p>
              </div>
              <Assistant modelLabel={turn.modelLabel ?? chat.activeModel.shortName} />
              {turn.thinking && (
                <ThinkingBlock
                  text={turn.thinking}
                  hasAnswer={Boolean(turn.answer)}
                  durationMs={turn.thinkingMs}
                />
              )}
              <Suspense fallback={<PlainAnswer text={turn.answer} />}>
                <Answer text={turn.answer} />
              </Suspense>
            </article>
          ))}
          {context.length > 0 && (
            <div className="sc-origin">
              <Icon name={source ? "branch" : "history"} size={16} />
              <span>{source ? `Branched from ${source}` : "Saved conversation"}</span>
            </div>
          )}
          {turns.map((turn, i) => {
            const streaming = chat.streamId === turn.streamId;
            return (
              <article
                key={turn.streamId}
                aria-label={`Turn ${i + 1}`}
                className={streaming ? "is-streaming" : undefined}
              >
                {turn.action ? (
                  <RepeatNote action={turn.action} previous={i} />
                ) : (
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
                )}
                <Assistant
                  working={streaming}
                  modelLabel={turn.modelLabel ?? chat.activeModel.shortName}
                />
                {turn.thinking && (
                  <ThinkingBlock
                    text={turn.thinking}
                    streaming={streaming}
                    active={Boolean(turn.isThinking)}
                    hasAnswer={Boolean(turn.answer)}
                    durationMs={turn.thinkingMs}
                  />
                )}
                {turn.answer ? (
                  <Suspense fallback={<PlainAnswer text={turn.answer} />}>
                    <Answer text={turn.answer} streaming={streaming} />
                  </Suspense>
                ) : turn.thinking ? (
                  !streaming && (
                    <p className="sc-muted">
                      {turn.receipt
                        ? "Reached token limit while thinking. Increase max tokens or continue to finish the answer."
                        : "Connection interrupted while thinking."}
                    </p>
                  )
                ) : (
                  <p className="sc-muted">
                    {streaming
                      ? "Waiting for the first token…"
                      : turn.receipt
                        ? turn.charge?.units
                          ? "No visible text. The receipt lists what the provider billed."
                          : "No text delivered."
                        : "Connection interrupted."}
                  </p>
                )}
                {turn.receipt || streaming ? (
                  <>
                    <div className="sc-answer-tools">
                      {turn.receipt && (
                        <div className="sc-reply-buttons">
                          <CopyButton
                            value={turn.answer || turn.thinking || ""}
                            label="Copy answer"
                          />
                          <ReplyActions chat={chat} nav={nav} turn={turn} index={i} />
                        </div>
                      )}
                      <TurnMeter turn={turn} chat={chat} nav={nav} />
                    </div>
                    {turn.charge?.declined && (
                      <div className="sc-tamper sc-declined" role="alert">
                        <Icon name="attention" size={18} />
                        <span>
                          Final charge not paid. {turn.charge.declined} Starcast won’t pay this host
                          again in this tab.
                        </span>
                      </div>
                    )}
                    {turn.receipt?.bait_and_switch_tampered && (
                      <div className="sc-tamper">
                        <Icon name="disputedRow" size={18} />
                        <span>
                          {turn.dispute?.result
                            ? `Mismatch proven. ${amount(turn.dispute.result.claimedAmount)} USDC is back in your vault.`
                            : `Test mismatch at layer ${turn.receipt.tampered_layer}, row ${turn.receipt.tampered_row}.`}
                        </span>
                        {(turn.payment ? !turn.dispute?.result : chat.open) && (
                          <button
                            className="sc-text-action"
                            disabled={chat.busy || !chat.canSettle}
                            onClick={() => nav.show("settle")}
                          >
                            Dispute and refund <Icon name="send" size={15} />
                          </button>
                        )}
                      </div>
                    )}
                  </>
                ) : (
                  <div className="sc-recovery" role="alert">
                    <strong>
                      <Icon name="attention" size={16} />
                      Final voucher withheld
                    </strong>
                    <p>
                      We couldn’t match the receipt to this answer. {turn.tokens} tokens metered.{" "}
                      {turn.payment &&
                        "Your vault pays at most what you signed for, and your next message uses a new lease."}
                      {chat.current.channel &&
                        chat.open &&
                        (!chat.canSettle
                          ? "This channel needs a valid receipt to settle, or an emergency refund after expiry."
                          : "You can still settle earlier verified replies.")}
                    </p>
                    <div className="sc-row">
                      <button className="sc-text-action" onClick={() => nav.show("channel")}>
                        {turn.payment
                          ? "Vault details"
                          : chat.open && !chat.canSettle
                            ? "Channel & refund"
                            : "Channel details"}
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
              {chat.pendingAction ? (
                <RepeatNote action={chat.pendingAction} previous={turns.length} />
              ) : (
                <div className="sc-user">
                  <p dir="auto">{chat.pendingPrompt}</p>
                </div>
              )}
              <Assistant working modelLabel={chat.activeModel.shortName} />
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
          <span>Latest</span>
          <Icon name="arrowDown" size={17} />
        </button>
      )}
    </div>
  );
}

/** What this chat has cost, and whether its replies can be disputed. */
function VaultBar({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  const cost = chatCost(chat.current);
  const tier =
    chatTier(chat.current.turns) ?? (chat.isRelay ? "UnverifiedRelay" : "OpmlVerified");
  return (
    <button
      className="sc-channel-key"
      title="Paid from your vault"
      aria-haspopup="dialog"
      aria-expanded={nav.panel === "vault"}
      onClick={() => nav.show("vault")}
    >
      <Icon name="credits" size={18} />
      <span className="sr-only">This chat cost {usdc(cost)} USDC · </span>
      <span className="sc-bar-meter" aria-hidden="true">
        <Balance value={cost} /> USDC
      </span>
      <TierBadge tier={tier} />
    </button>
  );
}

function ChannelActions({
  chat,
  nav,
  depleted,
}: Pick<ChatProps, "chat" | "nav"> & { depleted: boolean }) {
  const { channel, settlement, expiredRefund } = chat.current;
  const hasReceipt = chat.canSettle;
  const missing = !!chat.lastTurn && !chat.lastTurn.receipt && !chat.streamId;
  const settling = !!settlement && !chat.closed;
  const channelPanel =
    chat.open && hasReceipt && !missing && !depleted && !chat.current.syncPending
      ? "orbit"
      : "channel";
  return (
    <>
      <button
        className="sc-channel-key"
        title={channel ? `Channel #${channel.channelId} · Payment details` : undefined}
        aria-label={
          chat.open && !missing && !chat.current.syncPending
            ? `Channel #${channel?.channelId}, ${chat.money.meter(chat.remaining)} ${chat.money.unit} left`
            : undefined
        }
        aria-expanded={nav.panel === channelPanel}
        onClick={() => nav.show(nav.panel === channelPanel ? null : channelPanel)}
        disabled={!channel && !!chat.pendingPrompt}
      >
        <Icon name="channel" size={18} />
        {channel ? (
          <>
            <span className="sr-only">Channel #{String(channel.channelId)}</span>
            <span
              className={`sc-bar-meter${chat.remaining < chat.price || chat.current.syncPending ? " sc-gold" : ""}`}
            >
              {expiredRefund ? (
                "Refunded"
              ) : chat.closed ? (
                "Settled"
              ) : settling ? (
                "Closing"
              ) : chat.current.recovery ? (
                chat.current.recovery === "check" ? (
                  "Checking…"
                ) : (
                  "Unverified"
                )
              ) : chat.current.syncPending ? (
                "Sync pending"
              ) : missing ? (
                `${chat.total} tokens metered`
              ) : (
                <>
                  <Balance value={chat.remaining} format={chat.money.meter} /> {chat.money.unit} left
                </>
              )}
            </span>
            <Icon name="down" size={13} />
          </>
        ) : chat.pendingPrompt ? (
          "Opening channel"
        ) : (
          <span>
            New deposit · {chat.current.depositInput} USDC <Icon name="down" size={12} />
          </span>
        )}
      </button>
      <div className="sc-row">
        {channel && !settlement && !expiredRefund && !depleted && !chat.current.recovery && (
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
          !expiredRefund &&
          !depleted &&
          !chat.current.recovery &&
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
      </div>
    </>
  );
}

function Thread({
  chat,
  nav,
  offline,
  networkMatch,
  footer,
}: ChatProps & {
  footer: RefObject<HTMLDivElement | null>;
}) {
  const editor = useDraftActions(chat);
  const { channel, settlement, expiredRefund } = chat.current;
  const depleted =
    chat.open && chat.remaining < chat.price && !chat.current.syncPending && !chat.busy;
  const title = chatTitle(chat.current);
  const paymentActions = (
    <div className="sc-channel-actions">
      {nav.mobileChat && (
        <button
          className={networkMatch ? "sc-testnet" : "sc-testnet sc-gold"}
          aria-label={networkMatch ? "Testnet · Wallet menu" : "Wrong network · Wallet menu"}
          aria-haspopup="dialog"
          aria-expanded={nav.panel === "wallet"}
          title={networkMatch ? "Stellar Testnet · Wallet menu" : "Wrong network · Wallet menu"}
          onClick={() => nav.show("wallet")}
        >
          {networkMatch ? "Testnet" : "Wrong network"}
        </button>
      )}
      {chat.fromVault ? (
        <VaultBar chat={chat} nav={nav} />
      ) : (
        <ChannelActions chat={chat} nav={nav} depleted={depleted} />
      )}
    </div>
  );
  const vaultPill = <VaultPill vault={chat.vault} nav={nav} />;
  function toggleChats(event: MouseEvent<HTMLButtonElement>) {
    if (nav.togglePin) return nav.togglePin();
    // WebKit doesn't focus a tapped button. Give the dialog a focus target
    // to restore so closing history doesn't reopen the software keyboard.
    event.currentTarget.focus({ preventScroll: true });
    nav.show("history");
  }
  return (
    <section className="sc-live" aria-busy={chat.busy}>
      <h1 className="sr-only">Chat with {chat.activeModel.name}</h1>
      <header className="sc-chat-bar">
        <div className="sc-chat-heading">
          {!nav.pinned && (
            <button
              className="sc-icon-button sc-sidebar-toggle"
              onClick={toggleChats}
              aria-label={nav.mobileChat ? "Open chats and navigation" : "Open sidebar"}
              aria-haspopup={nav.mobileChat ? "dialog" : undefined}
              title="Open sidebar"
            >
              <Icon name="sidebar" size={19} />
            </button>
          )}
          <button
            className="sc-thread-title"
            onClick={toggleChats}
            aria-expanded={nav.pinned || nav.panel === "history"}
            aria-label={`${nav.pinned ? "Hide chats" : "Show chats"} · ${title}`}
            aria-haspopup={nav.mobileChat ? "dialog" : undefined}
            title={title}
          >
            <span dir="auto">{title}</span>
            <Icon name="down" size={15} />
          </button>
          {nav.mobileChat && vaultPill}
          {nav.mobileChat && (
            <button
              className="sc-icon-button sc-new"
              title="New chat"
              aria-label="Start new chat"
              disabled={chat.busy}
              onClick={nav.newChat}
            >
              <Icon name="compose" size={19} />
            </button>
          )}
        </div>
        {!nav.mobileChat && paymentActions}
        {!nav.mobileChat && vaultPill}
      </header>
      {nav.match && nav.match.index >= 0 && (
        <div className="sc-result-back sc-split">
          <button className="sc-text-action sc-mint" onClick={nav.returnToResults}>
            <Icon name="send" className="sc-back" size={15} /> Search results
          </button>
          <span dir="auto">{nav.match.query}</span>
          <button aria-label="Dismiss search" className="sc-icon-button" onClick={nav.clearMatch}>
            <Icon name="close" size={15} />
          </button>
        </div>
      )}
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
        {chat.current.recovery ? (
          <div className="sc-closed" role="status">
            {chat.current.recovery === "check" ? (
              "Checking your channel on Stellar…"
            ) : (
              <>
                <p>Couldn’t verify the saved channel. Payments are paused.</p>
                <button className="sc-button" onClick={chat.recheck}>
                  Check again
                </button>
              </>
            )}
          </div>
        ) : expiredRefund ? (
          <div className="sc-closed">
            <ChatError chat={chat} nav={nav} />
            <p>
              This channel expired and was refunded ({chat.money.meter(expiredRefund.result.depositStroops)}{" "}
              {chat.money.unit}).
            </p>
            <button className="sc-primary" disabled={chat.busy} onClick={nav.newChat}>
              New chat
              <Icon name="send" />
            </button>
          </div>
        ) : settlement ? (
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
        ) : depleted ? (
          <div className="sc-glass">
            <div className="sc-entry sc-low">
              <div>
                <strong role="status">
                  <Icon name={channel ? "channel" : "credits"} size={17} />
                  {!channel
                    ? "Your vault is empty"
                    : chat.remaining === 0n
                      ? "Deposit used up"
                      : "Balance below one token"}
                </strong>
                <p>
                  {chat.current.draft ? "Your draft is saved. " : ""}
                  {!channel
                    ? "Top up once to keep all your chats going."
                    : chat.canSettle
                      ? "Top up to keep chatting, or settle now."
                      : "Top up to finish a reply before settling."}
                </p>
                <ChatError chat={chat} nav={nav} />
              </div>
              <div className="sc-split">
                {chat.canSettle && channel && (
                  <button className="sc-button" onClick={() => nav.show("settle")}>
                    {chat.tampered ? "Dispute" : "Settle"}
                  </button>
                )}
                <button
                  className="sc-primary"
                  onClick={() => nav.show(channel ? "topup" : "vault")}
                >
                  {channel ? "Review top-up" : "Top up vault"} <Icon name="send" size={16} />
                </button>
              </div>
            </div>
          </div>
        ) : (
          <Composer chat={chat} nav={nav} editor={editor} offline={offline} />
        )}
        {nav.mobileChat && paymentActions}
      </div>
    </section>
  );
}

export function MppStreamWorkbench({
  entrance,
  ...props
}: ChatProps & { entrance: ReturnType<typeof useChatEntrance> }) {
  const { chat } = props;
  const { inChat, depart, departure, footer } = entrance;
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
