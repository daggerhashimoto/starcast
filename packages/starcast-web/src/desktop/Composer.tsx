import { type FormEvent, memo, type Ref, type RefObject, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { Ic } from "./icons.js";
import type { Obstacle, Remedy } from "./words.js";

export interface ComposerHandle {
  focus: () => void;
  /** Puts `text` into the box in place of what is there, to be edited and sent again. */
  draft: (text: string) => void;
}

interface ComposerProps {
  ref: Ref<ComposerHandle>;
  /** Each chat keeps what was typed and not sent, until the window is closed. */
  chatId: string | null;
  canSend: boolean;
  /** The chat on show is getting a reply. */
  isReplying: boolean;
  obstacle: Obstacle | null;
  /** False if this Mac did not take the last change. */
  isSaved: boolean;
  modelName: string | null;
  isLoadingModels: boolean;
  /** Null for a model without that setting. */
  effort: string | null;
  isEncrypted: boolean | null;
  modelButton: RefObject<HTMLButtonElement | null>;
  effortButton: RefObject<HTMLButtonElement | null>;
  openPicker: "models" | "effort" | null;
  onPicker: (picker: "models" | "effort") => void;
  onSend: (text: string) => void;
  onStop: () => void;
  onRemedy: (remedy: Remedy) => void;
}

const NEW_CHAT = "";

export const Composer = memo(function Composer(props: ComposerProps) {
  const { ref, chatId, canSend, isReplying, obstacle, isEncrypted, effort, openPicker } = props;
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const box = useRef<HTMLTextAreaElement>(null);
  const draftId = chatId ?? NEW_CHAT;
  const text = drafts[draftId] ?? "";
  const setText = (next: string) => setDrafts((all) => ({ ...all, [draftId]: next }));

  useImperativeHandle(ref, () => ({
    focus: () => box.current?.focus(),
    draft: (next) => {
      setDrafts((all) => ({ ...all, [draftId]: next }));
      box.current?.focus();
    },
  }), [draftId]);

  // As high as its text, up to a limit in the style sheet.
  useLayoutEffect(() => {
    const element = box.current!;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);

  const isReady = canSend && obstacle === null && text.trim() !== "";
  const send = (event?: FormEvent) => {
    event?.preventDefault();
    if (!isReady) return;
    setText("");
    props.onSend(text);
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
            title={effort === null ? "This model has no effort setting" : "How long it thinks before it answers"}
            aria-expanded={openPicker === "effort"} onClick={() => props.onPicker("effort")}>
            <Ic name="spark" size={14} />
            <span>{effort === null || effort === "Auto" ? "Effort" : effort}</span>
            <Ic name="down" size={11} />
          </button>
          {isEncrypted !== null && (isEncrypted ? (
            <span className="lock" title="Only the GPU that answers can read this chat"><Ic name="guard" size={14} />Encrypted</span>
          ) : (
            <span className="lock warn" title="Starcast’s directory can read this chat on its way"><Ic name="open" size={14} />Not encrypted</span>
          ))}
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
