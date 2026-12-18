import { memo, type ReactNode } from "react";
import { createLowlight } from "lowlight";
import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";

const syntax = createLowlight({ bash, css, javascript, json, python, rust, sql, typescript, xml });
syntax.registerAlias({ bash: ["sh", "shell", "zsh"], rust: ["rs"], typescript: ["tsx"] });
type Token = ReturnType<typeof syntax.highlight>["children"][number];

// Only text and syntax spans are emitted, even if the code itself is HTML.
function token(node: Token, key: number): ReactNode {
  if (node.type === "text") return node.value;
  if (node.type !== "element") return null;
  const names = node.properties.className;
  return (
    <span key={key} className={Array.isArray(names) ? names.join(" ") : undefined}>
      {node.children.map(token)}
    </span>
  );
}

export default memo(function HighlightedCode({
  language,
  value,
}: {
  language: string;
  value: string;
}) {
  if (!syntax.registered(language)) return value;
  try {
    return syntax.highlight(language, value).children.map(token);
  } catch {
    return value;
  }
});
