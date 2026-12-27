// Must run before the parser imports. See markdownEntities.ts.
import { finishEntitySetup } from "./markdownEntities.js";
import { unified } from "unified";
import remarkParse from "remark-parse";
import remarkGfm from "remark-gfm";
import remarkRehype from "remark-rehype";
import { type ParseResult, remarkGuardAst, serializeMarkdown } from "./markdownTree.js";

finishEntitySetup();

const markdown = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(remarkGuardAst)
  .use(remarkRehype, { allowDangerousHtml: false });

globalThis.addEventListener("message", ({ data }: MessageEvent<{ id: number; text: string }>) => {
  const { id, text } = data;
  let result: ParseResult;
  try {
    const tree = serializeMarkdown(markdown.runSync(markdown.parse(text)));
    result = { id, ok: true, tree };
  } catch {
    result = { id, ok: false };
  }
  globalThis.postMessage(result);
});

globalThis.postMessage({ type: "ready" });
