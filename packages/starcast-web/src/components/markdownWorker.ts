// Must run before the parser imports. See markdownEntities.ts.
import { finishEntitySetup } from "./markdownEntities.js";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { createRemarkCitationsPlugin } from "../lib/citations.js";
import { createRemarkMathPlugin, extractMathTokens } from "../lib/math.js";
import { type ParseInput, type ParseResult, remarkGuardAst, serializeMarkdown } from "./markdownTree.js";

finishEntitySetup();

function toTree({ text, sources }: ParseInput) {
  const math = extractMathTokens(text);
  // The guard comes after the two that add nodes, so that it counts theirs.
  const markdown = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .use(createRemarkMathPlugin(math))
    .use(createRemarkCitationsPlugin(new Set(sources)))
    .use(remarkGuardAst)
    .use(remarkRehype, { allowDangerousHtml: false });
  return serializeMarkdown(markdown.runSync(markdown.parse(math.text)));
}

globalThis.addEventListener("message", ({ data }: MessageEvent<ParseInput & { id: number }>) => {
  const { id } = data;
  let result: ParseResult;
  try {
    const tree = toTree(data);
    result = { id, ok: true, tree };
  } catch {
    result = { id, ok: false };
  }
  globalThis.postMessage(result);
});

globalThis.postMessage({ type: "ready" });
