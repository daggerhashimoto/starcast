import { createElement, type ReactNode, useEffect, useMemo, useState } from "react";
import { CodeBlock } from "./CodeBlock.js";
import type { ParseResult, SafeNode } from "./markdownTree.js";

interface ParseJob {
  text: string;
  done?: (tree: SafeNode[] | null) => void;
}

const pending = new Set<ParseJob>();
const failed = new Set<string>();
let worker: Worker | undefined;
let sequence = 0;
let busy = false;

function rememberFailure(text: string) {
  // Keep rejected inputs in memory only, bounded even for very long chats.
  if (failed.size >= 16) failed.delete(failed.values().next().value!);
  failed.add(text);
}

async function parse(text: string): Promise<SafeNode[] | null> {
  let timer: number | undefined;
  try {
    const current = worker ??= new Worker(new URL("./markdownWorker.ts", import.meta.url), { type: "module" });
    const id = ++sequence;
    const result = await new Promise<ParseResult>((resolve, reject) => {
      current.onmessage = ({ data }: MessageEvent<ParseResult>) => {
        if (data?.id === id) resolve(data);
      };
      current.onerror = current.onmessageerror = (event: Event) => {
        event.preventDefault();
        reject();
      };
      timer = window.setTimeout(() => {
        rememberFailure(text);
        reject();
      }, 1_500);
      current.postMessage({ id, text });
    });
    if (result.ok) return result.tree;
    rememberFailure(text);
  } catch {
    // A hung parser cannot process a cancellation message. Drop it even if its reply unmounted.
    worker?.terminate();
    worker = undefined;
  } finally {
    window.clearTimeout(timer);
    if (worker) worker.onmessage = worker.onerror = worker.onmessageerror = null;
  }
  return null;
}

/** Only the active job owns a deadline. A slow reply cannot time out other replies waiting behind it. */
async function drain() {
  if (busy) return;
  busy = true;
  for (const job of pending) {
    pending.delete(job);
    const tree = failed.has(job.text) ? null : await parse(job.text);
    job.done?.(tree);
  }
  busy = false;
}

function render(node: SafeNode, key: number): ReactNode {
  if (node.t === "text") return node.v;
  const { tag, props, c } = node;
  const code = c[0];
  if (tag === "pre" && code?.t === "el" && code.tag === "code") {
    const value = code.c.map(child => child.t === "text" ? child.v : "").join("").replace(/\n$/, "");
    return <CodeBlock key={key} language={code.props?.language ?? ""} value={value} />;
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

export default function RichText({ text, fallback }: { text: string; fallback: ReactNode }) {
  const [tree, setTree] = useState<SafeNode[] | null>(null);
  useEffect(() => {
    const job: ParseJob = { text, done: setTree };
    pending.add(job);
    void drain();
    // A stream can change faster than the parser. Drop queued versions and ignore stale results.
    return () => {
      pending.delete(job);
      job.done = undefined;
    };
  }, [text]);

  const rendered = useMemo(() => tree && <div className="markdown">{tree.map(render)}</div>, [tree]);
  return rendered ?? fallback;
}
