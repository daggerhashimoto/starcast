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
import {
  chatCost,
  chatTitle,
  isLeft,
  paidFromVault,
  type ChatController,
} from "../lib/useChats";
import { formatFileMeta, type AttachmentMeta } from "../lib/attachments";
import { refusedHost } from "../lib/finalCharge";
import type { ChatTurn } from "../lib/mppChat";
import type { SearchProgressState, WebSearchSource } from "../types/soroban";
import { parseSafeHttpUrl } from "../lib/freeTier";
import { CopyButton } from "./Controls";
import { Icon, Star } from "./Icon";
import { Home } from "./chat/Home";
import ThinkingBlock from "./chat/ThinkingBlock";
import { useDraftActions, type DraftActions } from "./chat/useDraftActions";
import { useFileAttachments } from "./chat/useFileAttachments";
import type { useChatEntrance } from "./chat/useChatEntrance";
import { ChatError, Composer } from "./chat/Composer";
import { FreeBar } from "./chat/FreeReplies";
import { ReplyActions } from "./chat/ReplyActions";
import { useSearchJump } from "./chat/search";
import { steady, TurnMeter } from "./chat/TurnMeter";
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

function UserMessageBody({
  prompt,
  displayPrompt,
  attachments,
}: {
  prompt: string;
  displayPrompt?: string;
  attachments?: readonly AttachmentMeta[];
}) {
  const text = attachments?.length ? (displayPrompt ?? "") : prompt;
  return (
    <>
      {!!attachments?.length && (
        <span className="sc-user-attachments" role="list" aria-label="Attached files">
          {attachments.map((file, idx) => (
            <span className="sc-user-attachment" role="listitem" key={`${file.name}-${idx}`}>
              <Icon name="file" size={14} />
              <span className="sc-user-attachment-name" title={file.name}>
                {file.name}
              </span>
              <small>{formatFileMeta(file)}</small>
            </span>
          ))}
        </span>
      )}
      {text && <span className="sc-user-text">{text}</span>}
    </>
  );
}

/** Who is answering. A chat can switch models, so every reply carries its model's name. */
function Assistant({ working = false, modelLabel }: { working?: boolean; modelLabel: string }) {
  return (
    <h2
      className={`sc-assistant${working ? " is-working" : ""}`}
      aria-label={`Starcast · ${modelLabel}`}
    >
      <Star size={24} />
      <span>{modelLabel}</span>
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

function truncateProgressText(value: string, max = 56): string {
  const clean = value.trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

function formatSearchProgress(progress?: SearchProgressState): string {
  if (!progress) return "Searching the web…";
  const hop = progress.hop ?? 1;
  const primaryQuery = progress.queries?.[0] ? truncateProgressText(progress.queries[0]) : "";
  const extraQueries =
    progress.queries && progress.queries.length > 1 ? ` (+${progress.queries.length - 1})` : "";
  const shownDomains = (progress.domains ?? []).slice(0, 3);
  const extraDomains = (progress.domains?.length ?? 0) - shownDomains.length;

  switch (progress.stage) {
    case "planning":
      if (primaryQuery) return `Planning search for "${primaryQuery}"…`;
      return hop >= 2 ? "Planning follow-up search…" : "Planning web search…";
    case "searching":
      if (primaryQuery) {
        return hop >= 2
          ? `Searching again for "${primaryQuery}"${extraQueries}…`
          : `Searching "${primaryQuery}"${extraQueries}…`;
      }
      return hop >= 2 ? "Searching the web again…" : "Searching the web…";
    case "reading": {
      const count = progress.count && progress.count > 0 ? progress.count : shownDomains.length;
      const pageWord = count === 1 ? "page" : "pages";
      if (count > 0 && shownDomains.length > 0) {
        const suffix = extraDomains > 0 ? `, +${extraDomains}` : "";
        return `Reading ${count} ${pageWord} (${shownDomains.join(", ")}${suffix})…`;
      }
      if (count > 0) return `Reading ${count} ${pageWord}…`;
      if (shownDomains.length > 0) return `Reading ${shownDomains.join(", ")}…`;
      return "Reading sources…";
    }
    case "following_up":
      if (primaryQuery) return `Following up on "${primaryQuery}"…`;
      if (shownDomains.length > 0) return `Following up on ${shownDomains.slice(0, 2).join(", ")}…`;
      return "Following up on search leads…";
    case "verifying":
      if (progress.count && progress.count > 0) {
        return `Verifying facts across ${progress.count} ${progress.count === 1 ? "source" : "sources"}…`;
      }
      return "Verifying facts across sources…";
    default:
      return "Searching the web…";
  }
}

/** The wait before a reply. It looks like the thinking line, which often takes its place. */
function Waiting({ children }: { children: string }) {
  return (
    <p className="sc-progress">
      <Icon name="spark" size={15} />
      <span className="sc-progress-text" title={children}>
        {children}
      </span>
    </p>
  );
}

/** Before the first word, or in place of one: what happened, and what to do about it. */
function ReplyWithoutText({ turn, streaming }: { turn: ChatTurn; streaming: boolean }) {
  // The notice below says that it didn't finish.
  if (turn.free && !turn.tokens && !turn.receipt && !streaming) return null;
  if (streaming) {
    if (turn.searching) return <Waiting>{formatSearchProgress(turn.searchProgress)}</Waiting>;
    if (turn.thinking) return null;
    return <Waiting>Waiting for the first word…</Waiting>;
  }
  return (
    <p className="sc-no-text">
      {turn.receipt && !turn.receipt.stopped
        ? turn.thinking
          ? "The model used the whole reply limit on thinking. Continue this reply, or raise the limit in Chat settings and ask again."
          : turn.charge?.units
            ? "No visible text. The receipt lists what the provider billed."
            : "The model finished without writing anything. Regenerate the reply, or reword your message."
        : turn.thinking
          ? "The reply stopped while the model was still thinking."
          : "The reply stopped before the first word."}
    </p>
  );
}

/** Compact numbered web sources rendered below a searched reply. Never fetches external images/favicons. */
function SourcesList({ sources }: { sources?: WebSearchSource[] }) {
  const safe = (sources ?? []).filter((item) => parseSafeHttpUrl(item.url) !== null);
  if (!safe.length) return null;
  return (
    <section className="sc-sources-wrap" aria-label="Web sources">
      <span className="sc-sources-label">Sources</span>
      <ol className="sc-sources" aria-label="Sources">
        {safe.map((source) => (
          <li key={`${source.index}-${source.url}`}>
            <a
              href={source.url}
              target="_blank"
              rel="noopener noreferrer nofollow"
            >
              <span className="sc-source-index">[{source.index}]</span>
              <span className="sc-source-title">{source.title}</span>
              <span className="sc-source-domain">{source.domain}</span>
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ENDED = {
  stopped: "Reply stopped. Its final cost is on its way.",
  lost: "The reply broke off. Its final cost is on its way.",
};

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
  const tail = useRef<HTMLDivElement>(null);
  const anchored = useRef<number | null>(null);
  const [showJump, setShowJump] = useState(false);
  const [menu, setMenu] = useState("");
  const hasJump = (el: HTMLDivElement) => el.scrollHeight - el.scrollTop - el.clientHeight >= 68;
  function updateTail(el: HTMLDivElement, body: HTMLDivElement, spacer: HTMLDivElement) {
    const idx = anchored.current;
    if (idx === null) {
      if (spacer.style.height && spacer.style.height !== "0px") spacer.style.height = "0px";
      return 0;
    }
    const article = body.querySelectorAll<HTMLElement>("article")[idx];
    if (!article) {
      anchored.current = null;
      spacer.style.height = "0px";
      return 0;
    }
    const style = getComputedStyle(body);
    const topPad = parseFloat(style.paddingTop) || 0;
    const bottomPad = parseFloat(style.paddingBottom) || 0;
    const bodyTop = body.getBoundingClientRect().top;
    const articleTop = article.getBoundingClientRect().top - bodyTop;
    const targetTop = Math.max(0, Math.round(articleTop - topPad));
    const tailTop = spacer.getBoundingClientRect().top - bodyTop;
    const needed =
      targetTop > 0
        ? Math.max(0, Math.ceil(targetTop + el.clientHeight - (tailTop + bottomPad)))
        : 0;
    const current = parseFloat(spacer.style.height || "0");
    if (Math.abs(current - needed) >= 1) spacer.style.height = `${needed}px`;
    return targetTop;
  }
  function jump() {
    const el = thread.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    readingPositions.current.set(uid, el.scrollTop);
    setShowJump(false);
  }
  useLayoutEffect(() => {
    const el = thread.current!;
    const body = content.current!;
    const spacer = tail.current!;
    const offset = readingPositions.current.get(uid);
    if (offset !== undefined) {
      el.scrollTop = offset;
    }
    setShowJump(hasJump(el));
    // Never auto-scroll while an answer streams: shrink the tail spacer as the
    // newest reply fills the viewport, and update the jump button when it overflows.
    const observer = new ResizeObserver(() => {
      updateTail(el, body, spacer);
      setShowJump(hasJump(el));
    });
    observer.observe(body);
    observer.observe(el);
    return () => observer.disconnect();
  }, [readingPositions, uid]);
  useLayoutEffect(() => {
    if (!chat.pendingPrompt) return;
    const el = thread.current;
    const body = content.current;
    const spacer = tail.current;
    if (!el || !body || !spacer) return;
    const articles = body.querySelectorAll<HTMLElement>("article");
    if (!articles.length) return;
    anchored.current = articles.length - 1;
    const targetTop = updateTail(el, body, spacer);
    el.scrollTop = targetTop;
    readingPositions.current.set(uid, el.scrollTop);
    setShowJump(hasJump(el));
  }, [chat.pendingPrompt, chat.pendingAction, readingPositions, uid]);
  const { reuse } = editor;
  useSearchJump(nav.match, thread, () => {
    anchored.current = null;
    if (tail.current) tail.current.style.height = "0px";
  });
  const firstCompletedFree = turns.findIndex((t) => Boolean(t.free && t.receipt));
  const askKeepChats =
    firstCompletedFree >= 0 &&
    chat.storage.ready &&
    !chat.storage.unavailable &&
    !chat.storage.remember &&
    !chat.storage.historyAsked;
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
          readingPositions.current.set(uid, el.scrollTop);
          setShowJump(hasJump(el));
        }}
      >
        <div className="sc-thread-content" ref={content}>
          {context.map((turn, i) => (
            <article className="sc-context" key={i} aria-label={`Earlier turn ${i + 1}`}>
              <div className="sc-user">
                <div className="sc-user-static" dir="auto">
                  <UserMessageBody
                    prompt={turn.prompt}
                    displayPrompt={turn.displayPrompt}
                    attachments={turn.attachments}
                  />
                </div>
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
                <Answer text={turn.answer} sources={turn.sources} />
              </Suspense>
              <SourcesList sources={turn.sources} />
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
            const ended = streaming && chat.stopping;
            const live = streaming && !ended;
            const { receipt, payment } = turn;
            const trusted = !refusedHost(payment?.workerUrl ?? chat.config.opmlWorkerUrl);
            const unpaid = trusted && isLeft(turns, i);
            // A provider answers no one who owes it, so another tab has paid for this reply.
            const settledElsewhere = trusted && !!turn.open && !unpaid;
            const selected = nav.panel === "receipt" && nav.receiptStream === turn.streamId;
            const showKeepChats = askKeepChats && i === firstCompletedFree;
            return (
              <article
                key={turn.streamId}
                aria-label={`Turn ${i + 1}`}
                className={live ? "is-streaming" : i === turns.length - 1 ? "is-latest" : ""}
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
                      <UserMessageBody
                        prompt={turn.prompt}
                        displayPrompt={turn.displayPrompt}
                        attachments={turn.attachments}
                      />
                    </button>
                    <div className="sc-user-tools">
                      <CopyButton
                        value={turn.displayPrompt || turn.prompt}
                        label="Copy prompt"
                      />
                      {chat.open && (turn.displayPrompt ?? turn.prompt).length <= 12000 && (
                        <button
                          className="sc-icon-button"
                          onClick={() => reuse(turn.displayPrompt ?? turn.prompt)}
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
                  working={live}
                  modelLabel={turn.modelLabel ?? chat.activeModel.shortName}
                />
                {turn.thinking && (
                  <ThinkingBlock
                    text={turn.thinking}
                    streaming={live}
                    active={Boolean(turn.isThinking && !turn.searching)}
                    hasAnswer={Boolean(turn.answer)}
                    durationMs={turn.thinkingMs}
                  />
                )}
                {turn.answer ? (
                  <>
                    <Suspense fallback={<PlainAnswer text={turn.answer} />}>
                      <Answer text={turn.answer} streaming={live} sources={turn.sources} />
                    </Suspense>
                    {live && turn.searching && (
                      <Waiting>{formatSearchProgress(turn.searchProgress)}</Waiting>
                    )}
                  </>
                ) : (
                  <ReplyWithoutText turn={turn} streaming={live} />
                )}
                <SourcesList sources={turn.sources} />
                {turn.receipt || streaming ? (
                  <>
                    <div className="sc-answer-tools">
                      <TurnMeter
                        turn={turn}
                        price={payment?.price ?? chat.price}
                        money={chat.money}
                        selected={selected}
                        label={
                          turn.free
                            ? `Reply ${i + 1} receipt`
                            : payment
                              ? `Reply ${i + 1} receipt · Vault ${payment.vaultId}`
                              : `Reply ${receipt?.turn_index} receipt · Channel ${chat.current.channel?.channelId}`
                        }
                        onToggle={() => (selected ? nav.show(null) : nav.inspect(turn.streamId))}
                      />
                      {receipt && (
                        <div className="sc-reply-buttons">
                          <CopyButton
                            value={turn.answer || turn.thinking || ""}
                            label="Copy answer"
                          />
                          <ReplyActions chat={chat} nav={nav} turn={turn} index={i} />
                        </div>
                      )}
                    </div>
                    {showKeepChats && (
                      <div
                        className="sc-keep-chats"
                        role="region"
                        aria-label="Keep chats on this device"
                      >
                        <Icon name="guard" size={16} />
                        <p>Keep chats on this device? Anyone using this browser can read them.</p>
                        <div className="sc-row">
                          <button
                            type="button"
                            className="sc-button sc-keep-yes"
                            disabled={chat.storage.saving}
                            onClick={() => void chat.storage.setHistory(true)}
                          >
                            Keep
                          </button>
                          <button
                            type="button"
                            className="sc-text-action"
                            disabled={chat.storage.saving}
                            onClick={() => void chat.storage.setHistory(false)}
                          >
                            Don’t keep
                          </button>
                        </div>
                      </div>
                    )}
                    {ended && turn.open && (
                      <p className="sc-final-cost">
                        <strong>{ENDED[ended]}</strong> It can take up to 30 seconds. You still pay
                        for your input and the model’s thinking. If you don’t wait, that is paid
                        with your next message.
                      </p>
                    )}
                    {turn.charge?.declined && (
                      <div className="sc-tamper sc-declined" role="alert">
                        <Icon name="attention" size={18} />
                        <span>
                          <strong>Final charge not paid</strong>
                          <small>
                            {turn.charge.declined} Starcast won’t pay this host again in this tab.
                          </small>
                        </span>
                      </div>
                    )}
                    {turn.receipt?.bait_and_switch_tampered && (
                      <div className={`sc-tamper${turn.dispute?.result ? " is-proven" : ""}`}>
                        <Icon name={turn.dispute?.result ? "returned" : "disputedRow"} size={18} />
                        {turn.dispute?.result ? (
                          <span>
                            {`Mismatch proven. ${amount(turn.dispute.result.claimedAmount)} USDC is back in your vault.`}
                          </span>
                        ) : (
                          <span>
                            <strong>This receipt doesn’t match the model’s calculation</strong>
                            <small>
                              {`Test mismatch at layer ${turn.receipt.tampered_layer}, row ${turn.receipt.tampered_row}.`}
                            </small>
                          </span>
                        )}
                        {(turn.payment ? !turn.dispute?.result : chat.open) && (
                          <button
                            className="sc-button"
                            disabled={chat.busy || !chat.canSettle}
                            onClick={() => nav.show("settle")}
                          >
                            Dispute and refund <Icon name="send" size={15} />
                          </button>
                        )}
                      </div>
                    )}
                  </>
                ) : turn.free ? (
                  <div className="sc-recovery" role="alert">
                    <strong>
                      <Icon name="attention" size={17} />
                      This free reply didn’t finish
                    </strong>
                    <p>You owe nothing for it.</p>
                    <button
                      className="sc-text-action"
                      disabled={chat.busy}
                      onClick={() => reuse(turn.displayPrompt || turn.prompt)}
                    >
                      Reuse prompt
                      <Icon name="send" size={14} />
                    </button>
                  </div>
                ) : (
                  <div className="sc-recovery" role={unpaid ? "status" : "alert"}>
                    <strong>
                      <Icon name="attention" size={17} />
                      {unpaid
                        ? "This reply ended before its final cost arrived"
                        : "This reply ended without a matching receipt"}
                    </strong>
                    <p>
                      {/* After a crash, what arrived can be unknown. */}
                      {(turn.tokens > 0 || !unpaid) &&
                        `${turn.tokens} ${turn.tokens === 1 ? "token" : "tokens"} metered. `}
                      {unpaid ? (
                        `Its input and thinking may still cost something. That is paid with your next message to this provider${
                          turn.payment ? ", or when you withdraw" : chat.open ? ", or when you settle" : ""
                        }.`
                      ) : (
                        <>
                          {turn.payment && "Your vault pays at most what you signed for."}
                          {chat.current.channel &&
                            chat.open &&
                            (!chat.lastReceipt
                              ? "This channel needs a valid receipt to settle, or an emergency refund after expiry."
                              : "You can still settle your earlier replies.")}{" "}
                          <span>
                            {settledElsewhere
                              ? "The provider has answered since, so nothing is owed for it."
                              : "The final payment wasn’t signed."}
                          </span>
                        </>
                      )}
                    </p>
                    <div className="sc-row">
                      <button className="sc-text-action" onClick={() => nav.show("channel")}>
                        {turn.payment
                          ? "Vault details"
                          : chat.open && !chat.lastReceipt
                            ? "Refund options"
                            : "Channel details"}
                        <Icon name="down" className="sc-next" size={12} />
                      </button>
                      {chat.open && (
                        <button
                          className="sc-text-action"
                          disabled={chat.busy}
                          onClick={() => reuse(turn.displayPrompt || turn.prompt)}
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
                  <div className="sc-user-static" dir="auto">
                    <UserMessageBody
                      prompt={chat.pendingPrompt}
                      displayPrompt={chat.pendingDisplayPrompt}
                      attachments={chat.pendingAttachments}
                    />
                  </div>
                </div>
              )}
              <Assistant working modelLabel={chat.activeModel.name} />
              <Waiting>{chat.status || "Connecting…"}</Waiting>
            </article>
          )}
          <div className="sc-thread-tail" ref={tail} aria-hidden="true" />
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

/** What this chat has cost, and whether its replies can be disputed. The pill says what is left. */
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
      <span className="sr-only">This chat cost {usdc(cost)} USDC · </span>
      <span className="sc-bar-meter" aria-hidden="true">
        <Balance value={cost} format={(units) => steady(usdc(units), chat.price)} /> USDC{" "}
        <span className="sc-bar-words">spent</span>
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
  const missing =
    !!chat.lastTurn && !chat.lastTurn.receipt && !chat.lastTurn.free && !chat.streamId;
  const settling = !!settlement && !chat.closed;
  const spent = `${chat.money.meter(chatCost(chat.current))} ${chat.money.unit}`;
  const channelPanel =
    chat.open && hasReceipt && !missing && !depleted && !chat.current.syncPending
      ? "orbit"
      : "channel";
  return (
    <>
      <button
        className="sc-channel-key"
        title={
          channel
            ? `This chat cost ${spent} · Channel #${channel.channelId} · Payment details`
            : undefined
        }
        aria-label={
          channel && chat.open && !missing && !chat.current.syncPending
            ? `Channel #${channel?.channelId}, ${chat.money.meter(chat.remaining)} ${chat.money.unit} left`
            : undefined
        }
        aria-expanded={nav.panel === channelPanel}
        onClick={() => nav.show(nav.panel === channelPanel ? null : channelPanel)}
        disabled={!channel && !!chat.pendingPrompt}
      >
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
                `${spent} metered`
              ) : (
                <>
                  <span className="sc-bar-spent">{spent} spent</span>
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
            <button className="sc-button sc-settle" onClick={() => nav.go("settlement")}>
              <Icon name="proof" size={16} />
              {chat.closed ? "Receipt" : "Settlement"}
            </button>
          ) : (
            <button
              className={`sc-button sc-settle${chat.tampered ? " sc-danger" : ""}`}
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
    chat.open &&
    (!!channel || paidFromVault(chat.current)) &&
    chat.remaining < chat.price &&
    !chat.current.syncPending &&
    !chat.busy;
  const canCompose = !chat.current.recovery && !expiredRefund && !settlement && !depleted;
  const files = useFileAttachments(chat, !canCompose);
  const title = chatTitle(chat.current);
  // The receipt line shows this moment. A line of text here would push the thread as it lands.
  const signingReceipt = !!chat.lastTurn?.receipt && /^Confirming /.test(chat.status);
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
      {chat.free ? (
        <FreeBar free={chat.free} nav={nav} />
      ) : chat.fromVault ? (
        <VaultBar chat={chat} nav={nav} />
      ) : (
        <ChannelActions chat={chat} nav={nav} depleted={depleted} />
      )}
    </div>
  );
  const vaultPill = <VaultPill vault={chat.vault} nav={nav} freeOnly={chat.free?.only} />;
  function toggleChats(event: MouseEvent<HTMLButtonElement>) {
    if (nav.togglePin) return nav.togglePin();
    // WebKit doesn't focus a tapped button. Give the dialog a focus target
    // to restore so closing history doesn't reopen the software keyboard.
    event.currentTarget.focus({ preventScroll: true });
    nav.show("history");
  }
  return (
    <section
      className={`sc-live${files.dragging ? " is-dropping" : ""}`}
      aria-busy={chat.busy}
      {...files.dragProps}
    >
      <h1 className="sr-only">Chat with {chat.activeModel.name}</h1>
      <header className={`sc-chat-bar${chat.fromVault ? "" : " is-channel"}`}>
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
        {!nav.mobileChat && !chat.fromVault && vaultPill}
        {!nav.mobileChat && paymentActions}
        {!nav.mobileChat && chat.fromVault && vaultPill}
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
          className={
            chat.busy && !chat.streamId && !chat.pendingPrompt && !signingReceipt
              ? "sc-status"
              : "sr-only"
          }
          role="status"
        >
          {chat.busy ? (
            chat.stopping ? (
              chat.lastTurn?.open ? (
                ENDED[chat.stopping]
              ) : chat.lastTurn?.free ? (
                "Stopping this reply…"
              ) : (
                "Stopping and signing this turn…"
              )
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
              "Checking your channel…"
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
              <strong>
                This channel expired and was refunded (
                {chat.money.meter(expiredRefund.result.depositStroops)} {chat.money.unit}).
              </strong>{" "}
              Start a new chat to keep going.
            </p>
            <button className="sc-primary" disabled={chat.busy} onClick={nav.newChat}>
              New chat
              <Icon name="send" />
            </button>
          </div>
        ) : settlement ? (
          <div className="sc-closed">
            <ChatError chat={chat} nav={nav} />
            <p>
              <strong>{chat.closed ? "This channel has settled." : "Your channel is closing."}</strong>{" "}
              {chat.closed
                ? "Start a new chat to keep going."
                : "You can follow each step in the settlement."}
            </p>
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
                      : "Not enough left for another reply"}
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
          <Composer chat={chat} nav={nav} editor={editor} files={files} offline={offline} />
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
