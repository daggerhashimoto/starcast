/** Bound paragraph layout even when the text is inside a Markdown fence. */
export function hasExcessiveBidi(text: string): boolean {
  if (text.length <= 100) return false;
  let previous = 0;
  let switches = 0;
  let controls = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    let direction: number;
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57)) {
      direction = 1;
    } else if ((c >= 0x0590 && c <= 0x08ff) || (c >= 0xfb1d && c <= 0xfdff) || (c >= 0xfe70 && c <= 0xfefc)) {
      direction = -1;
    } else {
      if ((c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069) || c === 0x200e || c === 0x200f) {
        if (++controls > 100) return true;
      }
      continue;
    }
    if (previous && previous !== direction && ++switches > 500) return true;
    previous = direction;
  }
  return false;
}

// The reasoning panel styles descendant divs. Only the outer panel needs a box.
const chunkStyle = { margin: 0, padding: 0, border: 0, background: "none" };

/** Separate blocks bound BiDi layout. The Unicode match keeps surrogate pairs together. */
export function PlainContent({ text }: { text: string }) {
  if (text.length <= 4_096 && !hasExcessiveBidi(text)) return text;
  return text.match(/.{1,512}/gsu)?.map((chunk, i) => (
    <div className="plain-chunk" key={i} style={chunkStyle}>{chunk}</div>
  ));
}

export function PlainText({ text, className }: { text: string; className?: string }) {
  return <div className={className} dir="auto"><PlainContent text={text} /></div>;
}
