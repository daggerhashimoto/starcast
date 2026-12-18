import { useLayoutEffect, useRef, useState } from "react";
import { MPP_STREAM_PRESETS } from "../../config/benchmarks";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import type { ChatController } from "../../lib/useChats";
import { Icon, type IconName } from "../Icon";
import { Sheet } from "../Controls";
import { PriceReview, SensitiveReview, FirstMessage, amount } from "./FirstMessage";
import type { DraftActions } from "./useDraftActions";
import type { Navigation } from "./navigation";

const starters: { label: string; icon: IconName; prompt: string }[] = [
  {
    label: "Explain payment channels",
    icon: "channel",
    prompt: "How do Stellar payment channels work?",
  },
  { label: "Review a Soroban contract", icon: "audit", prompt: MPP_STREAM_PRESETS[0].prompt },
  { label: "Poseidon2", icon: "proof", prompt: MPP_STREAM_PRESETS[2].prompt },
  { label: "INT8", icon: "math", prompt: MPP_STREAM_PRESETS[3].prompt },
];

export { amount };
export const quickPrompts = starters.slice(0, 2);
export function ChatError({ chat, nav }: { chat: ChatController; nav: Navigation }) {
  if (!chat.current.error) return null;
  return (
    <div className="sc-error" role="alert">
      <Icon name="attention" size={17} />
      <div>
        {chat.current.error}
        <div className="sc-row">
          <button onClick={() => nav.show("config")}>Settings</button>
          {chat.current.channel && (
            <button onClick={() => nav.show("channel")}>Channel details</button>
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
  home?: boolean;
  editor: DraftActions;
  offline?: boolean;
  onFirstSend?: () => void;
}

export function Composer({ chat, nav, home = false, editor, offline, onFirstSend }: ComposerProps) {
  const { input } = editor;
  const [dialog, setDialog] = useState<"review" | "retiring" | "prompts" | "sensitive" | null>(
    null,
  );
  const close = () => setDialog(null);
  const { draft, settings, channel } = chat.current;
  const visibleDraft = chat.pendingPrompt ? "" : draft;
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
      frame = 0;
    const resize = new ResizeObserver(() => {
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
  }, [visibleDraft, input]);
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
    if (home) setDialog("retiring");
    editor.clearUndo();
    onFirstSend?.();
    chat.send(home ? chat.price : undefined);
  }
  function submit() {
    if (chat.busy || offline || chat.checking) return;
    if (chat.guarded) {
      setDialog("sensitive");
      return;
    }
    if (!draft.trim()) {
      input.current?.focus();
      return;
    }
    if (home) setDialog("review");
    else send();
  }
  const needsFunds = chat.remaining < chat.price;
  const { retry, syncPending } = chat.current;
  const missing = !!chat.lastTurn && !chat.lastTurn.receipt && !chat.streamId;
  const disabled =
    chat.busy || chat.checking || offline || (!home && !chat.canSend && !chat.guarded);
  return (
    <div className={`sc-composer${home ? " is-home" : ""}`}>
      {editor.dialog}
      {dialog === "prompts" && (
        <Sheet title="Starter prompts" icon="prompts" compact onClose={close}>
          <div className="sc-prompt-list">
            {starters.map((item) => (
              <button
                key={item.label}
                aria-label={item.label}
                aria-pressed={draft === item.prompt}
                onClick={() => {
                  close();
                  editor.reuse(item.prompt);
                }}
              >
                <Icon name={item.icon} size={19} />
                <span>
                  <strong>{item.label}</strong>
                  {item.prompt}
                </span>
              </button>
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
            setDialog("review");
          }}
        />
      ) : (
        (dialog === "review" || dialog === "retiring") && (
          <FirstMessage
            retiring={dialog === "retiring"}
            chat={chat}
            onClose={close}
            confirm={send}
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
        {offline ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              Provider unavailable
            </strong>
            <p>{draft ? "Your draft is here. " : ""}No deposit was made.</p>
            <div className="sc-row">
              <button className="sc-text-action" onClick={chat.refresh}>
                <Icon name="refresh" size={15} />
                Retry connection
              </button>
              <button className="sc-text-action" onClick={() => nav.show("config")}>
                Change provider
                <Icon name="down" className="sc-next" size={12} />
              </button>
            </div>
          </div>
        ) : syncPending ? (
          <div className="sc-recovery" role="status">
            <strong>2 XLM added on Stellar</strong>
            <p>Sync the provider balance to keep chatting.</p>
            <button className="sc-text-action" onClick={() => nav.show("topup")}>
              Sync balance
              <Icon name="send" size={15} />
            </button>
          </div>
        ) : retry && channel ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              Channel open. Reply interrupted.
            </strong>
            <p>
              Your {amount(chat.deposit)} XLM is in channel #{String(channel.channelId)}. Retry here
              to use the same deposit.
            </p>
            <button className="sc-text-action" onClick={() => nav.show("channel")}>
              Check connection
              <Icon name="send" size={15} />
            </button>
          </div>
        ) : (
          !missing && <ChatError chat={chat} nav={nav} />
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
        {settings.fraud && (
          <button className="sc-flag" onClick={() => nav.show("dispute")}>
            <Icon name="dispute" size={16} />
            Test mismatch on next turn · Layer {settings.layer}, row {settings.row}
          </button>
        )}
        {needsFunds &&
          !syncPending &&
          !chat.busy &&
          (channel ? (
            <div className="sc-low" role="status">
              <strong>
                <Icon name="channel" size={17} />
                Channel balance used up
              </strong>
              <p>
                {chat.lastTurn && `The last reply used ${chat.lastTurn.tokens} tokens. `}Review a
                top-up to keep chatting{chat.lastTurn?.receipt ? " or settle this channel" : ""}.
              </p>
              <div className="sc-split">
                {chat.lastTurn?.receipt && (
                  <button className="sc-button" onClick={() => nav.show("settle")}>
                    Settle
                  </button>
                )}
                <button className="sc-primary" onClick={() => nav.show("topup")}>
                  Review top-up
                  <Icon name="send" size={16} />
                </button>
              </div>
            </div>
          ) : (
            <button className="sc-flag" onClick={() => nav.show("channel")}>
              <Icon name="plus" size={15} />
              Deposit enough for at least one token
            </button>
          ))}
      </div>
      <div className="sc-glass">
        <div className="sc-entry">
          <div className="sc-writing">
            <textarea
              aria-label="Message Qwen3"
              ref={input}
              rows={1}
              maxLength={12000}
              value={visibleDraft}
              readOnly={!!chat.pendingPrompt}
              placeholder={
                home
                  ? "Ask a question…"
                  : chat.pendingPrompt
                    ? "Opening your chat…"
                    : "Ask a follow-up…"
              }
              onChange={(e) => editor.edit(e.target.value)}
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
                <Icon name="down" size={13} />
              </button>
            )}
          </div>
          <div className="sc-entry-tools sc-split">
            <div className="sc-options">
              <button
                title={offline ? "Provider offline · View details" : "Model and provider"}
                onClick={() => nav.show("model")}
              >
                <Icon name="model" size={19} />
                Qwen3
                <small className={offline ? "sc-offline" : undefined}>
                  {offline ? "Offline" : "30B"}
                </small>
                <Icon name="down" size={13} />
              </button>
              <i className="sc-divider" />
              {home && (
                <>
                  <button
                    title={`Set deposit · ${amount(chat.deposit)} XLM`}
                    className="sc-deposit"
                    onClick={() => nav.show("channel")}
                  >
                    <Icon name="channel" size={17} />
                    <span>{amount(chat.deposit)} XLM</span>
                    <Icon name="down" size={13} />
                  </button>
                  <i className="sc-divider" />
                </>
              )}
              <button
                aria-label="Chat settings"
                title="Tokens, vouchers and dispute test"
                onClick={() => nav.show("settings")}
              >
                <Icon name="tune" size={17} />
                {!home && <span className="sc-desktop-only">Settings</span>}
              </button>
            </div>
            {chat.streamId ? (
              <button className="sc-button sc-stop" onClick={chat.stop} disabled={chat.stopping}>
                <Icon name="stop" size={16} />
                {chat.stopping ? "Stopping…" : "Stop"}
              </button>
            ) : (
              <button
                className="sc-primary sc-send"
                disabled={disabled}
                onClick={submit}
                title={
                  chat.guarded
                    ? "Review sensitive text"
                    : !draft.trim()
                      ? "Type a message to begin"
                      : "Enter to continue · Shift+Enter adds a line"
                }
              >
                {chat.busy ? (
                  <>
                    <Icon className="sc-spin" name="loading" size={16} />
                    Working…
                  </>
                ) : (
                  <>
                    {chat.guarded ? "Review" : home ? "Review deposit" : retry ? "Retry" : "Send"}
                    <Icon name="send" size={16} />
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="sc-terms sc-split">
        <button onClick={() => nav.show("channel")}>
          <Icon name="price" size={16} />
          {xlm(chat.price)} XLM / token
        </button>
        <button title="The GPU host can read your messages" onClick={() => nav.show("privacy")}>
          <Icon name="guard" size={16} />
          <span className="sc-desktop-only">
            {home ? "The GPU host can read this chat" : "Privacy and data"}
          </span>
          <span className="sc-phone-only">{home ? "Host can read chat" : "Privacy"}</span>
          <Icon name="down" size={12} className="sc-next" />
        </button>
      </div>
    </div>
  );
}
