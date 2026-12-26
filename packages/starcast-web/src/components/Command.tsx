import { CopyButton } from "./ui.js";

export function Command({ value, label = "command" }: { value: string; label?: string }) {
  return (
    <div className="command">
      <span className="mono" aria-hidden="true">$</span>
      <code tabIndex={0}>{value}</code>
      <CopyButton value={value} label={label} text />
    </div>
  );
}
