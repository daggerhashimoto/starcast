/**
 * What `components/MathExpr.tsx` is for the website. `vite.desktop.config.ts` puts this in its place.
 * The web view draws MathML itself, so there are no styles and fonts, which this page's policy refuses.
 */

import { useMemo } from "react";
import { formulaHtml } from "../components/formula.js";
import type { MathExprProps } from "../components/MathExpr.js";

export default function MathExpr({ tag: Tag, tex, display, fallback }: MathExprProps) {
  const html = useMemo(() => formulaHtml(tex, display, "mathml"), [tex, display]);
  if (html === null) return fallback;
  return <Tag className="math" dangerouslySetInnerHTML={{ __html: html }} />;
}
