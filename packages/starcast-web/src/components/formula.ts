import katex from "katex";

/** Null if it cannot be drawn. KaTeX escapes what it is given, so its HTML is the only one that a page sets. */
export function formulaHtml(tex: string, displayMode: boolean, output: "htmlAndMathml" | "mathml"): string | null {
  try {
    // Without `trust` a formula has no links, images, classes or styles of its own.
    return katex.renderToString(tex, {
      displayMode, output, throwOnError: true, trust: false, strict: "ignore", maxSize: 10, maxExpand: 200,
    });
  } catch {
    return null;
  }
}
