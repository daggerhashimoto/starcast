const CHUNK_SIZE = 512;

/** Bound paragraph layout even when the text is inside a Markdown fence. */
export function hasExcessiveBidi(text: string): boolean {
  if (text.length <= 100) return false;
  let previous = 0;
  let switches = 0;
  let controls = 0;
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    i += cp > 0xffff ? 2 : 1;
    let direction: number;
    if (cp < 0x80) {
      if (!((cp >= 65 && cp <= 90) || (cp >= 97 && cp <= 122) || (cp >= 48 && cp <= 57))) continue;
      direction = 1;
    } else if ((cp >= 0x202a && cp <= 0x202e) || (cp >= 0x2066 && cp <= 0x2069) ||
               cp === 0x200e || cp === 0x200f || cp === 0x061c) {
      if (++controls > 100) return true;
      continue;
    } else if ((cp >= 0x0590 && cp <= 0x08ff) || (cp >= 0xfb1d && cp <= 0xfdff) ||
               (cp >= 0xfe70 && cp <= 0xfefc) || (cp >= 0x10800 && cp <= 0x10fff) ||
               (cp >= 0x1e800 && cp <= 0x1efff)) {
      direction = -1;
    } else if (/\p{L}/u.test(String.fromCodePoint(cp))) {
      direction = 1;
    } else {
      continue;
    }
    if (previous && previous !== direction && ++switches > 500) return true;
    previous = direction;
  }
  return false;
}

/** Count runs in code points. Whitespace resets the run, but not the total mark count. */
export function hasRiskyRun(text: string): boolean {
  if (text.length <= 200) return false;
  let run = 0;
  let marks = 0;
  for (const char of text) {
    run = /\s/u.test(char) ? 0 : run + 1;
    if (run > CHUNK_SIZE || (/\p{M}/u.test(char) && ++marks > 200)) return true;
  }
  return false;
}

export function needsSafePlainText(text: string): boolean {
  return hasExcessiveBidi(text) || hasRiskyRun(text);
}

function chunkEnd(text: string, start: number): number {
  const end = start + CHUNK_SIZE;
  if (end >= text.length) return text.length;
  // Search only this window. Keeping the newline on the preceding block avoids a blank line.
  const window = text.slice(start, end);
  const newline = window.lastIndexOf("\n");
  if (newline >= 0) return start + newline + 1;
  const space = Math.max(window.lastIndexOf(" "), window.lastIndexOf("\t"));
  if (space >= 0) return start + space + 1;
  return text.codePointAt(end - 1)! > 0xffff ? end - 1 : end;
}

// The reasoning panel styles descendant divs. Only the outer panel needs a box.
const chunkStyle = { margin: 0, padding: 0, border: 0, background: "none" };

/** Keep ordinary lines intact and bound expensive layout to 512 UTF-16 units per block. */
export function PlainContent({ text }: { text: string }) {
  if (text.length <= 32_768 && !needsSafePlainText(text)) return text;
  const chunks = [];
  for (let start = 0; start < text.length;) {
    const end = chunkEnd(text, start);
    chunks.push(<div className="plain-chunk" key={start} style={chunkStyle}>{text.slice(start, end)}</div>);
    start = end;
  }
  return chunks;
}

export function PlainText({ text, className }: { text: string; className?: string }) {
  return <div className={className} dir="auto"><PlainContent text={text} /></div>;
}
