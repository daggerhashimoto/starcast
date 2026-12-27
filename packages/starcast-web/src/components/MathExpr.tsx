import "katex/dist/katex.min.css";
import { type ReactNode, useMemo } from "react";
import { formulaHtml } from "./formula.js";

export interface MathExprProps {
  tag: "div" | "span";
  tex: string;
  display: boolean;
  fallback: ReactNode;
}

export default function MathExpr({ tag: Tag, tex, display, fallback }: MathExprProps) {
  const html = useMemo(() => formulaHtml(tex, display, "htmlAndMathml"), [tex, display]);
  if (html === null) return fallback;
  return <Tag className="math" dangerouslySetInnerHTML={{ __html: html }} />;
}
