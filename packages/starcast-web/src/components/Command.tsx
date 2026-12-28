import { Fragment } from "react";
import { CopyButton } from "./ui.js";

export function Command({ value, label = "command" }: { value: string; label?: string }) {
  return (
    <div className="command">
      <span className="mono" aria-hidden="true">$</span>
      <code>
        {/* Wrap long paths at slashes, and keep each command line flag together. */}
        {value.split(/(\s+|\/+)/).map((part, index) =>
          part.startsWith("--") ? <span key={index}>{part}</span> :
          part === "/" ? <Fragment key={index}>/<wbr /></Fragment> : part)}
      </code>
      <CopyButton value={value} label={label} text />
    </div>
  );
}
