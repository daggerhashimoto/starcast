const MAX_DEPTH = 32;
const MAX_FOOTNOTES = 200;
const MAX_REFERENCES = 500;
const MAX_COLUMNS = 100;
const MAX_TABLE_CELLS = 20_000;
const MAX_PARAGRAPH_DELIMITERS = 1_000;
const MAX_DELIMITERS = 20_000;

// Applied to a trimmed row. Each repeated cell must start with a pipe.
const tableDelimiter = /^(?:\|[ \t]*)?:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*(?:[ \t]*\|)?$/;
const headingOrRule = /^(?:#{1,6}(?:[ \t]|$)|-{3,}$|_{3,}$|\*{3,}$)/;

/** Bound work before loading the parser. A renderer crash can't be caught by React. */
export function needsPlainText(text: string): boolean {
  if (text.length > 500_000) return true;

  // Scan one line at a time. Sticky matches only try the next block prefix.
  const newline = /\r\n?|\n/g;
  const punctuation = /[|*_~[\]]/g;
  const marker = /([ \t]*)(>|(?:[-+*]|\d+[.)])(?=[ \t]|$)|\[\^[^\]]+\]:)[ \t]?/y;
  const indents: number[] = [];
  let fence = "";
  let footnotes = 0;
  let references = 0;
  let paragraphDelimiters = 0;
  let totalDelimiters = 0;
  let previousColumns = 0;
  let previousQuotes = 0;
  let tableColumns = 0;
  let totalTableCells = 0;

  let start = text[0] === "\uFEFF" ? 1 : 0;
  while (start < text.length) {
    const end = newline.exec(text);
    const line = text.slice(start, end?.index);
    start = end ? newline.lastIndex : text.length;

    const run = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (fence) {
      if (run?.[1]?.startsWith(fence) && /^[ \t]*$/.test(line.slice(run[0].length))) fence = "";
      continue;
    }
    // A backtick fence cannot have another backtick in its info string.
    if (run && (run[1]![0] === "~" || !line.includes("`", run[0].length))) fence = run[1]!;
    if (fence || /^[ \t]*$/.test(line)) {
      indents.length = 0;
      paragraphDelimiters = 0;
      previousColumns = 0;
      tableColumns = 0;
      continue;
    }

    let pipes = 0;
    for (let match = punctuation.exec(line); match; match = punctuation.exec(line)) {
      if (match[0] === "|") {
        if (++pipes > MAX_COLUMNS) return true;
      } else if (++paragraphDelimiters > MAX_PARAGRAPH_DELIMITERS || ++totalDelimiters > MAX_DELIMITERS) return true;
    }

    marker.lastIndex = line[0] === "\uFEFF" ? 1 : 0;
    let prefixEnd = 0;
    let count = 0;
    let indent = 0;
    let quotes = 0;
    for (let match = marker.exec(line); match; match = marker.exec(line)) {
      const gap = match[1]!;
      const token = match[2]!;
      // A single dash can be a table delimiter, including after a quote prefix.
      if (previousColumns && token === "-" && tableDelimiter.test(line.slice(match.index).trim())) break;
      if (++count > MAX_DEPTH || gap.length > MAX_DEPTH * 2) return true;
      if (token[0] === "[" && ++footnotes > MAX_FOOTNOTES) return true;
      if (token === ">") quotes++;
      prefixEnd = marker.lastIndex;
      // Indentation can also follow a quote prefix, as in ">     - item".
      const spaces = gap.includes("\t") ? gap.replaceAll("\t", "    ").length : gap.length;
      indent = Math.max(indent, spaces);
    }
    if (!count) indents.length = 0;
    else {
      // Count increasing indents, or estimate one list level per two columns if lines were skipped.
      while (indents.length && indents.at(-1)! >= indent) indents.pop();
      if (count + Math.max(indents.length, Math.floor(indent / 2)) > MAX_DEPTH) return true;
      indents.push(indent);
    }

    const row = line.slice(prefixEnd).trim();
    if (/^\[[^\]]+\]:/.test(row) && ++references > MAX_REFERENCES) return true;
    const columns = pipes ? pipes + 1 - Number(row.startsWith("|")) - Number(row.endsWith("|")) : 0;
    if (previousColumns && tableDelimiter.test(row)) {
      tableColumns = Math.max(previousColumns, columns);
      if (tableColumns > MAX_COLUMNS) return true;
    } else if (tableColumns && (count > quotes || quotes !== previousQuotes || !row || headingOrRule.test(row))) {
      tableColumns = 0;
    }
    // Charge the header at its delimiter and every body row at full width, even without pipes.
    totalTableCells += tableColumns;
    if (totalTableCells > MAX_TABLE_CELLS) return true;
    previousColumns = tableColumns ? 0 : columns;
    previousQuotes = quotes;
  }
  return false;
}
