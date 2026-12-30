import { type FormEvent, memo, type Ref, type RefObject, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { V2ChatHook } from "../hooks/useV2Chat.js";
import { offerTerms } from "../lib/market.js";
import { Ic } from "./icons.js";
import { Price } from "./Price.js";
import { services } from "./services.js";
import type { Obstacle, Remedy } from "./words.js";

export interface ComposerHandle {
  focus: () => void;
  /** Puts `text` into the box in place of what is there, to be edited and sent again. */
  draft: (text: string) => void;
  /** Selecting a new recipient starts a separate chat. Bring only unsent words across. */
  carryDraft: (carry: boolean) => void;
}

interface ComposerProps {
  ref: Ref<ComposerHandle>;
  /** Each chat keeps what was typed and not sent, until the window is closed. */
  chatId: string | null;
  drafts: ReturnType<typeof useDrafts>;
  hasPaymentPending: boolean;
  buyer: Pick<V2ChatHook, "canSend" | "selectedOffering" | "reviewedTerms" | "reviewTerms" | "quote" |
    "outputLimit" | "setOutputLimit" | "sendMessage">;
  /** The chat on show is getting a reply. */
  isReplying: boolean;
  obstacle: Obstacle | null;
  /** False if this Mac did not take the last change. */
  isSaved: boolean;
  modelName: string | null;
  stale: boolean;
  isLoadingModels: boolean;
  /** Null for a model without that setting. */
  effort: string | null;
  isEncrypted: boolean | null;
  modelButton: RefObject<HTMLButtonElement | null>;
  effortButton: RefObject<HTMLButtonElement | null>;
  openPicker: "models" | "effort" | null;
  onPicker: (picker: "models" | "effort") => void;
  onReload: () => void;
  onStop: () => void;
  onRemedy: (remedy: Remedy) => void;
}

const NEW_CHAT = "";
interface Draft {
  text: string;
  terms: string | null;
  /** The check just before sending declined this route. Keep it blocked even if the list hasn't caught up. */
  declined?: boolean;
}

/** Kept in memory above the setup sheet. A setup retry must never submit or erase a draft. */
export function useDrafts() {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [carried, setCarried] = useState<string | null>(null);
  const forget = (id?: string) => {
    if (!id || carried === id) setCarried(null);
    setDrafts(all => {
      if (!id) return {};
      const remaining = { ...all };
      delete remaining[id];
      return remaining;
    });
  };
  return { drafts, setDrafts, carried, setCarried, forget };
}

export const Composer = memo(function Composer(props: ComposerProps) {
  const { ref, chatId, buyer, isReplying, obstacle, isEncrypted, effort, openPicker } = props;
  const { drafts, setDrafts, carried, setCarried } = props.drafts;
  const box = useRef<HTMLTextAreaElement>(null);
  const draftId = chatId ?? carried ?? NEW_CHAT;
  const draft = drafts[draftId];
  const text = draft?.text ?? "";
  const hasText = text.trim() !== "";
  const item = buyer.selectedOffering;
  const terms = useMemo(() => item && offerTerms(item), [item]);
  // Settlement may change the active channel without changing the text.
  const quote = useMemo(() => isReplying && !hasText ? null : buyer.quote(text),
    [buyer.quote, buyer.canSend, props.hasPaymentPending, isReplying, hasText, text]);
  // A picker selection can reset the hook's terms. A draft already written for another
  // seller keeps its own review until the user accepts the change.
  const changed = !!item && ((buyer.reviewedTerms !== null && buyer.reviewedTerms !== terms)
    || (hasText && (!!draft?.declined || (!!draft?.terms && draft.terms !== terms))));
  const setText = (next: string) => setDrafts((all) => ({
    ...all, [draftId]: { ...(next.trim() && draft?.text.trim() ? draft : { terms }), text: next },
  }));
  const accept = () => {
    buyer.reviewTerms();
    setDrafts(all => ({ ...all, [draftId]: { text, terms } }));
  };

  useImperativeHandle(ref, () => ({
    focus: () => box.current?.focus(),
    carryDraft: carry => setCarried(carry && hasText ? draftId : null),
    draft: (next) => {
      setDrafts((all) => ({ ...all, [draftId]: { text: next, terms } }));
      box.current?.focus();
    },
  }), [draftId, terms, hasText]);
  useLayoutEffect(() => { if (chatId !== null) setCarried(null); }, [chatId]);

  // As high as its text, up to a limit in the style sheet.
  useLayoutEffect(() => {
    const element = box.current!;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);

  const isReady = buyer.canSend && !props.stale && !props.hasPaymentPending && obstacle === null && hasText && !changed && !!quote && !quote.error;
  const send = (event?: FormEvent) => {
    event?.preventDefault();
    if (!isReady) return;
    const { chats } = services();
    const before = chats.getSnapshot();
    if (before.streamingThreadId || before.activeThreadId !== chatId) return;
    const sent = buyer.sendMessage(text, quote);
    // ChatEngine publishes the accepted turn synchronously, including a new chat's ID.
    const state = chats.getSnapshot();
    const target = state.streamingThreadId;
    if (!target) {
      // The signed price or the lock can expire between rendering and pressing Enter.
      // Nothing left the app, so the existing draft stays in place.
      void sent.then(accepted => { if (!accepted) props.onReload(); });
      return;
    }
    const reply = state.threads.find(t => t.id === target)?.messages.at(-1);
    setText("");
    void sent.then(accepted => {
      if (!accepted) {
        setDrafts(all => all[draftId]?.text ? all : { ...all, [draftId]: { text, terms } });
        return;
      }
      const thread = chats.getSnapshot().threads.find(t => t.id === target);
      const result = thread?.messages.find(m => m.id === reply?.id);
      if (!result?.error || result.receipt || result.text || result.reasoning) return;
      const declined = ["price_changed", "encryption_refused", "encryption_key_rotated", "route_unavailable"].includes(result.error.code);
      // Never overwrite a newer draft and never send it again automatically.
      setDrafts(all => all[target]?.text ? all : { ...all, [target]: { text, terms, declined } });
      if (declined) props.onReload();
    });
  };

  return (
    <div className="ask column">
      {!props.isSaved && (
        <div className="box need" role="alert"><span>The latest changes couldn’t be saved. Delete a chat to make room.</span></div>
      )}
      {obstacle && (
        <div className="box need" role="status">
          <span>{obstacle.text}</span>
          {obstacle.remedy && (
            <button type="button" className="btn" onClick={() => props.onRemedy(obstacle.remedy!.does)}>{obstacle.remedy.label}</button>
          )}
        </div>
      )}
      {item && quote && <Price item={item} quote={quote} hasText={hasText} changed={changed}
        outputLimit={buyer.outputLimit} setOutputLimit={buyer.setOutputLimit}
        stale={props.stale} onAccept={accept} onReload={props.onReload} />}
      <form className="box" onSubmit={send}>
        <textarea ref={box} rows={1} dir="auto" placeholder="Message Starcast" aria-label="Message" value={text} autoFocus
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            send();
          }} />
        <div className="controls">
          <button ref={props.modelButton} type="button" className="pick" aria-haspopup="dialog" title="Choose a model"
            aria-expanded={openPicker === "models"} onClick={() => props.onPicker("models")}>
            <Ic name="model" size={15} />
            <span>{props.modelName ?? (props.isLoadingModels ? "Loading models…" : "Choose a model")}</span>
            <Ic name="down" size={11} />
          </button>
          <button ref={props.effortButton} type="button" className="pick" aria-haspopup="dialog" disabled={effort === null}
            title={effort === null ? "This model doesn’t support reasoning controls" : "How much reasoning the model uses"}
            aria-expanded={openPicker === "effort"} onClick={() => props.onPicker("effort")}>
            <Ic name="spark" size={14} />
            <span>{effort === null || effort === "Auto" ? "Effort" : effort}</span>
            <Ic name="down" size={11} />
          </button>
          {isEncrypted && <span className="lock"><Ic name="guard" size={14} />Encrypted</span>}
          {isReplying ? (
            <button type="button" className="go" aria-label="Stop" title="Stop" onClick={props.onStop}><Ic name="stop" size={15} /></button>
          ) : (
            <button type="submit" className="go" aria-label="Send" title="Send" disabled={!isReady}><Ic name="send" /></button>
          )}
        </div>
      </form>
    </div>
  );
});
