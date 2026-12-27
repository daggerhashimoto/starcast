/**
 * Finds TeX in a reply before Markdown can read its underscores, stars and backslashes: `$$..$$` and
 * `\[..\]` for a formula of its own line, `$..$` and `\(..\)` for one within a line. Code, links and
 * amounts of money stay as they are.
 *
 * Runs in the Markdown worker. It passes over the text once and never goes back, whatever a seller sends.
 */

export interface MathToken {
  tex: string;
  display: boolean;
  /** As it was written, for when it cannot be shown as a formula. */
  raw: string;
}

export interface ExtractedMath {
  /** The reply with a placeholder in place of each formula. */
  text: string;
  tokens: MathToken[];
  /** Begins each placeholder. Does not occur in the reply. */
  sentinel: string;
}

/** 10,000 characters of TeX become 2 MB of HTML, on the page's own thread. */
export const MAX_TEX = 4_000;
/** Formulas after this much TeX stay as they were written. */
export const MAX_TOTAL_TEX = 16_000;

/** The end of the fenced block that opens at the start of this line, or -1. */
function fenceEnd(text: string, start: number): number {
  const open = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(text.slice(start, start + 1_000));
  if (!open || (open[1]![0] === "`" && open[2]!.includes("`"))) return -1;
  const close = new RegExp(`\\n {0,3}\\${open[1]![0]}{${open[1]!.length},}[ \\t]*(?=\\n|$)`, "g");
  close.lastIndex = start + open[0].length;
  return close.exec(text) ? close.lastIndex : text.length;
}

/** "$5, or 5$" and "($5) or ($x)" are about money, and "$5x + 1$" is not. */
const isAmount = (tex: string) => /^\d[\d.,]*[kmb%]?(?:-|[\s,;:.()*"'–]+)[a-z]{2,}/i.test(tex) && !/[\\^_=]/.test(tex);

/** Leading `>` of each line belong to the quote that the formula stands in. */
const withoutQuoteMarks = (tex: string) => tex.replace(/\n[ \t]*>[ \t]?/g, "\n").trim();

export function extractMathTokens(text: string): ExtractedMath {
  if (!/\$|\\[[(]/.test(text)) return { text, tokens: [], sentinel: "" };
  let sentinel = "SCMATH";
  while (text.includes(sentinel)) sentinel += "Q";

  const tokens: MathToken[] = [];
  /** Up to where each closing mark was looked for in vain, so that no part is searched for it twice. */
  const searched = new Map<string, number>();
  const url = /https?:\/\/[^\s<>()]+/iy;
  const ticks = /`+/y;
  let total = 0;
  let out = "";
  let copied = 0;
  let i = 0;

  /** Where `close` is, if it comes before any code and, for a formula within a line, before that line ends. */
  function find(close: string, from: number, sameLine: boolean): number {
    if (from < (searched.get(close) ?? 0)) return -1;
    let at = from;
    for (; at < text.length; at++) {
      if (text.startsWith(close, at)) return at;
      const char = text[at];
      if (char === "`" || (char === "\n" && (sameLine || /^ {0,3}~~~/.test(text.slice(at + 1, at + 7))))) break;
      if (char === "\\") at++;
    }
    searched.set(close, at);
    return -1;
  }

  /** Puts a placeholder for the formula between these marks, and goes on after it. */
  function take(open: string, close: string, display: boolean): boolean {
    const from = i + open.length;
    const end = find(close, from, !display);
    if (end < 0) return false;
    if (end - from > MAX_TEX) {
      searched.set(close, end - MAX_TEX);
      return false;
    }
    const inner = text.slice(from, end);
    const tex = display ? withoutQuoteMarks(inner) : inner.trim();
    if (!tex) return false;
    if (open === "$") {
      // Like Pandoc: no space inside of either mark and no digit after the second.
      if (inner !== tex || /[\d$]/.test(text[end + 1] ?? "") || isAmount(tex)) return false;
    }
    total += tex.length;
    out += `${text.slice(copied, i)}${sentinel}X${tokens.length}X`;
    copied = i = end + close.length;
    tokens.push({ tex, display, raw: text.slice(from - open.length, copied) });
    return true;
  }

  while (i < text.length && total < MAX_TOTAL_TEX) {
    if (i === 0 || text[i - 1] === "\n") {
      const end = fenceEnd(text, i);
      if (end >= 0) {
        i = end;
        continue;
      }
    }
    const char = text[i];
    if (char === "`") {
      ticks.lastIndex = i;
      const run = ticks.exec(text)![0];
      const mark = `ticks ${run.length}`;
      i += run.length;
      if (i < (searched.get(mark) ?? 0)) continue;
      const close = new RegExp(`(?<!\`)\`{${run.length}}(?!\`)`, "g");
      close.lastIndex = i;
      if (close.exec(text)) i = close.lastIndex;
      else searched.set(mark, text.length);
    } else if (char === "\\") {
      if (text[i + 1] === "[" && take("\\[", "\\]", true)) continue;
      if (text[i + 1] === "(" && take("\\(", "\\)", false)) continue;
      // Whatever it escapes is not a mark: "\$5".
      i += 2;
    } else if (char === "$") {
      if (text[i + 1] === "$") {
        if (!take("$$", "$$", true)) i += 2;
      } else if (/[\w$]/.test(text[i - 1] ?? "") || !take("$", "$", false)) i++;
    } else {
      url.lastIndex = i;
      i += (char === "h" || char === "H") && url.test(text) ? url.lastIndex - i : 1;
    }
  }
  return tokens.length ? { text: out + text.slice(copied), tokens, sentinel } : { text, tokens, sentinel: "" };
}

export interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
  data?: { hName?: string; hProperties?: Record<string, unknown> };
}

/** The formulas come back as nodes named `math`, and as they were written wherever text is literal. */
export function createRemarkMathPlugin({ tokens, sentinel }: Pick<ExtractedMath, "tokens" | "sentinel">) {
  const placeholder = new RegExp(`${sentinel}X(\\d+)X`, "g");
  // A character reference can still spell a placeholder that nobody put there.
  const restore = (value: string) => value.replace(placeholder, (match, index) => tokens[Number(index)]?.raw ?? match);
  const node = ({ tex, display, raw }: MathToken, block: boolean): MdastNode => ({
    type: "math",
    data: { hName: "math", hProperties: { tex, display, block, raw } },
  });

  function split(value: string): MdastNode[] {
    const parts: MdastNode[] = [];
    let copied = 0;
    for (const match of value.matchAll(placeholder)) {
      const token = tokens[Number(match[1])];
      if (!token) continue;
      if (match.index > copied) parts.push({ type: "text", value: value.slice(copied, match.index) });
      parts.push(node(token, false));
      copied = match.index + match[0].length;
    }
    if (copied < value.length) parts.push({ type: "text", value: value.slice(copied) });
    return parts;
  }

  /** The formulas of a paragraph that has nothing but formulas of their own line. */
  function displayOnly({ type, children = [] }: MdastNode): MdastNode[] | null {
    if (type !== "paragraph" || !children.every((child) => child.type === "text" || child.type === "break")) return null;
    const parts = children.flatMap((child) => split(child.value ?? "")).filter((part) => part.type === "math" || part.value!.trim());
    const isAll = parts.length > 0 && parts.every((part) => part.data?.hProperties?.display === true);
    return isAll ? parts.map((part) => ({ ...part, data: { ...part.data, hProperties: { ...part.data!.hProperties, block: true } } })) : null;
  }

  return () => (tree: MdastNode) => {
    if (!tokens.length) return;
    const stack = [tree];
    while (stack.length) {
      const parent = stack.pop()!;
      parent.children = parent.children!.flatMap((child) => {
        if (child.type === "text") return split(child.value!);
        const formulas = displayOnly(child);
        if (formulas) return formulas;
        const fields = child as unknown as Record<string, unknown>;
        for (const name of ["value", "url", "title", "alt"]) {
          if (typeof fields[name] === "string") fields[name] = restore(fields[name]);
        }
        if (child.children) stack.push(child);
        return [child];
      });
    }
  };
}
