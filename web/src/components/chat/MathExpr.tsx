import { memo, useMemo } from "react";
import katex from "katex";
import "katex/dist/katex.min.css";

interface MathExprProps {
  tex: string;
  display: boolean;
  block: boolean;
  raw: string;
}

export default memo(function MathExpr({ tex, display, block, raw }: MathExprProps) {
  const html = useMemo(() => {
    try {
      return katex.renderToString(tex, {
        displayMode: display,
        throwOnError: true,
        trust: false,
        strict: "ignore",
        maxSize: 10,
        maxExpand: 200,
      });
    } catch {
      return null;
    }
  }, [tex, display]);

  if (html === null) {
    return block ? (
      <div className="sc-math-block sc-math-fallback">{raw}</div>
    ) : (
      <span className="sc-math-inline sc-math-fallback">{raw}</span>
    );
  }

  if (block) {
    return <div className="sc-math-block" dangerouslySetInnerHTML={{ __html: html }} />;
  }
  return (
    <span
      className={display ? "sc-math-inline is-display" : "sc-math-inline"}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
