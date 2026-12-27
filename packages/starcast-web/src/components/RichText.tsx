import { createElement, lazy, type ReactNode, Suspense, useEffect, useMemo, useState } from "react";
import type { WebSource } from "../lib/web_search.js";
import { CodeBlock, MAX_HIGHLIGHT_CHARS } from "./CodeBlock.js";
import { ErrorBoundary } from "./ErrorBoundary.js";
import type { ParseInput, ParseResult, SafeNode } from "./markdownTree.js";
import { describeSource } from "./Sources.js";
import { createWorkerClient } from "./workerClient.js";

/** KaTeX, its styles and its fonts come with the first formula. */
const MathExpr = lazy(() => import("./MathExpr.js"));

const parse = createWorkerClient<ParseInput, ParseResult>(
  () => new Worker(new URL("./markdownWorker.ts", import.meta.url), { type: "module" }),
);

function Formula({ tag: Tag, tex, display, raw }: Extract<SafeNode, { t: "math" }>) {
  const written = <Tag className="math-raw">{raw}</Tag>;
  return (
    <ErrorBoundary key={tex} fallback={written}>
      <Suspense fallback={written}><MathExpr tag={Tag} tex={tex} display={display} fallback={written} /></Suspense>
    </ErrorBoundary>
  );
}

function renderTree(tree: SafeNode[], streaming: boolean, sources: readonly WebSource[]) {
  // Nested lists and quotes share the same per-reply allowance, in document order.
  let remaining = 40_000;
  function render(node: SafeNode, key: number): ReactNode {
    if (node.t === "text") return node.v;
    if (node.t === "math") return <Formula key={key} {...node} />;
    if (node.t === "cite") {
      const source = sources.find(({ index }) => index === node.index);
      return source ? <a key={key} className="cite" {...describeSource(source)}>{source.index}</a> : `[${node.index}]`;
    }
    const { tag, props, c } = node;
    const code = c[0];
    if (tag === "pre" && code?.t === "el" && code.tag === "code") {
      const value = code.c.map(child => child.t === "text" ? child.v : "").join("").replace(/\n$/, "");
      const language = code.props?.language ?? "";
      const withinBudget = value.length <= remaining && value.length <= MAX_HIGHLIGHT_CHARS;
      if (withinBudget && language) remaining -= value.length;
      return <CodeBlock key={key} language={language} value={value} streaming={streaming} withinBudget={withinBudget} />;
    }
    const children = c.length ? c.map(render) : undefined;
    switch (tag) {
      case "table":
        return <div className="markdown-table" tabIndex={0} key={key}><table>{children}</table></div>;
      case "a":
        return <a key={key} href={props?.href} rel="noreferrer noopener" target="_blank">{children}</a>;
      case "input":
        return <input key={key} type="checkbox" checked={props?.checked} disabled readOnly />;
      case "th":
      case "td":
        return createElement(tag, { key, style: { textAlign: props?.align } }, children);
      default:
        return createElement(tag, { key, ...props }, children);
    }
  }
  return <div className="markdown">{tree.map(render)}</div>;
}

interface RichTextProps {
  text: string;
  streaming: boolean;
  sources: readonly WebSource[];
  fallback: ReactNode;
}

export default function RichText({ text, streaming, sources, fallback }: RichTextProps) {
  const [parsed, setParsed] = useState<{ text: string; tree: SafeNode[] } | null>(null);
  const indices = sources.map(({ index }) => index).join();
  useEffect(() => parse(`${indices}\n${text}`, { text, sources: indices ? indices.split(",").map(Number) : [] }, result => {
    setParsed(result?.ok ? { text, tree: result.tree } : null);
  }), [text, indices]);

  // Keep showing the last parsed frame, but never highlight it while the final parse is pending.
  const preview = streaming || parsed?.text !== text;
  const rendered = useMemo(() => parsed && renderTree(parsed.tree, preview, sources), [parsed, preview, sources]);
  return rendered ?? fallback;
}
