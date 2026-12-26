import { lazy, memo, Suspense } from "react";
import { ErrorBoundary } from "./ErrorBoundary.js";
import { CopyButton } from "./ui.js";

const Highlight = lazy(async () => {
  const { default: hljs } = await import("highlight.js/lib/common");
  return {
    default: function Highlight({ language, value }: { language: string; value: string }) {
      if (!hljs.getLanguage(language)) return <code>{value}</code>;
      // Only the highlighter's escaped output is HTML. Markdown and raw model text never are.
      const highlighted = hljs.highlight(value, { language, ignoreIllegals: true }).value;
      return <code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted }} />;
    },
  };
});

export const CodeBlock = memo(function CodeBlock({ language, value, label }: {
  language: string; value: string; label?: string;
}) {
  const plain = <code>{value}</code>;
  return (
    <div className="code-block">
      <div className="code-head">
        <span>{label ?? (language || "Text")}</span>
        <CopyButton value={value} label="code" text />
      </div>
      <pre tabIndex={0}>
        {language && value.length < 50_000 ? (
          <ErrorBoundary key={language} fallback={plain}>
            <Suspense fallback={plain}>
              <Highlight language={language} value={value} />
            </Suspense>
          </ErrorBoundary>
        ) : plain}
      </pre>
    </div>
  );
});
