import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "./CodeBlock.js";

const MAX_AST_DEPTH = 64;
const MAX_AST_NODES = 20_000;

interface AstNode {
  type: string;
  children?: AstNode[];
}

/** Bound the parsed tree before remark converts it to HTML and pads short table rows. */
export function remarkGuardAst() {
  return (tree: AstNode) => {
    const stack: Array<{ node: AstNode; depth: number }> = [{ node: tree, depth: 0 }];
    let cost = 1;
    while (stack.length) {
      const { node, depth } = stack.pop()!;
      const children = node.children ?? [];
      // Charge children before pushing them so a wide tree cannot overflow the work stack.
      cost += children.length;
      if (node.type === "table") {
        let maxCols = 0;
        for (const row of children) maxCols = Math.max(maxCols, row.children?.length ?? 0);
        cost += children.length * maxCols;
      }
      if (depth > MAX_AST_DEPTH || cost > MAX_AST_NODES) {
        throw new Error("Markdown structure exceeds safe rendering limits");
      }
      for (const child of children) stack.push({ node: child, depth: depth + 1 });
    }
  };
}

const components: Components = {
  pre({ node, children }) {
    const code = node?.children[0];
    if (code?.type !== "element" || code.tagName !== "code") return <pre>{children}</pre>;
    const language = /\blanguage-([a-z0-9_+#.-]+)/i.exec(String(code.properties.className))?.[1] ?? "";
    const value = code.children.map(child => child.type === "text" ? child.value : "").join("").replace(/\n$/, "");
    return <CodeBlock language={language} value={value} />;
  },
  table: ({ children }) => <div className="markdown-table" tabIndex={0}><table>{children}</table></div>,
  a: ({ href, children }) => href && /^https?:\/\//i.test(href) ?
    <a href={href} rel="noreferrer noopener" target="_blank">{children}</a> : <span>{children}</span>,
  // Do not turn a model response into a request for a tracking pixel.
  img: ({ alt }) => alt ? <span>{alt}</span> : null,
};

export default function RichText({ text }: { text: string }) {
  return (
    <div className="markdown">
      <Markdown skipHtml components={components} remarkPlugins={[remarkGfm, remarkGuardAst]}>{text}</Markdown>
    </div>
  );
}
