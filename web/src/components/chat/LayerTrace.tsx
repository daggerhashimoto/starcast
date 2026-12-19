import { memo, useId } from "react";

interface Props {
  layer?: number;
  bounds?: { lo: number; hi: number };
  count?: number;
}
export const LayerTrace = memo(function LayerTrace({ layer, bounds, count = 48 }: Props) {
  const id = useId();
  const total = Math.max(2, count);
  const last = total - 1;
  const step = 638.73 / last;
  const paint = (name: string) => `url(#${id}-${name})`;
  return (
    <figure className="sc-trace">
      <svg
        viewBox="0 0 686 162"
        className="sc-layers"
        fill="none"
        role="img"
        aria-label={`${total} model layers${layer != null ? ", layer " + layer + " highlighted" : ""}`}
      >
        <defs>
          <linearGradient id={id + "-panel"} x1=".42" y1="0" x2=".54" y2="1">
            <stop stopColor="#b1fae3" stopOpacity=".18" />
            <stop offset=".17" stopColor="#91f2d8" stopOpacity=".35" />
            <stop offset=".36" stopColor="#598c80" stopOpacity=".36" />
            <stop offset=".64" stopColor="#263631" stopOpacity=".76" />
            <stop offset=".9" stopColor="#334741" stopOpacity=".58" />
            <stop offset="1" stopColor="#8cfae0" stopOpacity=".42" />
          </linearGradient>
          <linearGradient id={id + "-spine"} x1="0" y1="0" x2="0" y2="1">
            <stop stopColor="#fcfffd" />
            <stop offset=".11" stopColor="#b2fae0" />
            <stop offset=".24" stopColor="#54877d" />
            <stop offset=".35" stopColor="#d2fff1" />
            <stop offset=".4" stopColor="#7cd9ba" />
            <stop offset=".63" stopColor="#2c6358" />
            <stop offset=".89" stopColor="#769d90" />
            <stop offset="1" stopColor="#effffb" />
          </linearGradient>
          <linearGradient id={id + "-side"} x1="0" y1=".6" x2=".95" y2=".3">
            <stop stopColor="#96f0d3" />
            <stop offset=".36" stopColor="#548575" />
            <stop offset=".67" stopColor="#e0fff1" />
            <stop offset="1" stopColor="#a0ffe0" />
          </linearGradient>
          <linearGradient id={id + "-amber"} x1=".15" y1="0" x2=".8" y2="1">
            <stop stopColor="#ffe6a8" />
            <stop offset=".1" stopColor="#ffb067" />
            <stop offset=".52" stopColor="#e2712b" />
            <stop offset=".91" stopColor="#ffcd81" />
            <stop offset="1" stopColor="#fff9d5" />
          </linearGradient>
          <radialGradient id={id + "-ground"}>
            <stop stopColor="#5deeb2" stopOpacity=".28" />
            <stop offset="1" stopColor="#5deeb2" stopOpacity="0" />
          </radialGradient>
        </defs>
        <ellipse cx="338" cy="129" rx="335" ry="30" fill={paint("ground")} />
        <path
          d="M4 54H681M4 91H681M4 128H681"
          stroke="#ccfff0"
          strokeOpacity=".14"
          strokeDasharray="1 5"
        />
        {Array.from({ length: total }, (_, i) => {
          const n = last - i,
            active = layer === n;
          const spine = paint(active ? "amber" : "spine");
          const edge = active ? "#ffdda8" : "#a5f8d6";
          return (
            <g
              key={n}
              data-layer={n}
              opacity={bounds && !active && (n < bounds.lo || n > bounds.hi) ? 0.23 : 1}
              transform={`translate(${7 + n * step} ${active ? 15 : 49})`}
            >
              <title>Layer {n}</title>
              <path
                d="M0 12 11 0h3l24 13v66L27 90h-3L0 77Z"
                stroke={edge}
                strokeOpacity=".67"
                strokeWidth=".6"
                fill={paint(active ? "amber" : "panel")}
              />
              <path d="M0 12 11 0h3L3 12V77H0Z" fill={spine} />
              <path
                d="M0 12 11 0H14L38 13 27 25h-3Z"
                fill={paint(active ? "amber" : "side")}
                opacity=".55"
              />
              <path
                d="M0 12 11 0H14L38 13 27 25H24L0 12ZM3 12 14 0M3 14v61l20 11V25"
                stroke={edge}
                strokeWidth=".8"
              />
              <path d="M24 25h3v65h-3Z" fill={spine} />
              <path d="M3 50 24 30v7L3 57Z" fill={edge} opacity=".2" />
            </g>
          );
        })}
      </svg>
      <figcaption className="sc-split sc-mono">
        <span className={layer === 0 ? "sc-gold" : undefined}>L00</span>
        {layer != null && layer > 0 && layer < last && (
          <span
            className="sc-gold sc-layer-index"
            style={{ left: `clamp(4.5ch, ${((26 + layer * step) / 686) * 100}%, 100% - 4.5ch)` }}
          >
            L{String(layer).padStart(2, "0")}
          </span>
        )}
        <span className={layer === last ? "sc-gold" : undefined}>L{String(last).padStart(2, "0")}</span>
      </figcaption>
    </figure>
  );
});
