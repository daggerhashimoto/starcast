/** Turns "[1]" and "[1, 3]" in prose into links to the sources of a reply. Runs in the Markdown worker. */

import type { MdastNode } from "./math.js";

const GROUP = /\[(\d{1,2}(?:\s*,\s*\d{1,2}){0,9})\](?!\(|\s*=)/g;
/** What stands in these is literal, or is a link already. */
const SKIPPED = /^(?:link|linkReference|definition|image|imageReference|html|code|inlineCode|math)$/;

/** Only the numbers leave the worker. The page looks up their addresses in its own list. */
export function createRemarkCitationsPlugin(indices: ReadonlySet<number>) {
  function split(value: string): MdastNode[] {
    const parts: MdastNode[] = [];
    let copied = 0;
    for (const match of value.matchAll(GROUP)) {
      const numbers = [...new Set(match[1]!.split(",").map(Number))];
      if (!numbers.every((n) => indices.has(n))) continue;
      if (match.index > copied) parts.push({ type: "text", value: value.slice(copied, match.index) });
      parts.push(...numbers.map((index) => ({ type: "cite", data: { hName: "cite", hProperties: { index } } })));
      copied = match.index + match[0].length;
    }
    if (copied < value.length) parts.push({ type: "text", value: value.slice(copied) });
    return parts;
  }

  return () => (tree: MdastNode) => {
    if (!indices.size) return;
    const stack = [tree];
    while (stack.length) {
      const parent = stack.pop()!;
      parent.children = parent.children!.flatMap((child) => {
        if (child.type === "text") return split(child.value!);
        if (child.children && !SKIPPED.test(child.type)) stack.push(child);
        return [child];
      });
    }
  };
}
