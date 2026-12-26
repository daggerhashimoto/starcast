const MAX_DEPTH = 32;

/** Bound nesting before loading the parser. A renderer crash can't be caught by React. */
export function needsPlainText(text: string): boolean {
  if (text.length > 500_000) return true;

  // Only walk prefixes, without splitting a long reply into an array of lines.
  const newline = /\r\n?|\n/g;
  const marker = /([ \t]*)(?:>|(?:[-+*]|\d+[.)])(?=[ \t]|$))[ \t]?/my;
  const indents: number[] = [];
  do {
    marker.lastIndex = newline.lastIndex;
    if (text[marker.lastIndex] === "\uFEFF") marker.lastIndex++;
    let count = 0;
    let indent = 0;
    for (let match = marker.exec(text); match; match = marker.exec(text)) {
      const gap = match[1]!;
      if (++count > MAX_DEPTH || gap.length > MAX_DEPTH * 2) return true;
      // Indentation can also follow a quote prefix, as in ">     - item".
      const spaces = gap.includes("\t") ? gap.replaceAll("\t", "    ").length : gap.length;
      indent = Math.max(indent, spaces);
    }
    if (!count) {
      indents.length = 0;
      continue;
    }
    // Count increasing indents, or estimate one list level per two columns if lines were skipped.
    while (indents.length && indents.at(-1)! >= indent) indents.pop();
    if (count + Math.max(indents.length, Math.floor(indent / 2)) > MAX_DEPTH) return true;
    indents.push(indent);
  } while (newline.test(text));
  return false;
}
