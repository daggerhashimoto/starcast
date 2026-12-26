import type { WebSearchSource } from "../types/soroban";
import { parseSafeHttpUrl } from "./freeTier";

const CONTROL_CHARS_RE = /[\x00-\x1f\x7f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;
const CITATION_GROUP_RE = /\[(\d{1,2}(?:\s*,\s*\d{1,2})*)\]/g;

interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
}

const SKIP_NODE_TYPES = new Set([
  "code",
  "inlineCode",
  "link",
  "linkReference",
  "definition",
  "image",
  "imageReference",
  "html",
  "starcastMath",
  "starcastCite",
]);

/**
 * Defense-in-depth source map for inline `[n]` citation pills.
 * Re-validates every URL with `parseSafeHttpUrl` (strict `http(s)://`, no loopback/private/IP
 * SSRF hosts, no credentials) and strips control characters from titles/domains so unsafe sources
 * can never become clickable pills.
 */
export function buildSafeSourceMap(
  sources?: readonly WebSearchSource[],
): Map<number, WebSearchSource> {
  const map = new Map<number, WebSearchSource>();
  if (!sources?.length) return map;
  for (const item of sources) {
    if (!item || typeof item !== "object") continue;
    if (!Number.isSafeInteger(item.index) || item.index < 1 || item.index > 20) continue;
    if (map.has(item.index)) continue;
    const parsed = parseSafeHttpUrl(item.url);
    if (!parsed) continue;
    const domain = parsed.hostname.toLowerCase().replace(/^www\./, "");
    const title =
      (typeof item.title === "string"
        ? item.title.replace(CONTROL_CHARS_RE, " ").replace(/\s+/g, " ").trim().slice(0, 160)
        : "") || domain;
    map.set(item.index, {
      index: item.index,
      title,
      url: parsed.href,
      domain,
    });
  }
  return map;
}

function makeCiteNode(index: number): MdastNode {
  return {
    type: "starcastCite",
    data: {
      hName: "span",
      hProperties: {
        "data-cite-idx": String(index),
      },
    },
  };
}

/**
 * Remark plugin that turns inline numeric citations (`[1]`, `[2]`, `[1, 3]`, `[1][2]`) in prose
 * text nodes into safe `starcastCite` nodes referencing only indices present in `validIndices`.
 *
 * Strictly skips fenced code blocks, inline code spans, KaTeX math (`starcastMath`), existing
 * Markdown links, raw HTML, and any bracket group containing an unknown index (e.g. `[99]`).
 */
export function createRemarkCitationsPlugin(validIndices: ReadonlySet<number>) {
  function splitText(value: string): MdastNode[] | null {
    if (!value.includes("[")) return null;
    CITATION_GROUP_RE.lastIndex = 0;
    let cursor = 0;
    let match: RegExpExecArray | null;
    let parts: MdastNode[] | null = null;

    while ((match = CITATION_GROUP_RE.exec(value)) !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const after = value[end] ?? "";
      // Never convert Markdown link fragments `[1](...)` or assignment indexing `arr[1] = ...`.
      if (after === "(" || /^\s*=/.test(value.slice(end, end + 4))) {
        continue;
      }

      const rawNums = match[1].split(",").map((part) => Number(part.trim()));
      if (!rawNums.length || !rawNums.every((n) => Number.isSafeInteger(n) && validIndices.has(n))) {
        continue;
      }

      if (!parts) parts = [];
      if (start > cursor) {
        parts.push({ type: "text", value: value.slice(cursor, start) });
      }
      const emitted = new Set<number>();
      for (const n of rawNums) {
        if (emitted.has(n)) continue;
        emitted.add(n);
        parts.push(makeCiteNode(n));
      }
      cursor = end;
    }

    if (!parts) return null;
    if (cursor < value.length) {
      parts.push({ type: "text", value: value.slice(cursor) });
    }
    return parts;
  }

  function transform(node: MdastNode): void {
    if (SKIP_NODE_TYPES.has(node.type) || !node.children) return;
    const next: MdastNode[] = [];
    for (const child of node.children) {
      if (child.type === "text" && typeof child.value === "string") {
        const replaced = splitText(child.value);
        if (replaced) {
          next.push(...replaced);
          continue;
        }
      } else {
        transform(child);
      }
      next.push(child);
    }
    node.children = next;
  }

  return () => (tree: MdastNode) => {
    if (validIndices.size === 0) return;
    transform(tree);
  };
}
