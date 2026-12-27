import katex from "katex";
import "katex/dist/katex.min.css";
import { type ReactNode, useMemo } from "react";

interface MathExprProps {
  tag: "div" | "span";
  tex: string;
  display: boolean;
  fallback: ReactNode;
}

function toHtml(tex: string, displayMode: boolean): string | null {
  try {
    // Without `trust` a formula has no links, images, classes or styles of its own.
    return katex.renderToString(tex, {
      displayMode, throwOnError: true, trust: false, strict: "ignore", maxSize: 10, maxExpand: 200,
    });
  } catch {
    return null;
  }
}

/** KaTeX escapes what it is given, so its HTML is the only one that this page sets. */
export default function MathExpr({ tag: Tag, tex, display, fallback }: MathExprProps) {
  const html = useMemo(() => toHtml(tex, display), [tex, display]);
  if (html === null) return fallback;
  return <Tag className="math" dangerouslySetInnerHTML={{ __html: html }} />;
}
