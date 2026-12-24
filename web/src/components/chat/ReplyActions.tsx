import { useState } from "react";
import { formatStroopsToXlm as xlm } from "../../config/contracts";
import { replyCap, type ChatTurn } from "../../lib/mppChat";
import type { ChatController } from "../../lib/useChats";
import { DismissButton, Fact, Sheet } from "../Controls";
import { Icon, type IconName } from "../Icon";
import type { Navigation } from "./navigation";

export function ReplyActions({
  chat,
  nav,
  turn,
  index,
}: {
  chat: ChatController;
  nav: Navigation;
  turn: ChatTurn;
  index: number;
}) {
  const [dialog, setDialog] = useState<"actions" | "regenerate" | "continue" | null>(null);
  const latest = turn === chat.lastTurn;
  const repeat = latest && (chat.open || chat.isFreeMode) && chat.canRepeat;
  const cap = replyCap(chat.current.settings.maxTokens, chat.price, chat.remaining);
  const close = () => setDialog(null);
  function branch() {
    if (chat.busy) return;
    chat.branch(index + 1);
    nav.go("stream");
  }
  function inspect() {
    close();
    nav.inspect(turn.streamId, "vouchers");
  }
  const actions: { label: string; icon: IconName; run: () => void }[] = [];
  if (repeat) {
    actions.push(
      { label: "Regenerate", icon: "again", run: () => setDialog("regenerate") },
      { label: "Continue response", icon: "onward", run: () => setDialog("continue") },
    );
  }
  actions.push(
    { label: "Branch from here", icon: "branch", run: branch },
    { label: "Hashes and vouchers", icon: "voucher", run: inspect },
  );
  return (
    <>
      {actions.map(({ label, icon, run }) => (
        <button
          key={label}
          type="button"
          className="sc-icon-button sc-desktop-only sc-hint"
          disabled={chat.busy && icon === "branch"}
          onClick={run}
          aria-label={label}
          aria-haspopup={icon === "branch" ? undefined : "dialog"}
        >
          <Icon name={icon} size={16} />
        </button>
      ))}
      <button
        className="sc-icon-button sc-phone-only"
        aria-label="Reply actions"
        aria-haspopup="dialog"
        onClick={() => setDialog("actions")}
      >
        <Icon name="more" size={18} />
      </button>
      {dialog === "actions" ? (
        <Sheet title={`Reply ${index + 1}`} compact onClose={close} icon="stream">
          <div className="sc-settings-links">
            {actions.map(({ label, icon, run }) => (
              <button
                key={label}
                className="sc-panel-link"
                disabled={chat.busy && icon === "branch"}
                onClick={run}
              >
                <Icon name={icon} size={17} /> {label} <span />
                <Icon name="down" className="sc-next" size={13} />
              </button>
            ))}
          </div>
        </Sheet>
      ) : (
        dialog && (
          <Sheet
            key={dialog}
            compact
            onClose={close}
            title={dialog === "regenerate" ? "Regenerate reply?" : "Continue this reply?"}
            icon={dialog === "regenerate" ? "again" : "onward"}
          >
            <p>
              {dialog === "regenerate"
                ? "Ask the same question again. Both replies and their costs stay in this chat."
                : "Ask the model to pick up where it left off. This adds a new reply to your chat."}
              {chat.current.draft.trim() && " Your draft stays in the composer."}
            </p>
            {chat.isFreeMode ? (
              <dl>
                <Fact label="Tier">
                  {chat.freeWalletUnlocked ? "Free · Wallet (0 XLM)" : "Free · Guest (0 XLM)"}
                </Fact>
                <Fact label="Cost">
                  <span className="sc-mint">Free</span>
                </Fact>
              </dl>
            ) : (
              <dl>
                <Fact label="Channel balance">{xlm(chat.remaining)} XLM</Fact>
                <Fact label="Available for this reply">{String(cap / chat.price)} tokens</Fact>
                <Fact label="Maximum extra cost">
                  <span className="sc-mint">{xlm(cap)} XLM</span>
                </Fact>
              </dl>
            )}
            <div className="sc-actions">
              <DismissButton className="sc-text-action">Cancel</DismissButton>
              <button
                className="sc-primary"
                disabled={!repeat}
                onClick={() => {
                  close();
                  nav.clearMatch();
                  chat.send(undefined, dialog);
                }}
              >
                {dialog === "regenerate" ? "Regenerate reply" : "Continue reply"}{" "}
                <Icon name="send" size={16} />
              </button>
            </div>
          </Sheet>
        )
      )}
    </>
  );
}
