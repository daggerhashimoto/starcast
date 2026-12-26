import { needsSafePlainText } from "./PlainText.js";

const MAX_DEPTH = 32;
const MAX_FOOTNOTES = 200;
const MAX_REFERENCES = 500;
const MAX_COLUMNS = 100;
const MAX_TABLE_CELLS = 20_000;
const MAX_LINES = 4_000;
const MAX_LINE_DELIMITERS = 200;
const MAX_PARAGRAPH_DELIMITERS = 2_000;
const MAX_DELIMITERS = 20_000;
export const MAX_REFERENCE_CHARS = 100_000;

// Applied to a trimmed row. Each repeated cell must start with a pipe.
const tableDelimiter = /^(?:\|[ \t]*)?:?-+:?(?:[ \t]*\|[ \t]*:?-+:?)*(?:[ \t]*\|)?$/;
const headingOrRule = /^(?:#{1,6}(?:[ \t]|$)|-{3,}$|_{3,}$|\*{3,}$)/;
const blankLine = /^[ \t]*$/;

// A line of backticks in any of these HTML blocks is literal. Ordinary block tags end at
// the next blank line. Keep scanning the prose after ambiguous tags.
function htmlBlockEnd(row: string): RegExp | undefined {
  const raw = /^<(pre|script|style|textarea)(?=[ \t>]|$)/i.exec(row);
  if (raw) return new RegExp("</" + raw[1] + ">", "i");
  if (row.startsWith("<!--")) return /-->/;
  if (row.startsWith("<?")) return /\?>/;
  if (row.startsWith("<![CDATA[")) return /\]\]>/;
  if (/^<![a-z]/i.test(row)) return />/;
  if (/^<\/?[a-z][\w-]*(?=[ \t>]|\/>|$)/i.test(row)) return blankLine;
  return undefined;
}

// Consume whole runs. Trying a 200-character match at every offset is slow on runs of 199.
function excessivePunctuation(line: string): boolean {
  if (line.length < 200) return false;
  for (const run of line.matchAll(/[?!.,:*_~()'"<>]{4,}/g)) {
    if (run[0].length >= 200) return true;
  }
  if (/https?:\/\/|www\./i.test(line)) {
    for (const run of line.matchAll(/[\p{P}\p{S}]{4,}/gu)) {
      if (run[0].length > 200) return true;
    }
  }
  return false;
}

/** Reject obvious pathological inputs cheaply. Only the worker decides how Markdown actually parses. */
export function needsPlainText(text: string): boolean {
  if (text.length > 500_000 || needsSafePlainText(text)) return true;

  // Scan one line at a time. Sticky matches only try the next block prefix.
  const newline = /\r\n?|\n/g;
  const delimiters = /[|*_~[\]]/g;
  const marker = /([ \t]*)(>|(?:[-+*]|\d+[.)])(?=[ \t]|$)|\[\^[^\]]+\]:)[ \t]?/y;
  const indents: number[] = [];
  let fence = "";
  let inList = false;
  let afterBlank = false;
  let htmlEnd: RegExp | undefined;
  let lines = 0;
  let footnotes = 0;
  let references = 0;
  let maxDefinition = 0;
  let totalDefinitions = 0;
  let uses = 0;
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
    // A fence inside a list or raw HTML block can end with its container, without a closing run.
    // Only skip the contents of unambiguous top-level fences, even across blank lines.
    const blank = blankLine.test(line);
    const indented = /^(?:  | ?\t)/.test(line);
    if (afterBlank && !blank && !indented) inList = false;
    afterBlank = blank;
    const inHtml = htmlEnd !== undefined;
    if (htmlEnd) {
      if (htmlEnd.test(line)) htmlEnd = undefined;
    } else if (run && !(inList && indented)) {
      // A backtick fence cannot have another backtick in its info string.
      if (run[1]![0] === "~" || !line.includes("`", run[0].length)) {
        fence = run[1]!;
        inList = false;
      }
    }
    if (fence || blank) {
      if (blank) {
        while (text[start] === "\n" || text[start] === "\r") start++;
        newline.lastIndex = start;
      }
      indents.length = 0;
      paragraphDelimiters = 0;
      previousColumns = 0;
      tableColumns = 0;
      continue;
    }

    // GFM autolinks can repeatedly scan a punctuation suffix, even when followed by another letter.
    if (++lines > MAX_LINES || excessivePunctuation(line)) return true;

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
    if (count > quotes) inList = true;
    if (!inHtml && row.startsWith("<")) {
      const end = htmlBlockEnd(row);
      if (end && !end.test(row)) htmlEnd = end;
    }

    const definition = /^\[[^\]]+\]:/.exec(row);
    if (definition) {
      if (++references > MAX_REFERENCES) return true;
      const length = row.length - definition[0].length;
      maxDefinition = Math.max(maxDefinition, length);
      totalDefinitions += length;
    }
    let pipes = 0;
    let lineDelimiters = 0;
    if (count || headingOrRule.test(row)) paragraphDelimiters = 0;
    for (let match = delimiters.exec(line); match; match = delimiters.exec(line)) {
      const token = match[0];
      if (token === "|") {
        if (++pipes > MAX_COLUMNS) return true;
        continue;
      }
      if (++lineDelimiters > MAX_LINE_DELIMITERS || ++totalDelimiters > MAX_DELIMITERS) return true;
      // Underscores in identifiers and repeated rows/items aren't one long run of emphasis.
      if (token !== "_" && token !== "~" && ++paragraphDelimiters > MAX_PARAGRAPH_DELIMITERS) return true;
      if (token === "]" && !definition && line[delimiters.lastIndex] !== "(" && line[delimiters.lastIndex] !== "[") uses++;
    }
    if (maxDefinition * uses > MAX_REFERENCE_CHARS || (totalDefinitions > 50_000 && uses > 5)) return true;
    if (pipes) paragraphDelimiters = 0;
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
