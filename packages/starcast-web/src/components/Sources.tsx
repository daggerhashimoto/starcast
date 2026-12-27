import { useLayoutEffect, useRef, useState } from "react";
import type { WebSource } from "../lib/web_search.js";

/** The link to a source. Its address was checked when the reply arrived, and when it was read back. */
export const describeSource = ({ index, title, domain, url }: WebSource) => ({
  href: url,
  target: "_blank",
  rel: "noopener noreferrer",
  title: title === domain ? domain : `${title} · ${domain}`,
  "aria-label": `Source ${index}: ${title} (${domain})`,
});

/** One row that scrolls sideways. It never asks a site for its icon: that would tell it who reads this. */
export function Sources({ sources }: { sources: readonly WebSource[] }) {
  const row = useRef<HTMLOListElement>(null);
  const [fade, setFade] = useState("");
  function update() {
    const { scrollLeft, clientWidth, scrollWidth } = row.current!;
    const hidden = [scrollLeft > 2 && "left", scrollLeft + clientWidth < scrollWidth - 2 && "right"];
    setFade(hidden.filter(Boolean).join(" "));
  }
  useLayoutEffect(() => {
    if (!row.current) return;
    update();
    const observer = new ResizeObserver(update);
    observer.observe(row.current);
    return () => observer.disconnect();
  }, [sources]);

  if (!sources.length) return null;
  return (
    <section className="sources" aria-label="Web sources">
      <span className="sources-label" aria-hidden="true">Sources</span>
      <ol ref={row} className="sources-row" aria-label="Sources" data-fade={fade || undefined} onScroll={update}>
        {sources.map(source => (
          <li key={source.index}>
            <a {...describeSource(source)}>
              <span className="source-index">{source.index}</span>
              <span className="source-domain">{source.domain}</span>
            </a>
          </li>
        ))}
      </ol>
    </section>
  );
}
