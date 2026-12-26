import { memo, useEffect, useState } from "react";
import type { HighlightInput, HighlightResult } from "./highlightWorker.js";
import { PlainContent } from "./PlainText.js";
import { Icon } from "./StarcastIcon.js";
import { CopyButton } from "./ui.js";
import { createWorkerClient } from "./workerClient.js";

export const MAX_HIGHLIGHT_CHARS = 20_000;
const highlight = createWorkerClient<HighlightInput, HighlightResult>(
  () => new Worker(new URL("./highlightWorker.ts", import.meta.url), { type: "module" }),
);

interface CodeBlockProps extends HighlightInput {
  label?: string;
  streaming?: boolean;
  withinBudget?: boolean;
}

export const CodeBlock = memo(function CodeBlock({ language, value, label, streaming, withinBudget = true }: CodeBlockProps) {
  const key = !streaming && withinBudget && language && value && value.length <= MAX_HIGHLIGHT_CHARS
    ? language + "\n" + value : null;
  const [wrap, setWrap] = useState(false);
  const [result, setResult] = useState<{ key: string; html: string } | null>(null);
  useEffect(() => {
    if (!key) return;
    return highlight(key, { language, value }, reply => {
      setResult(reply?.ok === true && typeof reply.html === "string" ? { key, html: reply.html } : null);
    });
  }, [key, language, value]);

  return (
    <div className={wrap ? "code-block wrapped" : "code-block"}>
      <div className="code-head">
        <span>{label ?? (language || "Text")}</span>
        <button type="button" className="copy-btn" aria-pressed={wrap} title="Wrap long lines" onClick={() => setWrap(!wrap)}>
          <Icon name="wrap" size={14} />Wrap
        </button>
        <CopyButton value={value} label="code" text />
      </div>
      <pre tabIndex={0}>
        {/* Only use the highlighter's escaped HTML for this exact language and source. */}
        {result && result.key === key
          ? <code className="hljs" dangerouslySetInnerHTML={{ __html: result.html }} />
          : <code><PlainContent text={value} /></code>}
      </pre>
    </div>
  );
});
