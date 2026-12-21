import { memo, useEffect, useId, useRef, useState } from "react";
import { formatThinkingDuration } from "../../lib/thinking";
import { Icon } from "../Icon";

export default memo(function ThinkingBlock({
  text,
  streaming = false,
  active = false,
  hasAnswer = false,
  durationMs,
}: {
  text: string;
  streaming?: boolean;
  /** True while reasoning tokens are still arriving before the final answer starts. */
  active?: boolean;
  hasAnswer?: boolean;
  durationMs?: number;
}) {
  const [manual, setManual] = useState<boolean | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const panelId = useId();

  // Progressive disclosure: stay open while actively thinking (or if a finished
  // turn only produced reasoning), and collapse cleanly once the answer begins
  // unless the user explicitly toggled it.
  const autoOpen = (streaming && active) || (!streaming && !hasAnswer);
  const open = manual ?? autoOpen;

  useEffect(() => {
    if (!open || !streaming || !active) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, open, streaming, active]);

  if (!text) return null;

  const duration = formatThinkingDuration(durationMs);
  const label =
    streaming && active
      ? "Thinking"
      : duration
        ? `Thought for ${duration}`
        : "Reasoning";

  return (
    <div className={`sc-think${streaming && active ? " is-active" : ""}`}>
      <button
        type="button"
        className="sc-think-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setManual(!open)}
      >
        <span className="sc-think-lead">
          <Icon name="spark" size={14} className="sc-think-icon" />
          <span className="sc-think-label">{label}</span>
          {streaming && active && duration && (
            <span className="sc-think-time">{duration}</span>
          )}
        </span>
        <Icon name="down" size={13} className="sc-think-chevron" />
      </button>
      {open && (
        <div
          id={panelId}
          ref={bodyRef}
          className="sc-think-body"
          role="region"
          aria-label="Model reasoning"
        >
          <p>{text}</p>
        </div>
      )}
    </div>
  );
});
