import {
  Children,
  createContext,
  lazy,
  memo,
  Suspense,
  useContext,
  useId,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { buildSafeSourceMap, createRemarkCitationsPlugin } from "../../lib/citations";
import { createRemarkMathPlugin, extractMathTokens, type MathToken } from "../../lib/math";
import type { WebSearchSource } from "../../types/soroban";
import { CopyButton } from "../Controls";
import { Icon } from "../Icon";

const Streaming = createContext(0);
const MathTokens = createContext<readonly MathToken[]>([]);
const CitationSources = createContext<ReadonlyMap<number, WebSearchSource>>(new Map());
const HighlightedCode = lazy(() =>
  import("./HighlightedCode").catch(() => ({
    default: memo(({ value }: { language: string; value: string }) => value),
  })),
);
const MathExpr = lazy(() =>
  import("./MathExpr").catch(() => ({
    default: memo(
      ({ block, raw }: { tex: string; display: boolean; block: boolean; raw: string }) =>
        block ? (
          <div className="sc-math-block sc-math-fallback">{raw}</div>
        ) : (
          <span className="sc-math-inline sc-math-fallback">{raw}</span>
        ),
    ),
  })),
);

function MathSlot({ index, block }: { index: number; block: boolean }) {
  const token = useContext(MathTokens)[index];
  if (!token) return null;
  const fallback = block ? (
    <div className="sc-math-block sc-math-fallback">{token.raw}</div>
  ) : (
    <span className="sc-math-inline sc-math-fallback">{token.raw}</span>
  );
  return (
    <Suspense fallback={fallback}>
      <MathExpr tex={token.tex} display={token.display} block={block} raw={token.raw} />
    </Suspense>
  );
}

function CiteSlot({ index }: { index: number }) {
  const source = useContext(CitationSources).get(index);
  if (!source) return <>[{index}]</>;
  const label = `${source.title} · ${source.domain}`;
  return (
    <a
      className="sc-cite"
      href={source.url}
      target="_blank"
      rel="noopener noreferrer nofollow"
      title={label}
      aria-label={`Source ${source.index}: ${source.title} (${source.domain})`}
    >
      {source.index}
    </a>
  );
}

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
  div: ({ node: _node, children, ...props }) => {
    const idx = (props as Record<string, unknown>)["data-math-idx"];
    if (typeof idx === "string") return <MathSlot index={Number(idx)} block />;
    return <div {...props}>{children}</div>;
  },
  span: ({ node: _node, children, ...props }) => {
    const rec = props as Record<string, unknown>;
    const mathIdx = rec["data-math-idx"];
    if (typeof mathIdx === "string") return <MathSlot index={Number(mathIdx)} block={false} />;
    const citeIdx = rec["data-cite-idx"];
    if (typeof citeIdx === "string") return <CiteSlot index={Number(citeIdx)} />;
    return <span {...props}>{children}</span>;
  },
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
const basePlugins = [remarkGfm];
export default memo(function Answer({
  text,
  streaming = false,
  sources,
}: {
  text: string;
  streaming?: boolean;
  sources?: readonly WebSearchSource[];
}) {
  const { text: body, tokens, sentinel } = useMemo(() => extractMathTokens(text), [text]);
  const sourceMap = useMemo(() => buildSafeSourceMap(sources), [sources]);
  const remarkPlugins = useMemo(() => {
    if (!tokens.length && sourceMap.size === 0) return basePlugins;
    const plugins: unknown[] = [remarkGfm];
    if (tokens.length) plugins.push(createRemarkMathPlugin(tokens, sentinel));
    if (sourceMap.size > 0) plugins.push(createRemarkCitationsPlugin(new Set(sourceMap.keys())));
    return plugins as typeof basePlugins;
  }, [tokens, sentinel, sourceMap]);
  return (
    <div className="sc-prose">
      <CitationSources.Provider value={sourceMap}>
        <MathTokens.Provider value={tokens}>
          <Streaming.Provider value={streaming ? body.trimEnd().length : 0}>
            <Markdown components={components} remarkPlugins={remarkPlugins} skipHtml>
              {body}
            </Markdown>
          </Streaming.Provider>
        </MathTokens.Provider>
      </CitationSources.Provider>
    </div>
  );
});
