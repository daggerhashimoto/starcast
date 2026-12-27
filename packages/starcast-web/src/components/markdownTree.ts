import type { Element, Root, RootContent } from "hast";
import { MAX_REFERENCE_CHARS } from "./markdownGuard.js";

const MAX_DEPTH = 64;
const MAX_NODES = 20_000;
const MAX_CHARS = 250_000;

function overBudget(): never {
  throw new Error("Markdown structure exceeds safe rendering limits");
}

interface AstNode {
  type: string;
  children?: AstNode[];
  align?: unknown[];
  identifier?: string;
  url?: string;
  title?: string | null;
}

/** Bound the work remark-rehype can do, including rectangular tables and repeated URLs. */
export function remarkGuardAst() {
  return (tree: AstNode) => {
    const stack = [{ node: tree, depth: 0 }];
    const references = new Map<string, { length: number; uses: number }>();
    let expanded = 0;
    let cost = 1;
    while (stack.length) {
      const { node, depth } = stack.pop()!;
      const children = node.children ?? [];
      cost += children.length;
      if (depth > MAX_DEPTH || cost > MAX_NODES) overBudget();
      if (node.type === "table") {
        let columns = node.align?.length ?? 0;
        let cells = 0;
        for (const row of children) {
          const width = row.children?.length ?? 0;
          columns = Math.max(columns, width);
          cells += width;
        }
        // Existing cells are counted as nodes when their rows are visited.
        cost += children.length * columns - cells;
        if (cost > MAX_NODES) overBudget();
      }
      // References may precede their definition. Charge the difference as either side grows.
      if (node.identifier) {
        const id = node.identifier.replace(/[\t\n\r ]+/g, " ").trim().toUpperCase();
        const ref = references.get(id) ?? { length: 0, uses: 0 };
        if (node.type === "definition") {
          const length = Math.max(ref.length, (node.url?.length ?? 0) + (node.title?.length ?? 0));
          expanded += (length - ref.length) * ref.uses;
          ref.length = length;
        } else if (node.type === "linkReference" || node.type === "imageReference" || node.type === "footnoteReference") {
          ref.uses++;
          expanded += ref.length;
          if (node.type === "footnoteReference") expanded += id.length;
        }
        if (expanded > MAX_REFERENCE_CHARS) overBudget();
        references.set(id, ref);
      }
      for (const child of children) stack.push({ node: child, depth: depth + 1 });
    }
  };
}

const tags = [
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6", "strong", "em", "del", "code", "pre",
  "blockquote", "ul", "ol", "li", "a", "table", "thead", "tbody", "tr", "th", "td", "input",
  "section", "sup", "sub", "span", "div",
] as const;
type AllowedTag = typeof tags[number];
const allowed: ReadonlySet<string> = new Set(tags);
const isAllowed = (tag: string): tag is AllowedTag => allowed.has(tag);

interface SafeProps {
  href?: string;
  language?: string;
  checked?: boolean;
  start?: number;
  align?: "left" | "right" | "center";
  className?: "contains-task-list" | "task-list-item" | "footnotes" | "sr-only";
  "data-footnotes"?: true;
}

export type SafeNode =
  | { t: "text"; v: string }
  /** A formula, in a `div` if it has a line of its own. */
  | { t: "math"; tag: "div" | "span"; tex: string; display: boolean; raw: string }
  /** The number of a source. The page has its address. */
  | { t: "cite"; index: number }
  | { t: "el"; tag: AllowedTag; props?: SafeProps; c: SafeNode[] };

export interface ParseInput {
  text: string;
  /** The numbers that may become links to a source. */
  sources: number[];
}

export type ParseResult = { id: number; ok: true; tree: SafeNode[] } | { id: number; ok: false };

function safeProps({ tagName, properties: p }: Element): SafeProps | undefined {
  switch (tagName) {
    case "a":
      if (p.href && /^https?:\/\//i.test(p.href)) return { href: p.href };
      break;
    case "code": {
      const language = /^language-([a-z0-9_+#.-]+)/i.exec(p.className?.[0] ?? "")?.[1];
      if (language) return { language };
      break;
    }
    case "input":
      return { checked: p.checked === true };
    case "ol":
    case "ul": {
      const props: SafeProps = {};
      if (tagName === "ol" && typeof p.start === "number") props.start = p.start;
      if (p.className?.includes("contains-task-list")) props.className = "contains-task-list";
      return props.className || props.start !== undefined ? props : undefined;
    }
    case "li":
      if (p.className?.includes("task-list-item")) return { className: "task-list-item" };
      break;
    case "section":
      if (p.dataFootnotes) return { className: "footnotes", "data-footnotes": true };
      break;
    case "h2":
      if (p.className?.includes("sr-only")) return { className: "sr-only" };
      break;
    case "th":
    case "td":
      if (p.align === "left" || p.align === "center" || p.align === "right") return { align: p.align };
  }
  return undefined;
}

/** The two kinds of element that our own plugins add. Raw HTML never gets this far. */
function customNode({ tagName, properties }: Element): SafeNode | null {
  const { tex, display, block, raw, index } = properties as Record<string, unknown>;
  if (tagName === "math" && typeof tex === "string" && typeof raw === "string") {
    return { t: "math", tag: block === true ? "div" : "span", tex, display: display === true, raw };
  }
  if (tagName === "cite" && typeof index === "number") return { t: "cite", index };
  return null;
}

/** Construct a fresh, bounded message. Never clone HAST metadata, raw HTML or arbitrary attributes. */
export function serializeMarkdown(root: Root): SafeNode[] {
  const tree: SafeNode[] = [];
  const stack: { nodes: RootContent[]; out: SafeNode[]; depth: number; parent: string }[] = [
    { nodes: root.children, out: tree, depth: 1, parent: "root" },
  ];
  let count = 1;
  let chars = 0;
  while (stack.length) {
    const { nodes, out, depth, parent } = stack.pop()!;
    count += nodes.length;
    if (depth > MAX_DEPTH || count > MAX_NODES) overBudget();
    for (const node of nodes) {
      if (node.type === "text") {
        chars += node.value.length;
        // remark inserts formatting newlines between table rows and cells, invalid in React's DOM.
        if (!/^(table|thead|tbody|tr)$/.test(parent)) out.push({ t: "text", v: node.value });
      } else if (node.type === "element" && node.tagName === "img") {
        const alt = node.properties.alt ?? "";
        chars += alt.length + (node.properties.src?.length ?? 0);
        out.push({ t: "text", v: alt });
      } else if (node.type === "element" && (node.tagName === "math" || node.tagName === "cite")) {
        const custom = customNode(node);
        if (custom?.t === "math") chars += custom.tex.length + custom.raw.length;
        if (custom) out.push(custom);
      } else if (node.type === "element" && isAllowed(node.tagName)) {
        const props = safeProps(node);
        const tag = node.tagName === "a" && !props?.href ? "span" : node.tagName;
        chars += (node.properties.href?.length ?? 0) + (props?.language?.length ?? 0);
        const c: SafeNode[] = [];
        out.push(props ? { t: "el", tag, props, c } : { t: "el", tag, c });
        if (node.children.length) stack.push({ nodes: node.children, out: c, depth: depth + 1, parent: tag });
      }
      if (chars > MAX_CHARS) overBudget();
    }
  }
  return tree;
}
