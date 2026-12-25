/**
 * Zero-dependency math tokenizer and remark plugin for Starcast Markdown answers.
 *
 * Extracts block math (`$$...$$`, `\[...\]`) and inline math (`$...$`, `\(...\)`)
 * BEFORE CommonMark parses underscores, asterisks, and backslash escapes, while
 * strictly preserving:
 *   - Fenced code blocks (``` / ~~~) and inline backtick code spans
 *   - URLs (`http://...`, `https://...`)
 *   - Escaped dollar signs (`\$`)
 *   - Currency amounts and price ranges (`$5`, `$10-$20`, `$1.50`, `$5 and $10`)
 *
 * Keeps `katex` completely out of the bundle until a reply actually produces math tokens.
 */

export interface MathToken {
  tex: string;
  display: boolean;
  raw: string;
}

export interface ExtractedMath {
  text: string;
  tokens: MathToken[];
  sentinel: string;
}

function chooseSentinel(source: string): string {
  let candidate = "SCMATHTOKEN";
  let suffix = 0;
  while (source.includes(candidate)) {
    candidate = `SCMATHTOKEN${++suffix}`;
  }
  return candidate;
}

function isLineStart(source: string, index: number): boolean {
  return index === 0 || source[index - 1] === "\n";
}

function isEscaped(source: string, index: number): boolean {
  let backslashes = 0;
  for (let k = index - 1; k >= 0 && source[k] === "\\"; k--) backslashes++;
  return backslashes % 2 === 1;
}

/** Match an opening fenced code block at `start` (must be at line start). Returns end index or -1. */
function matchFencedCode(source: string, start: number): number {
  let i = start;
  let spaces = 0;
  while (i < source.length && source[i] === " " && spaces < 3) {
    i++;
    spaces++;
  }
  const ch = source[i];
  if (ch !== "`" && ch !== "~") return -1;
  let fenceLen = 0;
  while (i + fenceLen < source.length && source[i + fenceLen] === ch) fenceLen++;
  if (fenceLen < 3) return -1;
  const lineEnd = source.indexOf("\n", i + fenceLen);
  const info = lineEnd === -1 ? source.slice(i + fenceLen) : source.slice(i + fenceLen, lineEnd);
  // CommonMark: backtick info strings cannot contain backticks.
  if (ch === "`" && info.includes("`")) return -1;
  if (lineEnd === -1) return source.length;

  let cursor = lineEnd + 1;
  while (cursor < source.length) {
    const nextEnd = source.indexOf("\n", cursor);
    const endOfLine = nextEnd === -1 ? source.length : nextEnd;
    let p = cursor;
    let lead = 0;
    while (p < endOfLine && source[p] === " " && lead < 3) {
      p++;
      lead++;
    }
    let closeLen = 0;
    while (p + closeLen < endOfLine && source[p + closeLen] === ch) closeLen++;
    if (closeLen >= fenceLen) {
      let rest = p + closeLen;
      while (rest < endOfLine && (source[rest] === " " || source[rest] === "\t")) rest++;
      if (rest === endOfLine) return nextEnd === -1 ? source.length : nextEnd + 1;
    }
    if (nextEnd === -1) return source.length;
    cursor = nextEnd + 1;
  }
  return source.length;
}

/** Match a CommonMark inline code span starting at a backtick. Returns end index or -1. */
function matchInlineCode(source: string, start: number): number {
  let ticks = 0;
  while (start + ticks < source.length && source[start + ticks] === "`") ticks++;
  if (ticks === 0) return -1;
  let i = start + ticks;
  while (i < source.length) {
    if (source[i] === "`") {
      let close = 0;
      while (i + close < source.length && source[i + close] === "`") close++;
      if (close === ticks) return i + close;
      i += close;
      continue;
    }
    i++;
  }
  return -1;
}

/** Strip leading blockquote markers (`> `) from inner lines of block math inside blockquotes. */
function cleanBlockTex(rawInner: string): string {
  return rawInner
    .split("\n")
    .map((line) => line.replace(/^[ \t]*>[ \t]?/, ""))
    .join("\n")
    .trim();
}

/** Find closing `$$` not preceded by an odd number of backslashes. */
function findClosingDoubleDollar(source: string, from: number): number {
  let i = from;
  while (i < source.length - 1) {
    if (source[i] === "$" && source[i + 1] === "$" && !isEscaped(source, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

/** Find closing `\]` or `\)` where the backslash itself is not escaped (`\\]`). */
function findClosingBracket(source: string, from: number, closeChar: "]" | ")", allowBlankLines: boolean): number {
  let i = from;
  while (i < source.length - 1) {
    if (!allowBlankLines && source[i] === "\n" && source[i + 1] === "\n") {
      return -1;
    }
    if (source[i] === "\\" && source[i + 1] === closeChar && !isEscaped(source, i)) {
      return i;
    }
    i++;
  }
  return -1;
}

/**
 * Currency-safe single-dollar inline math matcher (`$...$`).
 *
 * Rules:
 *   - Must stay on a single line (no `\n`).
 *   - Opening `$` must not be preceded by `[A-Za-z0-9$\\]` and must not be followed by whitespace or `$`.
 *   - Stops at the FIRST unescaped `$` on the line:
 *     - That closing `$` must not be preceded by whitespace, and must not be followed by `[0-9$]`
 *       (rejects `$10-$20`, `$5 and $10`, `$1.50/$2.50`, `($5) or ($10)`).
 *     - If that first `$` fails the closing check, do not skip past it to pair with a later `$`.
 */
function matchInlineDollar(source: string, start: number): number {
  const prev = start > 0 ? source[start - 1] : "";
  if (prev && /[A-Za-z0-9$\\]/.test(prev)) return -1;
  const first = source[start + 1];
  if (!first || first === "$" || /\s/.test(first)) return -1;

  for (let i = start + 1; i < source.length; i++) {
    const ch = source[i];
    if (ch === "\n") return -1;
    if (ch === "`") {
      // Never swallow an inline code span inside single-dollar math.
      return -1;
    }
    if (ch === "$" && !isEscaped(source, i)) {
      const beforeClose = source[i - 1];
      const afterClose = source[i + 1] ?? "";
      if (!beforeClose || /\s/.test(beforeClose)) return -1;
      if (afterClose && /[0-9$]/.test(afterClose)) return -1;
      const inner = source.slice(start + 1, i);
      if (!inner.trim()) return -1;
      return i;
    }
  }
  return -1;
}

export function extractMathTokens(markdown: string): ExtractedMath {
  if (!markdown || (!markdown.includes("$") && !markdown.includes("\\[") && !markdown.includes("\\("))) {
    return { text: markdown, tokens: [], sentinel: "" };
  }

  const sentinel = chooseSentinel(markdown);
  const tokens: MathToken[] = [];
  let out = "";
  let i = 0;

  const pushToken = (tex: string, display: boolean, raw: string) => {
    const idx = tokens.length;
    tokens.push({ tex, display, raw });
    out += `${sentinel}X${idx}X`;
  };

  while (i < markdown.length) {
    // 1. Fenced code blocks at line start
    if (isLineStart(markdown, i)) {
      const fenceEnd = matchFencedCode(markdown, i);
      if (fenceEnd !== -1) {
        out += markdown.slice(i, fenceEnd);
        i = fenceEnd;
        continue;
      }
    }

    const ch = markdown[i];

    // 2. Inline code spans
    if (ch === "`") {
      const codeEnd = matchInlineCode(markdown, i);
      if (codeEnd !== -1) {
        out += markdown.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
      // Unclosed backtick run: emit verbatim so we don't rescan inside it
      let run = i;
      while (run < markdown.length && markdown[run] === "`") run++;
      out += markdown.slice(i, run);
      i = run;
      continue;
    }

    // 3. URLs (`https://...` / `http://...`) stay verbatim
    if (
      (ch === "h" || ch === "H") &&
      /^https?:\/\/[^\s<>()]+/i.test(markdown.slice(i, i + 12))
    ) {
      const match = /^https?:\/\/[^\s<>()]+/i.exec(markdown.slice(i));
      if (match) {
        out += match[0];
        i += match[0].length;
        continue;
      }
    }

    // 4. Display math `\[ ... \]` and inline math `\( ... \)`
    if (ch === "\\" && !isEscaped(markdown, i) && i + 1 < markdown.length) {
      const next = markdown[i + 1];
      if (next === "[") {
        const close = findClosingBracket(markdown, i + 2, "]", true);
        if (close !== -1) {
          const tex = cleanBlockTex(markdown.slice(i + 2, close));
          if (tex) {
            pushToken(tex, true, markdown.slice(i, close + 2));
            i = close + 2;
            continue;
          }
        }
      } else if (next === "(") {
        const close = findClosingBracket(markdown, i + 2, ")", false);
        if (close !== -1) {
          const tex = markdown.slice(i + 2, close).trim();
          if (tex) {
            pushToken(tex, false, markdown.slice(i, close + 2));
            i = close + 2;
            continue;
          }
        }
      }
    }

    // 5. Dollar math (`$$ ... $$` display, or currency-safe `$ ... $` inline)
    if (ch === "$" && !isEscaped(markdown, i)) {
      if (markdown[i + 1] === "$") {
        const close = findClosingDoubleDollar(markdown, i + 2);
        if (close !== -1) {
          const tex = cleanBlockTex(markdown.slice(i + 2, close));
          if (tex) {
            pushToken(tex, true, markdown.slice(i, close + 2));
            i = close + 2;
            continue;
          }
        }
        // Unclosed or empty `$$`: emit both `$` literally so single-dollar scanner doesn't split them
        out += "$$";
        i += 2;
        continue;
      }

      const close = matchInlineDollar(markdown, i);
      if (close !== -1) {
        const tex = markdown.slice(i + 1, close).trim();
        if (tex) {
          pushToken(tex, false, markdown.slice(i, close + 1));
          i = close + 1;
          continue;
        }
      }
    }

    out += ch;
    i++;
  }

  if (tokens.length === 0) {
    return { text: markdown, tokens: [], sentinel: "" };
  }
  return { text: out, tokens, sentinel };
}

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  children?: MdastNode[];
  data?: {
    hName?: string;
    hProperties?: Record<string, unknown>;
  };
}

function makeMathNode(index: number, block: boolean): MdastNode {
  return {
    type: "starcastMath",
    data: {
      hName: block ? "div" : "span",
      hProperties: {
        className: block ? "sc-math-block" : "sc-math-inline",
        "data-math-idx": String(index),
      },
    },
  };
}

/**
 * Remark plugin that restores extracted math placeholders into safe MDAST nodes
 * (`div` for standalone display blocks, `span` for inline math) while restoring
 * original raw text inside any `code`, `inlineCode`, or link URL.
 */
export function createRemarkMathPlugin(tokens: readonly MathToken[], sentinel: string) {
  const placeholderRe = new RegExp(`${sentinel}X(\\d+)X`, "g");

  function restoreRaw(value: string): string {
    if (!value.includes(sentinel)) return value;
    placeholderRe.lastIndex = 0;
    return value.replace(placeholderRe, (full, num) => {
      const idx = Number(num);
      return Number.isInteger(idx) && idx >= 0 && idx < tokens.length ? tokens[idx].raw : full;
    });
  }

  function splitText(value: string): MdastNode[] | null {
    if (!value.includes(sentinel)) return null;
    const parts: MdastNode[] = [];
    placeholderRe.lastIndex = 0;
    let cursor = 0;
    let match: RegExpExecArray | null;
    while ((match = placeholderRe.exec(value)) !== null) {
      if (match.index > cursor) {
        parts.push({ type: "text", value: value.slice(cursor, match.index) });
      }
      const idx = Number(match[1]);
      if (Number.isInteger(idx) && idx >= 0 && idx < tokens.length) {
        parts.push(makeMathNode(idx, false));
      } else {
        parts.push({ type: "text", value: match[0] });
      }
      cursor = match.index + match[0].length;
    }
    if (cursor < value.length) {
      parts.push({ type: "text", value: value.slice(cursor) });
    }
    return parts;
  }

  function isOnlyDisplayMathParagraph(node: MdastNode): number[] | null {
    if (node.type !== "paragraph" || !node.children?.length) return null;
    const indices: number[] = [];
    for (const child of node.children) {
      if (child.type === "break") continue;
      if (child.type !== "text" || typeof child.value !== "string") return null;
      const pieces = splitText(child.value);
      if (!pieces) {
        if (child.value.trim()) return null;
        continue;
      }
      for (const piece of pieces) {
        if (piece.type === "text") {
          if (piece.value?.trim()) return null;
        } else if (piece.type === "starcastMath") {
          const idx = Number(piece.data?.hProperties?.["data-math-idx"]);
          if (!tokens[idx]?.display) return null;
          indices.push(idx);
        }
      }
    }
    return indices.length > 0 ? indices : null;
  }

  function transform(node: MdastNode): void {
    if (node.type === "code" || node.type === "inlineCode") {
      if (typeof node.value === "string") node.value = restoreRaw(node.value);
      return;
    }
    if (node.type === "link" && typeof node.url === "string") {
      node.url = restoreRaw(node.url);
    }
    if (!node.children) return;
    const next: MdastNode[] = [];
    for (const child of node.children) {
      const displayBlocks = isOnlyDisplayMathParagraph(child);
      if (displayBlocks) {
        for (const idx of displayBlocks) next.push(makeMathNode(idx, true));
        continue;
      }
      if (child.type === "text" && typeof child.value === "string") {
        const replaced = splitText(child.value);
        if (replaced) {
          next.push(...replaced);
          continue;
        }
      }
      transform(child);
      next.push(child);
    }
    node.children = next;
  }

  return () => (tree: MdastNode) => {
    transform(tree);
  };
}
