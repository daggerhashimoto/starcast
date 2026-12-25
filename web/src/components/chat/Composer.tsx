import { useId, useLayoutEffect, useRef, useState } from "react";
import { MPP_STREAM_PRESETS } from "../../config/benchmarks";
import { DEFAULT_OPML_WORKER_URL } from "../../config/contracts";
import { priceLabel } from "../../config/labels";
import { ATTACH_ACCEPT, formatFileMeta } from "../../lib/attachments";
import { TOP_UP, type ChatController } from "../../lib/useChats";
import { Icon, type IconName } from "../Icon";
import { Sheet } from "../Controls";
import {
  PriceReview,
  SensitiveReview,
  FirstMessage,
  FreeReview,
  VaultReview,
  amount,
} from "./FirstMessage";
import { FreeLimit, freeLeft } from "./FreeReplies";
import { ModelDropdown } from "./ModelDropdown";
import { EffortDropdown } from "./EffortDropdown";
import { sendLight } from "./ribbonLight";
import type { DraftActions } from "./useDraftActions";
import type { FileAttachmentActions } from "./useFileAttachments";
import type { Navigation } from "./navigation";

const starters: { label: string; icon: IconName; prompt: string }[] = [
  {
    label: "Draft an email",
    icon: "compose",
    prompt: "Help me write a friendly email to reschedule tomorrow’s meeting.",
  },
  {
    label: "Explain an eclipse",
    icon: "orbit",
    prompt: "Explain how a solar eclipse works in three short sentences.",
  },
  {
    label: "Plan a weekend trip",
    icon: "spark",
    prompt:
      "Plan a relaxed two-day weekend trip to a coastal town with good local food and a rainy-day backup.",
  },
  {
    label: "Rewrite in plain English",
    icon: "edit",
    prompt:
      "Rewrite a dense paragraph in plain, everyday English and cut it to three clear sentences.",
  },
  {
    label: "Write a unit test",
    icon: "unitTest",
    prompt:
      "Write a test for a CSV export job. A retry with the same job ID should create only one file.",
  },
  {
    label: "Draft a release note",
    icon: "compose",
    prompt:
      "Write a one-line release note for this fix. Retrying a timed-out CSV export now resumes the original job and avoids duplicate files.",
  },
  { label: "Review a Soroban contract", icon: "audit", prompt: MPP_STREAM_PRESETS[0].prompt },
  {
    label: "Explain payment channels",
    icon: "channel",
    prompt: "How do Stellar payment channels work?",
  },
];

export { amount };
export const quickPrompts = starters.slice(0, 3);
export function ChatError({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  if (!chat.current.error) return null;
  return (
    <div className="sc-error" role="alert">
      <Icon name="attention" size={17} />
      <div>
        {chat.current.error}
        <div className="sc-row">
          {chat.current.fundsNeeded !== undefined && (
            <button disabled={chat.busy} onClick={() => void chat.getTestUsdc()}>
              Get test USDC
            </button>
          )}
          <button onClick={() => nav.show("config")}>Settings</button>
          {chat.free ? null : chat.current.channel ? (
            <button onClick={() => nav.show("channel")}>Channel details</button>
          ) : chat.fromVault ? (
            <button onClick={() => nav.show("vault")}>Vault details</button>
          ) : (
            <button onClick={() => nav.go("benchmarks")}>View recorded run</button>
          )}
        </div>
      </div>
      <button className="sc-icon-button" aria-label="Dismiss error" onClick={chat.clearError}>
        <Icon name="close" size={16} />
      </button>
    </div>
  );
}

interface ComposerProps {
  chat: ChatController;
  nav: Navigation;
  editor: DraftActions;
  files: FileAttachmentActions;
  offline?: boolean;
  onExplore?: (section: "models" | "privacy") => void;
  onFirstSend?: () => void;
}

export function Composer({
  chat,
  nav,
  editor,
  files,
  offline,
  onExplore,
  onFirstSend,
}: ComposerProps) {
  const home = !!onExplore;
  const { input } = editor;
  const fileInput = useRef<HTMLInputElement>(null);
  const [dialog, setDialog] = useState<"review" | "retiring" | "prompts" | "sensitive" | null>(
    null,
  );
  const close = () => setDialog(null);
  const { draft, settings, channel } = chat.current;
  const { free, fromVault, needsReview } = chat;
  const promptId = useId();
  const providerStatusId = useId();
  const [retrying, setRetrying] = useState(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (!retrying || chat.checking) return;
    setRetrying(false);
    if (chat.price && document.activeElement === retryButton.current) {
      input.current?.focus({ preventScroll: true });
    }
  }, [retrying, chat.checking, chat.price, input]);
  const Review = free ? FreeReview : fromVault ? VaultReview : FirstMessage;
  // Layout depends on the length of the number alone, without its unit.
  const digits = chat.money.amount(chat.deposit);
  const budget = `${digits} ${chat.money.unit}`;
  const sendingDraft = !!chat.pendingPrompt && !chat.pendingAction;
  const visibleDraft = sendingDraft ? "" : draft;
  const visibleAttachments = sendingDraft ? [] : chat.attachments;
  const sensitiveFiles = new Set(chat.sensitiveAttachmentIds);
  useLayoutEffect(() => {
    if (nav.match?.field !== "draft" || !input.current) return;
    const field = input.current;
    const start = field.value.toLowerCase().indexOf(nav.match.query.toLowerCase());
    if (start < 0) return;
    field.focus();
    field.setSelectionRange(start, start + nav.match.query.length);
  }, [nav.match, input]);
  const previousBusy = useRef(false);
  useLayoutEffect(() => {
    const field = input.current;
    if (!field) return;
    function fit() {
      if (!field || !field.clientWidth) return;
      field.style.height = "auto";
      field.style.height = field.scrollHeight + "px";
    }
    fit();
    // Reflow long drafts when the sidebar changes width. Resizing the
    // textarea during a parent resize delivery triggers a loop in WebKit.
    let width = field.clientWidth,
      height = field.clientHeight,
      frame = 0;
    const resize = new ResizeObserver(() => {
      // A keyboard can shorten the field without changing the text or width.
      // Keep an end caret in view without moving a selection in an earlier line.
      if (
        !home &&
        field.clientHeight < height &&
        field === document.activeElement &&
        field.selectionStart === field.value.length
      ) {
        field.scrollTop = field.scrollHeight;
      }
      height = field.clientHeight;
      if (width === field.clientWidth) return;
      width = field.clientWidth;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(fit);
    });
    if (field.parentElement) resize.observe(field.parentElement);
    return () => {
      cancelAnimationFrame(frame);
      resize.disconnect();
    };
  }, [visibleDraft, input, home]);
  useLayoutEffect(() => {
    if (
      previousBusy.current &&
      !chat.busy &&
      document.activeElement === document.body &&
      matchMedia("(pointer:fine)").matches
    )
      input.current?.focus({ preventScroll: true });
    previousBusy.current = chat.busy;
  }, [chat.busy, input]);

  function send() {
    if (!chat.canSend) return;
    nav.clearMatch();
    if (onFirstSend && dialog === "review") setDialog("retiring");
    else close();
    editor.clearUndo();
    onFirstSend?.();
    chat.send(needsReview ? chat.price : undefined);
  }
  function submit() {
    if (
      chat.busy ||
      offline ||
      !!chat.slotMismatch ||
      chat.checking ||
      free?.blocked ||
      !!files.reading
    )
      return;
    if (chat.guarded) {
      setDialog("sensitive");
      return;
    }
    if (!chat.hasUserInput) {
      input.current?.focus();
      return;
    }
    if (needsReview) setDialog("review");
    else send();
  }
  const needsFunds = !free && chat.remaining < chat.price;
  // Answer "what will this cost?" while the message is being written. That measures the whole
  // conversation, so not on every token of a reply.
  const most =
    !free && chat.hasUserInput && !chat.busy
      ? chat.replyLimits(settings.maxTokens, chat.remaining).cost
      : 0n;
  const mostLabel = most > 0n && (
    <span className="is-cost">
      At most{" "}
      <b>
        {chat.money.amount(most)} {chat.money.unit}
      </b>
      <span> for this reply</span>
    </span>
  );
  const { retry, syncPending } = chat.current;
  const compactSend = !home && (chat.busy || (!needsReview && !chat.guarded && !retry));
  const missing = !!chat.lastTurn && !chat.lastTurn.receipt && !chat.streamId;
  const disabled =
    chat.busy ||
    chat.checking ||
    !!files.reading ||
    offline ||
    !!chat.slotMismatch ||
    !chat.hasUserInput ||
    !!free?.blocked ||
    (!(home && needsReview) && !chat.canSend && !chat.guarded);
  const unavailable = (offline || retrying) && (
    <div className="sc-recovery sc-provider-offline" role="alert" aria-busy={retrying}>
      <strong id={providerStatusId}>
        <Icon
          name={retrying ? "loading" : "attention"}
          className={retrying ? "sc-spin" : ""}
          size={16}
        />
        {retrying ? "Checking connection…" : "Provider unavailable"}
      </strong>
      <p>
        {!draft
          ? "You can still write a draft."
          : fromVault
            ? "Your draft is here. Your vault wasn’t charged."
            : "Your draft is here. No deposit was made."}
      </p>
      <div className="sc-row">
        <button
          className="sc-text-action sc-retry-provider"
          ref={retryButton}
          aria-label="Retry connection"
          aria-disabled={retrying}
          onClick={() => {
            if (retrying || chat.checking) return;
            setRetrying(true);
            chat.refresh();
          }}
        >
          <Icon name="refresh" size={15} />
          <span>
            Retry<span className="sc-desktop-only"> connection</span>
          </span>
        </button>
        <button className="sc-text-action" onClick={() => nav.show("config")}>
          Change provider
          <Icon name="down" className="sc-next sc-desktop-only" size={12} />
        </button>
        <button
          className="sc-text-action"
          aria-label="View recorded run"
          onClick={() => nav.go("benchmarks")}
        >
          <Icon name="benchmarks" size={15} />
          <span className="sc-desktop-only">View recorded run</span>
          <span className="sc-phone-only">Recorded run</span>
        </button>
      </div>
    </div>
  );
  return (
    <div className={`sc-composer${home ? " is-home" : ""}`}>
      {editor.dialog}
      {dialog === "prompts" && (
        <Sheet title="Starter prompts" icon="prompts" compact onClose={close}>
          <div className="sc-prompt-list">
            {starters.map((item, index) => (
              <div className="sc-prompt-row" key={item.label}>
                <button
                  aria-describedby={`${promptId}-${index}`}
                  aria-pressed={draft === item.prompt}
                  onClick={() => {
                    close();
                    editor.reuse(item.prompt);
                  }}
                >
                  <Icon name={item.icon} size={19} />
                  <strong>{item.label}</strong>
                </button>
                <span id={`${promptId}-${index}`}>{item.prompt}</span>
              </div>
            ))}
          </div>
        </Sheet>
      )}
      {chat.priceChange ? (
        <PriceReview
          chat={chat}
          onClose={chat.acknowledgePrice}
          onReview={() => {
            chat.acknowledgePrice();
            if (needsReview) setDialog("review");
          }}
        />
      ) : (
        (dialog === "review" || dialog === "retiring") && (
          <Review
            retiring={dialog === "retiring"}
            chat={chat}
            onClose={close}
            confirm={send}
            onSwitchModel={() => {
              close();
              nav.show("model");
            }}
          />
        )
      )}
      {dialog === "sensitive" && (
        <SensitiveReview
          chat={chat}
          onClose={() => {
            close();
            editor.clearUndo();
            editor.focus();
          }}
          newChat={nav.newChat}
        />
      )}
      <div className="sc-notices">
        {editor.undo}
        {files.error && (
          <div className="sc-error sc-attachment-error" role="alert">
            <Icon name="attention" size={17} />
            <div>{files.error}</div>
            <button
              type="button"
              className="sc-icon-button"
              aria-label="Dismiss attachment error"
              onClick={files.clearError}
            >
              <Icon name="close" size={16} />
            </button>
          </div>
        )}
        {chat.slotMismatch ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              {channel
                ? `Channel #${String(channel.channelId)} is locked to ${chat.activeModel.shortName}`
                : `This provider offers ${chat.slotMismatch.shortName}`}
            </strong>
            <p>
              {channel
                ? `This provider now serves ${chat.slotMismatch.name}. Start or branch a chat to use it, or settle this channel.`
                : `${draft ? "Your draft is here. " : ""}Change providers to use ${chat.activeModel.shortName}.`}
            </p>
            <div className="sc-row">
              {!channel ? (
                <button
                  className="sc-text-action"
                  onClick={() => chat.selectModel(chat.slotMismatch!.slot)}
                >
                  <Icon name="model" size={15} />
                  Use {chat.slotMismatch.shortName}
                </button>
              ) : (
                <>
                  <button
                    className="sc-text-action"
                    onClick={() => {
                      chat.newChatWithModel(chat.slotMismatch!.slot);
                      nav.go("stream");
                    }}
                  >
                    <Icon name="compose" size={15} />
                    New chat with {chat.slotMismatch.shortName}
                  </button>
                  {chat.current.turns.length > 0 && (
                    <button
                      className="sc-text-action"
                      onClick={() => {
                        chat.branchWithModel(chat.slotMismatch!.slot);
                        nav.go("stream");
                      }}
                    >
                      <Icon name="branch" size={15} />
                      Branch to {chat.slotMismatch.shortName}
                    </button>
                  )}
                </>
              )}
              <button className="sc-text-action" onClick={() => nav.show("model")}>
                {channel ? "Models & endpoints" : "Change provider"}
                <Icon name="down" className="sc-next" size={12} />
              </button>
            </div>
          </div>
        ) : unavailable ? (
          !home && unavailable
        ) : syncPending ? (
          <div className="sc-recovery" role="status">
            <strong>{chat.money.amount(TOP_UP)} {chat.money.unit} added on Stellar</strong>
            <p>Sync the provider balance to keep chatting.</p>
            <button className="sc-text-action" onClick={() => nav.show("topup")}>
              Sync balance
              <Icon name="send" size={15} />
            </button>
          </div>
        ) : chat.current.contextExceeded ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              Context limit exceeded
            </strong>
            <p>{chat.current.error || "This conversation exceeded the model’s context window."}</p>
            <div className="sc-row">
              <button className="sc-text-action" disabled={chat.busy} onClick={nav.newChat}>
                <Icon name="compose" size={15} />
                New chat
              </button>
              {chat.current.turns.length > 0 && (
                <button
                  className="sc-text-action"
                  disabled={chat.busy}
                  onClick={() => {
                    chat.branch(chat.current.turns.length);
                    nav.go("stream");
                  }}
                >
                  <Icon name="branch" size={15} />
                  Branch thread
                </button>
              )}
              <button className="sc-text-action" onClick={chat.clearError}>
                Dismiss
              </button>
            </div>
          </div>
        ) : chat.vaultNotice ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              This chat can’t continue here
            </strong>
            <p>{chat.vaultNotice}</p>
            <div className="sc-row">
              <button className="sc-text-action" disabled={chat.busy} onClick={nav.newChat}>
                <Icon name="compose" size={15} />
                New chat
              </button>
              <button className="sc-text-action" onClick={() => nav.show("vault")}>
                <Icon name="credits" size={15} />
                Vault
              </button>
            </div>
          </div>
        ) : retry && channel && !chat.current.chargeError ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              Channel open. Reply interrupted.
            </strong>
            <p>
              Your {budget} is in channel #{String(channel.channelId)}. Retry here to use the
              same deposit.
            </p>
            <button className="sc-text-action" onClick={() => nav.show("channel")}>
              Check connection
              <Icon name="send" size={15} />
            </button>
          </div>
        ) : (
          // A broken-off paid reply says so itself, but a message that failed after it doesn't. A free
          // one leaves the reason to this.
          (!missing || chat.lastTurn?.free || retry || chat.current.chargeError) && (
            <ChatError chat={chat} nav={nav} />
          )
        )}
        {free && <FreeLimit chat={chat} nav={nav} free={free} />}
        {free && chat.current.searchError && !chat.busy && (
          <div className="sc-recovery sc-search-fallback" role="status">
            <strong>
              <Icon name="search" size={16} />
              {chat.current.searchError.code === "free_search_quota_exceeded"
                ? "Free web search is out of quota for now"
                : "Web search is temporarily unavailable"}
            </strong>
            <p>
              {chat.hasUserInput
                ? "Your message wasn’t sent and no free reply was used. You can send it without search."
                : "No free reply was used. Turn off Search to ask normally."}
            </p>
            <div className="sc-row">
              {chat.hasUserInput && !free.blocked && (
                <button
                  type="button"
                  className="sc-text-action"
                  disabled={chat.busy}
                  onClick={() => {
                    chat.setWebSearch(false);
                    chat.clearSearchError();
                    if (chat.guarded) {
                      setDialog("sensitive");
                      return;
                    }
                    if (needsReview) setDialog("review");
                    else {
                      nav.clearMatch();
                      editor.clearUndo();
                      onFirstSend?.();
                      chat.sendWithoutSearch();
                    }
                  }}
                >
                  <Icon name="send" size={15} />
                  Send without search
                </button>
              )}
              <button
                type="button"
                className="sc-text-action"
                onClick={chat.clearSearchError}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}
        {free && chat.webSearchInfo?.enabled && chat.webSearch && !free.blocked && (
          <div className="sc-search-disclosure" role="status">
            <Icon name="search" size={15} />
            <p>
              {visibleAttachments.length > 0 && !draft.trim() ? (
                <>
                  Web search is on for this message — type a question to search{" "}
                  <strong>{chat.webSearchInfo.providerName}</strong> (attached files aren’t sent to
                  search).
                </>
              ) : (
                <>
                  Web search is on for this message — your question will be sent to{" "}
                  <strong>{chat.webSearchInfo.providerName}</strong>.
                  {visibleAttachments.length > 0 && " Attached files aren’t sent to search."}
                </>
              )}
              {chat.webSearchInfo.privacyUrl && (
                <>
                  {" "}
                  <a
                    href={chat.webSearchInfo.privacyUrl}
                    target="_blank"
                    rel="noopener noreferrer nofollow"
                  >
                    Privacy policy
                  </a>
                </>
              )}
            </p>
          </div>
        )}
        {chat.freeInstead && !chat.freeInstead.blocked && !chat.busy && (
          <button className="sc-flag" onClick={() => chat.payInstead(false)}>
            <Icon name="credits" size={16} />
            {freeLeft(chat.freeInstead)} · Use them instead
          </button>
        )}
        {!!chat.findings.length && (
          <button
            className="sc-flag"
            onClick={() => (chat.override ? chat.setOverride(false) : setDialog("sensitive"))}
          >
            <Icon name="guard" size={16} />
            {chat.override
              ? "Sharing sensitive text · Undo"
              : "Possible sensitive data · Review before sending"}
            <Icon name="down" className="sc-next" size={13} />
          </button>
        )}
        {settings.fraud && !chat.isRelay && (
          <button className="sc-flag" onClick={() => nav.show("dispute")}>
            <Icon name="dispute" size={16} />
            Test mismatch on next turn · Layer {settings.layer}, row {settings.row}
          </button>
        )}
        {needsFunds && !syncPending && !chat.busy && !channel && (
          <button className="sc-flag" onClick={() => nav.show("channel")}>
            <Icon name="plus" size={15} />
            {needsReview
              ? "Deposit enough for at least one token"
              : "Top up your vault to keep chatting"}
          </button>
        )}
      </div>
      <div className={`sc-glass${files.dragging ? " is-dropping" : ""}`}>
        <div className="sc-entry">
          {files.dragging && (
            <div className="sc-drop-banner" aria-live="polite">
              <Icon name="attach" size={17} />
              <span>Drop text, code, or PDF files to attach</span>
            </div>
          )}
          {visibleAttachments.length > 0 && (
            <ul className="sc-attachments" aria-label="Attached files">
              {visibleAttachments.map((file) => {
                const flagged = sensitiveFiles.has(file.id);
                return (
                  <li
                    key={file.id}
                    className={`sc-attachment-chip${flagged ? " is-sensitive" : ""}`}
                  >
                    <Icon name={flagged ? "attention" : "file"} size={15} />
                    <span className="sc-attachment-info">
                      <span className="sc-attachment-name" title={file.name}>
                        {file.name}
                      </span>
                      <small className="sc-attachment-meta">{formatFileMeta(file)}</small>
                    </span>
                    <button
                      type="button"
                      className="sc-attachment-remove"
                      aria-label={`Remove ${file.name}`}
                      title={`Remove ${file.name}`}
                      disabled={chat.busy || sendingDraft}
                      onClick={() => {
                        files.clearError();
                        chat.removeAttachment(file.id);
                      }}
                    >
                      <Icon name="close" size={13} />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="sc-writing">
            <textarea
              aria-label={`Message ${chat.activeModel.name}`}
              aria-describedby={unavailable ? providerStatusId : undefined}
              ref={input}
              rows={1}
              maxLength={12000}
              value={visibleDraft}
              readOnly={sendingDraft}
              placeholder={
                visibleAttachments.length
                  ? "Add a note about these files, or press Enter to send…"
                  : home
                    ? "Ask Starcast anything…"
                    : sendingDraft
                      ? channel || free || !needsReview
                        ? "Sending…"
                        : "Opening your chat…"
                      : "Ask a follow-up…"
              }
              onChange={(e) => {
                if (home) sendLight(0.45);
                editor.edit(e.target.value);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing && !e.repeat) {
                  e.preventDefault();
                  submit();
                }
              }}
            />
            {home && (
              <button
                className="sc-prompts"
                aria-label="Starter prompts"
                aria-haspopup="dialog"
                onClick={() => setDialog("prompts")}
              >
                <Icon name="prompts" size={16} />
                <span>Prompts</span>
              </button>
            )}
          </div>
          <div className="sc-entry-tools">
            <div className="sc-options">
              <ModelDropdown
                chat={chat}
                nav={nav}
                home={home}
                offline={offline || retrying}
              />
              {home && !free && !fromVault && (
                <button
                  title={`Change chat budget · ${budget} deposit`}
                  aria-label={`${budget} budget`}
                  className="sc-deposit"
                  onClick={() => nav.show("channel")}
                >
                  <Icon name="credits" size={17} />
                  <span>
                    {budget}
                    {digits.length <= 2 && <span className="sc-budget-label"> budget</span>}
                  </span>
                  <Icon name="down" size={13} />
                </button>
              )}
              {chat.supportsEffort && <EffortDropdown chat={chat} />}
              {free && chat.webSearchInfo?.enabled && (
                <button
                  type="button"
                  className={`sc-search-toggle${chat.webSearch ? " is-active" : ""}`}
                  aria-pressed={chat.webSearch}
                  disabled={chat.busy || chat.searchExhausted}
                  title={
                    chat.searchExhausted
                      ? "Today’s free web searches are used up — normal chat still works"
                      : chat.webSearch
                        ? "Web search is on for this message"
                        : "Search the web for this message (off by default)"
                  }
                  onClick={() => chat.setWebSearch(!chat.webSearch)}
                >
                  <Icon name="search" size={15} />
                  <span>Search</span>
                </button>
              )}
            </div>
            <div className="sc-tool-icons">
              <input
                ref={fileInput}
                type="file"
                multiple
                accept={ATTACH_ACCEPT}
                className="sr-only"
                tabIndex={-1}
                aria-label="Attach files input"
                disabled={chat.busy || sendingDraft}
                onChange={(e) => {
                  const selected = e.currentTarget.files;
                  if (selected?.length) void files.addFiles(selected);
                  e.currentTarget.value = "";
                }}
              />
              <button
                type="button"
                className="sc-tune sc-attach"
                aria-label={files.reading ? `Reading ${files.reading}` : "Attach files"}
                aria-busy={Boolean(files.reading)}
                title="Attach text, Markdown, CSV, code, or PDF files"
                disabled={chat.busy || sendingDraft || Boolean(files.reading)}
                onClick={() => fileInput.current?.click()}
              >
                <Icon
                  name={files.reading ? "loading" : "attach"}
                  className={files.reading ? "sc-spin" : ""}
                  size={18}
                />
              </button>
              <button
                className="sc-tune"
                aria-label="Chat settings"
                title="Reply limit and dispute test"
                onClick={() => nav.show("settings")}
              >
                <Icon name="tune" size={18} />
              </button>
            </div>
            {chat.streamId ? (
              <button className="sc-button sc-stop" onClick={chat.stop}>
                <Icon name="stop" size={16} />
                {!chat.stopping ? "Stop" : chat.lastTurn?.open ? "Don’t wait" : "Force stop"}
              </button>
            ) : (
              <button
                className={`sc-primary sc-send${compactSend ? " sc-send-icon" : needsReview && !home ? " sc-branch-send" : ""}`}
                disabled={disabled}
                aria-describedby={unavailable ? providerStatusId : undefined}
                onClick={submit}
                title={
                  chat.checking
                    ? "Checking provider rate…"
                    : files.reading
                      ? `Reading ${files.reading}…`
                      : offline
                        ? "Reconnect to the provider to continue"
                        : chat.guarded
                          ? "Review sensitive text"
                          : !chat.hasUserInput
                            ? "Type a message or attach a file to begin"
                            : "Enter to continue · Shift+Enter adds a line"
                }
              >
                {chat.busy ? (
                  <>
                    <Icon className="sc-spin" name="loading" size={16} />
                    <span className={compactSend ? "sr-only" : undefined}>Working…</span>
                  </>
                ) : (
                  <>
                    <span className={compactSend ? "sr-only" : undefined}>
                      {chat.guarded
                        ? "Review"
                        : needsReview && !free
                          ? "Review cost"
                          : retry
                            ? "Retry"
                            : "Send"}
                    </span>
                    <Icon name="send" size={compactSend ? 21 : 16} />
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="sc-terms sc-split">
        {onExplore && (!unavailable || chat.activeWorkerUrl === DEFAULT_OPML_WORKER_URL) ? (
          <button
            title={
              chat.price && !free ? `${chat.rateLabel} / token · Models & pricing` : "Models & pricing"
            }
            onClick={() => onExplore("models")}
          >
            <Icon name={unavailable || most ? "price" : "spark"} size={16} />
            {unavailable
              ? "View pricing"
              : free
                ? `${freeLeft(free)}. No card needed.`
                : mostLabel || "Free test USDC. No card needed."}
          </button>
        ) : free ? (
          <button onClick={() => nav.show("free")}>
            <Icon name="spark" size={16} />
            Free replies from this relay
          </button>
        ) : (
          <button
            title={chat.price ? `${chat.rateLabel} / token` : undefined}
            onClick={() => nav.show(chat.price ? "channel" : "model")}
          >
            <Icon name="price" size={16} />
            {chat.price
              ? mostLabel || priceLabel(chat.price, chat.money)
              : chat.checking
                ? "Checking rate…"
                : chat.slotMismatch
                  ? `Serves ${chat.slotMismatch.shortName} · Switch model`
                  : "Rate unavailable"}
          </button>
        )}
        {onExplore ? (
          <button
            title="The AI provider can read your messages"
            onClick={() => onExplore("privacy")}
          >
            <Icon name="guard" size={16} />
            Who can read this?
          </button>
        ) : (
          <button title="The GPU host can read your messages" onClick={() => nav.show("privacy")}>
            <Icon name="guard" size={16} />
            <span>Privacy and data</span>
            <Icon name="down" size={12} className="sc-next" />
          </button>
        )}
      </div>
      {home && unavailable}
    </div>
  );
}
