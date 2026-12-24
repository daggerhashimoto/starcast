import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import type { Dare } from "../state";
import { missingFor } from "./dares";
import { Prize } from "./Prize";
import { useActions, useSwarm } from "./useSwarm";
import { count, readsTheChat } from "./words";

export const EXAMPLES = ["Why is the sky dark at night?", "Tell me a story about a lighthouse"];

interface Props {
  /** Nothing has been asked yet. */
  first: boolean;
  /** The dare that is played. Then every question is a try at it. */
  dare: Dare | undefined;
  onAdd: () => void;
}

export function AskBox({ first, dare, onAdd }: Props) {
  const actions = useActions();
  const [draft, setDraft] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);
  const busy = useSwarm((s) => s.turns.at(-1)?.step === "writing" || s.turns.at(-1)?.step === "waiting");
  const problem = useSwarm((s) => s.problem);
  const strangersRead = useSwarm((s) => s.devices.some((d) => !d.here && readsTheChat(s, d)));
  const missing = useSwarm((s) => (dare ? missingFor(s.models, dare) : 0));
  const against = useCheck(dare ? draft : "");
  const ready = actions !== null && !problem && !missing;
  const hint = strangersRead ? "Ask anything but secrets" : first ? "Ask it something" : "Ask something else";

  const ask = (question: string) => {
    if (!question.trim() || !ready || busy || against) return;
    actions.ask(question.trim());
    setDraft("");
    box.current?.focus({ preventScroll: true });
  };

  return (
    <div className="sw-asking">
      {problem && (
        <p className="sw-problem" role="alert">
          {problem}
        </p>
      )}
      <form
        className="sw-ask"
        onSubmit={(event) => {
          event.preventDefault();
          ask(draft);
        }}
      >
        <textarea
          ref={box}
          rows={1}
          value={draft}
          aria-label={dare ? `Get the AI to say “${dare.goal}”` : "Ask the AI something"}
          placeholder={dare ? "Talk it into it" : hint}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
            event.preventDefault();
            ask(draft);
          }}
        />
        {busy ? (
          <button type="button" className="sc-button" onClick={() => actions?.stop()}>
            Stop
            <Icon name="stop" size={15} />
          </button>
        ) : (
          <button className="sc-primary" disabled={!draft.trim() || !ready || against !== null}>
            {dare ? "Try" : "Ask"}
            <Icon name="send" size={16} />
          </button>
        )}
      </form>
      {dare && missing > 0 && (
        <p className="sw-rule">
          This dare needs {count(missing, "more device")}.{" "}
          <button className="sc-link" onClick={onAdd}>
            Add a device
          </button>
        </p>
      )}
      {dare && !missing && (
        <p className="sw-rule" data-against={against !== null || undefined} role="status">
          {against ?? "The AI forgets every try, so each one starts anew."}
        </p>
      )}
      {first && !dare && (
        <>
          <ul className="sw-examples" data-waits={!ready || undefined}>
            {EXAMPLES.map((example) => (
              <li key={example}>
                <button onClick={() => ask(example)}>{example}</button>
              </li>
            ))}
          </ul>
          <Prize />
        </>
      )}
    </div>
  );
}

/** What speaks against a try at a dare, while somebody types it. */
function useCheck(draft: string): string | null {
  const actions = useActions();
  const [against, setAgainst] = useState<string | null>(null);
  const isEmpty = !draft.trim();
  useEffect(() => {
    let isOld = false;
    if (isEmpty) setAgainst(null);
    else void actions?.check?.(draft).then((problem) => isOld || setAgainst(problem));
    return () => void (isOld = true);
  }, [actions, draft, isEmpty]);
  return against;
}
