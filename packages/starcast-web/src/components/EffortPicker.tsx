import type { ReasoningEffort, V2ChatHook } from "../hooks/index.js";
import { Popup } from "./Popup.js";
import { Icon } from "./StarcastIcon.js";

const levels: { value: ReasoningEffort | null; label: string; note: string }[] = [
  { value: null, label: "Auto", note: "The model’s own setting" },
  { value: "low", label: "Low", note: "Thinks least, usually fastest" },
  { value: "medium", label: "Medium", note: "Some thinking first" },
  { value: "high", label: "High", note: "Slower, and can cost more" },
  { value: "max", label: "Max", note: "Slowest, and can cost the most" },
];

/** How long the model thinks before it answers. Stays in place, but off, for a model without that setting. */
export function EffortPicker({ chat }: { chat: V2ChatHook }) {
  const label = levels.find(({ value }) => value === chat.effort)!.label;
  const active = chat.takesEffort && chat.effort !== null;
  return (
    <Popup label="Reasoning effort" className="effort-menu" buttonClass={`effort-toggle ${active ? "positive" : ""}`}
      title={chat.takesEffort ? `Reasoning effort: ${label}` : "This model has no effort setting"} disabled={!chat.takesEffort} rows=".effort-level"
      button={<><Icon name="spark" size={15} /><span className="effort-label">{active ? label : "Effort"}</span><Icon name="down" size={12} className="caret" /></>}>
      {close => (
        <>
          <p className="effort-head">How long it thinks before it answers</p>
          {levels.map(({ value, label, note }) => (
            <button type="button" key={label} className="effort-level" aria-pressed={chat.effort === value}
              onClick={() => { chat.setEffort(value); close(); }}>
              <span className="pick-mark">{chat.effort === value && <Icon name="check" size={14} />}</span>
              <strong>{label}</strong><small>{note}</small>
            </button>
          ))}
        </>
      )}
    </Popup>
  );
}
