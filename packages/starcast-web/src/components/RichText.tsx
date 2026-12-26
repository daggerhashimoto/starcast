import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "./CodeBlock.js";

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
      <Markdown skipHtml components={components} remarkPlugins={[remarkGfm]}>{text}</Markdown>
    </div>
  );
}
