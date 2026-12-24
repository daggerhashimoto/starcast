import { useLayoutEffect, useRef, useState } from "react";
import { MPP_STREAM_PRESETS } from "../../config/benchmarks";
import type { ChatController } from "../../lib/useChats";
import { Icon, type IconName } from "../Icon";
import { Sheet } from "../Controls";
import { PriceReview, SensitiveReview, FirstMessage, amount } from "./FirstMessage";
import { ModelDropdown } from "./ModelDropdown";
import type { DraftActions } from "./useDraftActions";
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
    label: "Write a unit test",
    icon: "unitTest",
    prompt:
      "Write a test for a CSV export job. A retry with the same job ID should create only one file.",
  },
  { label: "Review a Soroban contract", icon: "audit", prompt: MPP_STREAM_PRESETS[0].prompt },
  {
    label: "Draft a release note",
    icon: "compose",
    prompt:
      "Write a one-line release note for this fix. Retrying a timed-out CSV export now resumes the original job and avoids duplicate files.",
  },
  {
    label: "Explain payment channels",
    icon: "channel",
    prompt: "How do Stellar payment channels work?",
  },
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
          {chat.current.channel ? (
            <button onClick={() => nav.show("channel")}>Channel details</button>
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
  offline?: boolean;
  onExplore?: (section: "pricing" | "privacy") => void;
  onFirstSend?: () => void;
}

export function Composer({ chat, nav, editor, offline, onExplore, onFirstSend }: ComposerProps) {
  const home = !!onExplore;
  const { input } = editor;
  const [dialog, setDialog] = useState<"review" | "retiring" | "prompts" | "sensitive" | null>(
    null,
  );
  const close = () => setDialog(null);
  const { draft, settings, channel } = chat.current;
  const budget = amount(chat.deposit);
  const wideBudget = home && budget.length > 9;
  const sendingDraft = !!chat.pendingPrompt && !chat.pendingAction;
  const visibleDraft = sendingDraft ? "" : draft;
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
    nav.clearMatch();
    if (onFirstSend && !chat.isFreeMode) setDialog("retiring");
    else close();
    editor.clearUndo();
    onFirstSend?.();
    chat.send(!channel && !chat.isFreeMode ? chat.price : undefined);
  }
  function submit() {
    if (chat.busy || offline || !!chat.slotMismatch || chat.checking) return;
    if (chat.guarded) {
      setDialog("sensitive");
      return;
    }
    if (!draft.trim()) {
      input.current?.focus();
      return;
    }
    if (!channel && chat.isFreeMode) {
      if (chat.freeQuotaBlocked) return;
      send();
      return;
    }
    if (!channel) setDialog("review");
    else send();
  }
  const needsFunds = !chat.isFreeMode && chat.remaining < chat.price;
  const { retry, syncPending } = chat.current;
  const missing = !!chat.lastTurn && !chat.lastTurn.receipt && !chat.streamId;
  const disabled =
    chat.busy ||
    chat.checking ||
    offline ||
    !!chat.slotMismatch ||
    !draft.trim() ||
    (chat.isFreeMode && chat.freeQuotaBlocked) ||
    (!home && !chat.canSend && !chat.guarded);
  const freeTurnsRemaining =
    chat.freeQuota?.turns_remaining ??
    (chat.freeWalletUnlocked ? chat.freeModelWalletLimit : chat.freeModelGuestLimit);
  const freeTurnsLimit =
    chat.freeQuota?.turns_limit ??
    (chat.freeWalletUnlocked ? chat.freeModelWalletLimit : chat.freeModelGuestLimit);
  const walletDailyLimit = chat.freeQuota?.wallet_turns_limit ?? chat.freeModelWalletLimit;
  const unavailable = offline && (
    <div className="sc-recovery sc-provider-offline" role="alert">
      <strong>
        <Icon name="attention" size={16} />
        Provider unavailable
      </strong>
      <p>{draft ? "Your draft is here. " : ""}No deposit was made.</p>
      <div className="sc-row">
        <button className="sc-text-action" aria-label="Retry connection" onClick={chat.refresh}>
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
        {chat.slotMismatch ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              {channel
                ? `Channel #${String(channel.channelId)} is bound to ${chat.activeModel.shortName} (Slot #${chat.activeModel.slot})`
                : `This provider offers ${chat.slotMismatch.shortName}`}
            </strong>
            <p>
              {channel
                ? `This gateway is now serving ${chat.slotMismatch.name} (Slot #${chat.slotMismatch.slot}). Start or branch a chat to use it, or settle this channel.`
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
        ) : offline ? (
          !home && unavailable
        ) : syncPending ? (
          <div className="sc-recovery" role="status">
            <strong>2 XLM added on Stellar</strong>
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
        ) : retry && channel ? (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="attention" size={16} />
              Channel open. Reply interrupted.
            </strong>
            <p>
              Your {budget} XLM is in channel #{String(channel.channelId)}. Retry here to use the
              same deposit.
            </p>
            <button className="sc-text-action" onClick={() => nav.show("channel")}>
              Check connection
              <Icon name="send" size={15} />
            </button>
          </div>
        ) : (
          !missing && <ChatError chat={chat} nav={nav} />
        )}
        {chat.isFreeMode && (chat.freeQuotaBlocked || chat.freeQuotaError) && (
          <div className="sc-recovery" role="alert">
            <strong>
              <Icon name="spark" size={16} />
              {chat.freeQuotaError?.code === "free_global_cap_reached" ||
              chat.freeQuota?.global_cap_reached
                ? "Daily free capacity reached"
                : !chat.freeWalletUnlocked
                  ? "Free guest turns used for today"
                  : "Free daily wallet quota reached"}
            </strong>
            <p>
              {chat.freeQuotaError?.message ||
                (!chat.freeWalletUnlocked
                  ? `Unlock ${walletDailyLimit} free daily turns with your Stellar wallet (zero XLM needed), or open a paid MPP channel.`
                  : "Open a Stellar MPP channel to keep streaming without daily limits.")}
            </p>
            <div className="sc-row">
              {!chat.freeWalletUnlocked &&
                chat.freeQuotaError?.code !== "free_global_cap_reached" &&
                !chat.freeQuota?.global_cap_reached && (
                  <button
                    type="button"
                    className="sc-primary"
                    disabled={chat.freeUnlockBusy || chat.busy}
                    onClick={() => void chat.unlockFreeWallet()}
                  >
                    <Icon name="wallet" size={15} />
                    {chat.freeUnlockBusy
                      ? "Unlocking…"
                      : `Unlock ${walletDailyLimit} free turns/day (0 XLM)`}
                  </button>
                )}
              <button
                type="button"
                className="sc-text-action sc-mint"
                disabled={chat.busy}
                onClick={() => {
                  chat.setForcePaidChannel(true);
                  chat.clearFreeQuotaError();
                  if (draft.trim()) setDialog("review");
                }}
              >
                Open paid MPP channel
                <Icon name="send" size={14} />
              </button>
            </div>
          </div>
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
            Deposit enough for at least one token
          </button>
        )}
      </div>
      <div className="sc-glass">
        <div className="sc-entry">
          <div className="sc-writing">
            <textarea
              aria-label={`Message ${chat.activeModel.name}`}
              ref={input}
              rows={1}
              maxLength={12000}
              value={visibleDraft}
              readOnly={sendingDraft}
              placeholder={
                home
                  ? "Ask Starcast anything…"
                  : sendingDraft
                    ? channel
                      ? "Sending…"
                      : "Opening your chat…"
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
            <div
              className={home && budget.length > 4 ? "sc-options has-precise-budget" : "sc-options"}
            >
              <ModelDropdown
                chat={chat}
                nav={nav}
                home={home}
                offline={offline}
                compactIcon={wideBudget}
              />
              <i className="sc-divider" />
              {home && !chat.isFreeMode && (
                <>
                  <button
                    title={`Change chat budget · ${budget} XLM deposit`}
                    aria-label={`${budget} XLM budget`}
                    className="sc-deposit"
                    onClick={() => nav.show("channel")}
                  >
                    {!wideBudget && <Icon name="credits" size={17} />}
                    <span>
                      {budget} XLM
                      {budget.length <= 2 && <span className="sc-budget-label"> budget</span>}
                    </span>
                    <Icon name="down" size={13} />
                  </button>
                  <i className="sc-divider" />
                </>
              )}
              {!channel && chat.isFreeMode && !chat.freeWalletUnlocked && !chat.freeQuotaBlocked && (
                <>
                  <button
                    type="button"
                    className="sc-deposit sc-free-pill"
                    title={`Sign off-chain with your Stellar wallet to unlock ${walletDailyLimit} free daily turns (no XLM required)`}
                    disabled={chat.freeUnlockBusy || chat.busy}
                    onClick={() => void chat.unlockFreeWallet()}
                  >
                    <Icon name="spark" size={16} />
                    <span>
                      {chat.freeUnlockBusy ? (
                        "Unlocking…"
                      ) : (
                        <>
                          <span className="sc-desktop-only">Free · </span>
                          {freeTurnsRemaining}/{freeTurnsLimit}
                        </>
                      )}
                    </span>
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
              <button className="sc-button sc-stop" onClick={chat.stop}>
                <Icon name="stop" size={16} />
                {chat.stopping ? "Force stop" : "Stop"}
              </button>
            ) : (
              <button
                className={"sc-primary sc-send" + (!channel && !home ? " sc-branch-send" : "")}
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
                    {chat.guarded
                      ? "Review"
                      : !channel && chat.isFreeMode
                        ? "Send free"
                        : !channel
                          ? "Review cost"
                          : retry
                            ? "Retry"
                            : "Send"}
                    <Icon name="send" size={16} />
                  </>
                )}
              </button>
            )}
          </div>
        </div>
      </div>
      <div className="sc-terms sc-split">
        {chat.isFreeMode && !offline ? (
          !chat.freeWalletUnlocked ? (
            <button
              type="button"
              disabled={chat.freeUnlockBusy || chat.busy}
              title={`Sign off-chain with your Stellar wallet for ${walletDailyLimit} free turns/day (0 XLM)`}
              onClick={() => void chat.unlockFreeWallet()}
            >
              <Icon name="spark" size={16} />
              {freeTurnsRemaining}/{freeTurnsLimit} free guest turns · Unlock {walletDailyLimit}/day
              with wallet (0 XLM)
            </button>
          ) : (
            <button
              type="button"
              title="Switch to a paid Stellar MPP channel for uncapped streaming"
              onClick={() => {
                chat.setForcePaidChannel(true);
                chat.clearFreeQuotaError();
              }}
            >
              <Icon name="spark" size={16} />
              {freeTurnsRemaining}/{freeTurnsLimit} free wallet turns today · Zero XLM needed
            </button>
          )
        ) : onExplore && !offline ? (
          <button
            title={chat.price ? `${chat.rateLabel} / token · See pricing` : "See pricing"}
            onClick={() => onExplore("pricing")}
          >
            <Icon name="spark" size={16} />
            Free test XLM. No card needed.
          </button>
        ) : (
          <button onClick={() => nav.show(chat.price ? "channel" : "model")}>
            <Icon name="price" size={16} />
            {chat.price
              ? chat.rateLabel + " / token"
              : chat.checking
                ? "Checking rate…"
                : chat.slotMismatch
                  ? `Slot #${chat.slotMismatch.slot} live · Switch model`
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
            <span className="sc-desktop-only">Privacy and data</span>
            <span className="sc-phone-only">Privacy</span>
            <Icon name="down" size={12} className="sc-next" />
          </button>
        )}
      </div>
      {home && unavailable}
    </div>
  );
}
