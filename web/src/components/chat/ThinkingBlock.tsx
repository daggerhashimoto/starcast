import { memo, useEffect, useId, useRef, useState } from "react";
import { Icon } from "../Icon";

/** "for 4 seconds". A sub-second thought is "for a moment": its exact length means nothing. */
function spent(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 2) return ms < 950 ? "for a moment" : "for a second";
  if (seconds < 60) return `for ${seconds} seconds`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return `for ${minutes} min${rest ? ` ${rest} s` : ""}`;
}

/** The last finished sentence of a thought in progress, read from its tail only. */
function latest(text: string): string {
  const tail = text.slice(-420).replace(/\s+/g, " ");
  const sentences = tail.match(/[^.!?]+[.!?]+(?= |$)/g);
  return (sentences?.at(-1) ?? "").trim();
}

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

  // One calm line while the model thinks and after. It opens by itself only when
  // the thinking is all there is to read, unless the reader has chosen.
  const open = manual ?? (!streaming && !hasAnswer);
  const thinking = streaming && active;

  useEffect(() => {
    if (!open || !thinking) return;
    const el = bodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [text, open, thinking]);

  if (!text) return null;

  const duration = spent(durationMs);
  return (
    <div className={`sc-think${thinking ? " is-active" : ""}`}>
      <button
        type="button"
        className="sc-think-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setManual(!open)}
      >
        <Icon name="spark" size={15} className="sc-think-icon" />
        <span className="sc-think-label">
          {thinking ? "Thinking" : duration ? `Thought ${duration}` : "Reasoning"}
        </span>
        <Icon name="down" size={13} className="sc-think-chevron" />
        {thinking && !open && (
          <span className="sc-think-now" aria-hidden="true">
            {latest(text)}
          </span>
        )}
      </button>
      {open && (
        <div
          id={panelId}
          ref={bodyRef}
          className="sc-think-body"
          role="region"
          aria-label="Model reasoning"
          tabIndex={0}
        >
          <p>{text}</p>
        </div>
      )}
    </div>
  );
});
