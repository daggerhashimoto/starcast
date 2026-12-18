import { memo } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CopyButton } from "../Controls";

const components: Components = {
  // Model output must never fetch image URLs or execute embedded HTML.
  img: ({ alt }) => <span>{alt}</span>,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} rel="noreferrer nofollow" target="_blank">
        {children}
      </a>
    ) : (
      <>{children}</>
    ),
  table: ({ children }) => (
    <div className="sc-table-wrap">
      <table>{children}</table>
    </div>
  ),
  pre: ({ node, children }) => {
    const code = node?.children[0];
    if (code?.type !== "element") return <pre>{children}</pre>;
    const value = code.children
      .map((t) => (t.type === "text" ? t.value : ""))
      .join("")
      .replace(/\n$/, "");
    const language = String(code.properties.className ?? "").replace(/^language-/, "");
    return (
      <div className="sc-code">
        <div className="sc-split">
          <span>{language || "Code"}</span>
          <CopyButton value={value} label="Copy code" showLabel />
        </div>
        <pre>{children}</pre>
      </div>
    );
  },
};
const plugins = [remarkGfm];
export default memo(function Answer({ text }: { text: string }) {
  return (
    <div className="sc-prose">
      <Markdown components={components} remarkPlugins={plugins} skipHtml>
        {text}
      </Markdown>
    </div>
  );
});
