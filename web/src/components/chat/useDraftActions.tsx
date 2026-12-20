import { useRef, useState } from "react";
import { scanPromptForSecrets } from "../../lib/mpp";
import type { ChatController } from "../../lib/useChats";
import { Sheet } from "../Controls";
import { Icon } from "../Icon";

export function useDraftActions(chat: ChatController) {
  const input = useRef<HTMLTextAreaElement>(null);
  const [proposed, setProposed] = useState<{ prompt: string; caret: number } | null>(null);
  const [previous, setPrevious] = useState<string>();
  const { draft } = chat.current;
  const focus = (position?: number) => {
    requestAnimationFrame(() => {
      const field = input.current;
      if (!field) return;
      field.focus();
      if (position != null) field.setSelectionRange(position, position);
    });
  };
  function edit(text: string) {
    setPrevious(undefined);
    chat.edit(text);
  }
  function reuse(prompt: string) {
    if (chat.pendingPrompt || (!chat.open && chat.current.channel)) return;
    if (draft.trim() && draft !== prompt) {
      setProposed({ prompt, caret: input.current?.selectionStart ?? draft.length });
      return;
    }
    edit(prompt);
    focus(prompt.length);
  }
  function apply(insert: boolean) {
    if (!proposed) return;
    const { prompt, caret } = proposed;
    const before = insert ? draft.slice(0, caret) : "";
    const after = insert ? draft.slice(caret) : "";
    const joined = before + (/\S$/.test(before) ? "\n" : "") + prompt;
    const text = joined + (/^\S/.test(after) ? "\n" : "") + after;
    if (text.length > 12000) return;
    setPrevious(draft);
    chat.edit(text);
    setProposed(null);
    focus(joined.length);
  }
  const tooLong =
    proposed &&
    proposed.prompt.length +
      draft.length +
      Number(/\S$/.test(draft.slice(0, proposed.caret))) +
      Number(/^\S/.test(draft.slice(proposed.caret))) >
      12000;
  const dialog = proposed && (
    <Sheet title="Keep your draft?" onClose={() => setProposed(null)} compact>
      <p>Your current draft is still in the composer. Choose how to use the earlier question.</p>
      <div className="sc-quote" dir="auto">
        {scanPromptForSecrets(proposed.prompt).length
          ? "Sensitive message hidden"
          : proposed.prompt}
      </div>
      {tooLong && (
        <p className="sc-small">Both messages together exceed the 12,000 character limit.</p>
      )}
      <div className="sc-actions">
        <button className="sc-text-action" onClick={() => apply(false)}>
          Replace draft
        </button>
        <button className="sc-primary" disabled={!!tooLong} onClick={() => apply(true)}>
          Insert in draft
          <Icon name="send" size={16} />
        </button>
      </div>
    </Sheet>
  );
  const undo = previous && (
    <div role="status" className="sc-undo sc-row">
      Draft updated
      <button
        className="sc-text-action sc-mint"
        onClick={() => {
          edit(previous);
          focus(previous.length);
        }}
      >
        Undo
      </button>
    </div>
  );
  return { input, focus, edit, reuse, dialog, undo, clearUndo: () => setPrevious(undefined) };
}

export type DraftActions = ReturnType<typeof useDraftActions>;
