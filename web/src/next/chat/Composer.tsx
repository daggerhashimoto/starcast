import { useImperativeHandle, useLayoutEffect, useRef, type Ref } from "react";
import { Icon } from "../../components/Icon";
import { model, usd, type Reply, type Units } from "../sim";
import { ModelPicker } from "../ui/ModelPicker";

export interface ComposerHandle {
  focus: () => void;
}

export function Composer({
  ref,
  draft,
  modelId,
  live,
  blocked,
  armed,
  hasEarlier,
  onDraft,
  onModel,
  onSend,
  onStop,
  onArm,
  onFresh,
}: {
  ref: Ref<ComposerHandle>;
  draft: string;
  modelId: string;
  live: Reply | null;
  blocked: boolean;
  armed: boolean;
  hasEarlier: boolean;
  onDraft: (text: string) => void;
  onModel: (id: string) => void;
  onSend: () => void;
  onStop: () => void;
  onArm: (on: boolean) => void;
  onFresh: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useImperativeHandle(ref, () => ({
    focus: () => field.current?.focus({ preventScroll: true }),
  }));
  useLayoutEffect(() => {
    const el = field.current!;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [draft]);

  const m = model(modelId);
  const canCheat = m.tier === "checkable";
  const ready = !!draft.trim() && !live && !blocked;

  return (
    <form
      className={`nx-chat-box${armed ? " is-armed" : ""}${live ? " is-busy" : ""}`}
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) onSend();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) field.current?.focus();
      }}
    >
      {armed && (
        <p className="nx-chat-armed">
          <Icon name="dispute" size={16} />
          <span>Experiment on. The provider will get one number wrong in the next reply.</span>
          <button type="button" onClick={() => onArm(false)}>
            Turn off
          </button>
        </p>
      )}
      <textarea
        ref={field}
        rows={1}
        value={draft}
        aria-label="Message"
        placeholder={hasEarlier ? "Ask a follow-up" : "Ask anything"}
        enterKeyHint="send"
        onChange={(event) => onDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && live) {
            event.preventDefault();
            onStop();
          }
          if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
          event.preventDefault();
          if (ready) onSend();
        }}
      />
      <div className="nx-chat-tools">
        <ModelPicker value={modelId} onChange={onModel} label="Model" />
        {canCheat ? (
          <button
            type="button"
            className="nx-chat-tool is-cheat"
            aria-pressed={armed}
            aria-label="Make the provider cheat on the next reply"
            title="Make the provider cheat on the next reply"
            disabled={!!live}
            onClick={() => onArm(!armed)}
          >
            <Icon name="dispute" size={17} />
            <span>Make it cheat</span>
          </button>
        ) : (
          <span className="nx-chat-resold">
            Resold<span>, can’t be disputed</span>
          </span>
        )}
        <span className="nx-chat-space" />
        {hasEarlier && (
          <button
            type="button"
            className="nx-chat-tool is-new"
            aria-label="New chat"
            title="New chat. Earlier messages stop costing you."
            disabled={!!live}
            onClick={onFresh}
          >
            <Icon name="compose" size={17} />
            <span>New chat</span>
          </button>
        )}
        {live ? (
          <Halt cost={live.cost.total} onStop={onStop} />
        ) : (
          <button
            type="submit"
            className="nx-chat-send"
            aria-label="Send"
            disabled={!ready}
            // Keeps the cursor in the message, and the keyboard up on phones.
            onMouseDown={(event) => event.preventDefault()}
          >
            <Icon name="send" size={19} className="nx-chat-up" />
          </button>
        )}
      </div>
    </form>
  );
}

/** The price is on the button, so stopping the words and stopping the money are the same act. */
function Halt({ cost, onStop }: { cost: Units; onStop: () => void }) {
  return (
    <button
      type="button"
      className="nx-chat-halt"
      onClick={onStop}
      onMouseDown={(event) => event.preventDefault()}
    >
      <Icon name="stop" size={15} />
      Stop at
      <span className="sr-only">the current cost</span>
      <span className="nx-money" aria-hidden="true">
        {usd(cost, "live")}
      </span>
    </button>
  );
}
