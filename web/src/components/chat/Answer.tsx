import {
  Children,
  createContext,
  lazy,
  memo,
  Suspense,
  useContext,
  useId,
  useState,
  type ReactNode,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CopyButton } from "../Controls";
import { Icon } from "../Icon";

const Streaming = createContext(0);
const HighlightedCode = lazy(() =>
  import("./HighlightedCode").catch(() => ({
    default: memo(({ value }: { language: string; value: string }) => value),
  })),
);

const LANGUAGES: Record<string, string> = {
  bash: "Shell",
  css: "CSS",
  html: "HTML",
  js: "JavaScript",
  json: "JSON",
  jsx: "JavaScript",
  php: "PHP",
  py: "Python",
  rs: "Rust",
  sh: "Shell",
  sql: "SQL",
  text: "Text",
  toml: "TOML",
  ts: "TypeScript",
  tsx: "TypeScript",
  txt: "Text",
  xml: "XML",
  yaml: "YAML",
  yml: "YAML",
  zsh: "Shell",
};
/** "js" -> "JavaScript". A name we don't know is shown as written, with a capital. */
function languageName(language: string): string {
  if (!language) return "Code";
  return LANGUAGES[language.toLowerCase()] ?? language[0].toUpperCase() + language.slice(1);
}

function CodeBlock({ language, value }: { language: string; value: string }) {
  const streaming = useContext(Streaming);
  const [wrap, setWrap] = useState(() => matchMedia("(max-width: 600px)").matches);
  const [expanded, setExpanded] = useState(false);
  const lines = value.split("\n").length;
  const foldable = !streaming && lines > 18;
  const id = useId();
  const highlight =
    !streaming && language && value.length < 32000 && !/^(text|txt|plaintext)$/i.test(language);
  return (
    <div className="sc-code">
      <div className="sc-split">
        <span title={language}>{languageName(language)}</span>
        <div className="sc-row">
          <button
            type="button"
            className="sc-icon-button"
            title="Wrap lines"
            aria-label="Wrap lines"
            aria-controls={id}
            aria-pressed={wrap}
            onClick={() => setWrap(!wrap)}
          >
            <Icon name="wrap" size={16} />
          </button>
          <CopyButton value={value} label="Copy code" showLabel />
        </div>
      </div>
      <pre
        id={id}
        tabIndex={0}
        aria-label={language ? language + " code" : "Code"}
        className={(wrap ? "is-wrapped " : "") + (foldable && !expanded ? "is-folded" : "")}
      >
        <code>
          <Suspense fallback={value}>
            {highlight ? (
              <HighlightedCode language={language.toLowerCase()} value={value} />
            ) : (
              value
            )}
          </Suspense>
        </code>
      </pre>
      {foldable && (
        <button
          className="sc-text-action sc-fold"
          type="button"
          aria-controls={id}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "Collapse code" : "Show all " + lines + " lines"}{" "}
          <Icon name="down" size={13} />
        </button>
      )}
    </div>
  );
}

// Keep the word positions stable as tokens append. Only the active paragraph
// needs these short-lived spans. Completed answers go back to plain text.
function Incoming({ children, end }: { children: ReactNode; end?: number }) {
  const length = useContext(Streaming);
  if (!length || end == null || end < length) return children;
  const parts = Children.toArray(children);
  const last = parts.at(-1);
  if (typeof last !== "string") return children;
  return (
    <>
      {parts.slice(0, -1)}
      {last.match(/\S+\s*|\s+/g)?.map((word, i) => (
        <span className="sc-word" key={i}>
          {word}
        </span>
      ))}
    </>
  );
}
const components: Components = {
  p: ({ children, node }) => (
    <p>
      <Incoming end={node?.position?.end.offset}>{children}</Incoming>
    </p>
  ),
  li: ({ children, node, ...props }) => (
    <li {...props}>
      <Incoming end={node?.position?.end.offset}>{children}</Incoming>
    </li>
  ),
  // Model output must never fetch image URLs or execute embedded HTML.
  img: ({ alt }) => <span>{alt}</span>,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} rel="noreferrer nofollow" target="_blank">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  table: ({ children }) => (
    <div className="sc-table-wrap">
      <table>{children}</table>
    </div>
  ),
  pre: ({ node, children }) => {
    const code = node?.children[0];
    if (code?.type !== "element") return <pre>{children}</pre>;
    const value = code.children
      .map((t) => (t.type === "text" ? t.value : ""))
      .join("")
      .replace(/\n$/, "");
    const language = String(code.properties.className ?? "").replace(/^language-/, "");
    return <CodeBlock language={language} value={value} />;
  },
};
const plugins = [remarkGfm];
export default memo(function Answer({
  text,
  streaming = false,
}: {
  text: string;
  streaming?: boolean;
}) {
  return (
    <div className="sc-prose">
      <Streaming.Provider value={streaming ? text.trimEnd().length : 0}>
        <Markdown components={components} remarkPlugins={plugins} skipHtml>
          {text}
        </Markdown>
      </Streaming.Provider>
    </div>
  );
});
