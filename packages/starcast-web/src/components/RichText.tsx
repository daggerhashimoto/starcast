import { createElement, type ReactNode, useEffect, useMemo, useState } from "react";
import { CodeBlock, MAX_HIGHLIGHT_CHARS } from "./CodeBlock.js";
import type { ParseResult, SafeNode } from "./markdownTree.js";
import { createWorkerClient } from "./workerClient.js";

const parse = createWorkerClient<{ text: string }, ParseResult>(
  () => new Worker(new URL("./markdownWorker.ts", import.meta.url), { type: "module" }),
);

function renderTree(tree: SafeNode[], streaming: boolean) {
  // Nested lists and quotes share the same per-reply allowance, in document order.
  let remaining = 40_000;
  function render(node: SafeNode, key: number): ReactNode {
    if (node.t === "text") return node.v;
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
  fallback: ReactNode;
}

export default function RichText({ text, streaming, fallback }: RichTextProps) {
  const [parsed, setParsed] = useState<{ text: string; tree: SafeNode[] } | null>(null);
  useEffect(() => parse(text, { text }, result => {
    setParsed(result?.ok ? { text, tree: result.tree } : null);
  }), [text]);

  // Keep showing the last parsed frame, but never highlight it while the final parse is pending.
  const preview = streaming || parsed?.text !== text;
  const rendered = useMemo(() => parsed && renderTree(parsed.tree, preview), [parsed, preview]);
  return rendered ?? fallback;
}
