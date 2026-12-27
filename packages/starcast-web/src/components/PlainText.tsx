const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;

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
    } else if ((cp >= 0x0600 && cp <= 0x0605) || (cp >= 0x0660 && cp <= 0x0669) ||
               (cp >= 0x066b && cp <= 0x066c) || cp === 0x06dd || (cp >= 0x06f0 && cp <= 0x06f9) ||
               (cp >= 0x0890 && cp <= 0x0891) || cp === 0x08e2 || (cp >= 0x10d30 && cp <= 0x10d39) ||
               (cp >= 0x10d40 && cp <= 0x10d49) || (cp >= 0x10e60 && cp <= 0x10e7e)) {
      direction = 1; // Unicode 16 AN/EN numbers inside RTL blocks.
    } else if ((cp >= 0x0590 && cp <= 0x08ff) || (cp >= 0xfb1d && cp <= 0xfdff) ||
               (cp >= 0xfe70 && cp <= 0xfefc) || (cp >= 0x10800 && cp <= 0x10fff) ||
               (cp >= 0x1e800 && cp <= 0x1efff)) {
      direction = -1;
    } else if (/[\s\p{Mn}\p{Me}\p{Cc}\p{Cf}]/u.test(String.fromCodePoint(cp))) {
      continue;
    } else {
      // Symbols, numbers and private-use characters can also be strong LTR.
      direction = 1;
    }
    if (previous && previous !== direction && ++switches > 500) return true;
    previous = direction;
  }
  return false;
}

/** Bound complex-script runs and stacked marks. Only whitespace resets the mark budget. */
export function hasRiskyRun(text: string): boolean {
  if (text.length <= 12) return false;
  let run = 0;
  let runMarks = 0;
  let consecutiveMarks = 0;
  for (const char of text) {
    if (/\s/u.test(char)) {
      run = 0;
      runMarks = 0;
      consecutiveMarks = 0;
      continue;
    }
    if (/\p{M}/u.test(char)) {
      if (++consecutiveMarks > 12 || ++runMarks > 600) return true;
    } else {
      consecutiveMarks = 0;
      if (char.codePointAt(0)! < 0x80 || cjk.test(char)) continue;
    }
    if (++run > 1_500) return true;
  }
  return false;
}

export function needsSafePlainText(text: string): boolean {
  return hasExcessiveBidi(text) || hasRiskyRun(text);
}

function chunkEnd(text: string, start: number, chunkSize: number): number {
  const end = start + chunkSize;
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

/** Give ordinary lines more room while bounding risky layout to 512 UTF-16 units per block. */
export function PlainContent({ text }: { text: string }) {
  const risky = needsSafePlainText(text);
  if (!risky && text.length <= 32_768) return text;
  const chunkSize = risky ? 512 : 2_048;
  const chunks = [];
  for (let start = 0; start < text.length;) {
    const end = chunkEnd(text, start, chunkSize);
    chunks.push(<div className="plain-chunk" key={start} style={chunkStyle}>{text.slice(start, end)}</div>);
    start = end;
  }
  return chunks;
}

export function PlainText({ text, className }: { text: string; className?: string }) {
  return <div className={className} dir="auto"><PlainContent text={text} /></div>;
}
