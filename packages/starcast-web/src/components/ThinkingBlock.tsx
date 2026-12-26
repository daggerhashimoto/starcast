import { memo, useRef, useState } from "react";
import { useNow } from "./clock.js";
import { plural } from "./format.js";
import { PlainText } from "./PlainText.js";
import { Icon } from "./StarcastIcon.js";
import { latestSentence, spent } from "./thoughts.js";

interface ThinkingBlockProps {
  text: string;
  /** Thoughts still come in, and the answer has not started. */
  active: boolean;
  /** From the receipt. */
  tokens?: number;
}

/** One calm line while a model thinks and after. It opens on request. */
export const ThinkingBlock = memo(function ThinkingBlock({ text, active, tokens }: ThinkingBlockProps) {
  const [open, setOpen] = useState(false);
  const [start] = useState(Date.now);
  const wasActive = useRef(active);
  const end = useRef<number | null>(null);
  const now = useNow(1000, active);
  // Replies from an earlier visit don't say how long they took.
  if (wasActive.current && !active) end.current ??= Date.now();
  const duration = end.current === null ? "" : spent(end.current - start);
  return (
    <details className="reasoning" data-active={active} open={open} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <Icon name="spark" size={15} className="think-icon" />
        <span className="think-label">
          {active ? "Thinking…" : duration ? `Thought ${duration}` : "Reasoning"}
        </span>
        {active && now - start >= 1000 && <span className="mono">{Math.floor((now - start) / 1000)}s</span>}
        {!!tokens && <span className="mono">{plural(tokens, "token")}</span>}
        <Icon name="down" size={13} className="expand" />
        {active && !open && <span className="think-now" dir="auto" aria-hidden="true">{latestSentence(text)}</span>}
      </summary>
      <PlainText text={text} />
    </details>
  );
});
