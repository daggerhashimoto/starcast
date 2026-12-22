import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

type Point = [x: number, y: number];

/** Cuts an edge like a key: one tooth per hex digit, so every receipt has its own. */
function teeth(hex: string, width: number, count: number, depth: number): Point[] {
  const pitch = width / count;
  const slant = Math.min(6, pitch * 0.34);
  return Array.from({ length: count }, (_, i): Point[] => {
    const y = (Math.floor(parseInt(hex[i % hex.length], 16) / 3) / 5) * depth;
    return [
      [i ? i * pitch + slant / 2 : 0, y],
      [i < count - 1 ? (i + 1) * pitch - slant / 2 : width, y],
    ];
  }).flat();
}
const line = (points: Point[], dy = 0) =>
  points.map(([x, y]) => `${x.toFixed(2)} ${(y + dy).toFixed(2)}`).join("L");

function Glass({ side, cut, depth, corner }: { side: "top" | "base"; cut: string; depth: number; corner: number }) {
  const id = useId();
  const ref = useRef<SVGSVGElement>(null);
  const [{ w, h }, setBox] = useState({ w: 0, h: 0 });
  useLayoutEffect(() => {
    const el = ref.current!.parentElement!;
    const measure = () => setBox({ w: el.offsetWidth, h: el.offsetHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const edge = w ? teeth(cut, w, w < 560 ? 24 : 48, depth) : [];
  const top = side === "top";
  const seam = `M${line(edge, top ? h - depth : 0)}`;
  const shape = !w
    ? ""
    : top
      ? `${seam}V0H${corner}L0 ${corner}Z`
      : `${seam}V${h - corner}L${w - corner} ${h}H0Z`;
  const paint = (name: string) => `url(#${id}${name})`;
  return (
    <svg ref={ref} className="nx-rcpt-glass" width={w} height={h} aria-hidden="true">
      <defs>
        <linearGradient id={`${id}fill`} x1="0" y1="0" x2=".7" y2="1">
          <stop stopColor={top ? "#1c2a27" : "#121b19"} />
          <stop offset=".45" stopColor={top ? "#101817" : "#0e1514"} />
          <stop offset="1" stopColor={top ? "#0c1211" : "#0b1010"} />
        </linearGradient>
        <linearGradient id={`${id}line`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#e9fff8" stopOpacity=".62" />
          <stop offset=".3" stopColor="#c8ffee" stopOpacity=".2" />
          <stop offset=".72" stopColor="#c8ffee" stopOpacity=".14" />
          <stop offset="1" stopColor="#a5f8dc" stopOpacity=".6" />
        </linearGradient>
        <linearGradient id={`${id}sheen`} x1="0" y1="0" x2="1" y2=".25">
          <stop offset=".12" stopColor="#cffff0" stopOpacity="0" />
          <stop offset=".2" stopColor="#cffff0" stopOpacity=".05" />
          <stop offset=".31" stopColor="#cffff0" stopOpacity=".018" />
          <stop offset=".32" stopColor="#cffff0" stopOpacity="0" />
        </linearGradient>
        <radialGradient
          id={`${id}light`}
          gradientUnits="userSpaceOnUse"
          gradientTransform={`translate(${w * 0.36} ${top ? h - depth / 2 : depth / 2}) scale(${w * 0.62} ${Math.min(150, h * 0.62)})`}
          cx="0"
          cy="0"
          r="1"
        >
          <stop stopColor="var(--seam)" stopOpacity=".3" />
          <stop offset=".45" stopColor="var(--seam)" stopOpacity=".085" />
          <stop offset="1" stopColor="var(--seam)" stopOpacity="0" />
        </radialGradient>
      </defs>
      <path d={shape} fill={paint("fill")} />
      <path d={shape} fill={paint("sheen")} />
      <path className="nx-rcpt-light" d={shape} fill={paint("light")} />
      <path className="nx-rcpt-outline" d={shape} fill="none" stroke={paint("line")} />
      {w > 0 && !top && (
        <path
          className="nx-rcpt-facet"
          d={`M${w} ${h - corner}V${h - corner * 0.46}L${w - corner * 0.46} ${h}H${w - corner}Z`}
        />
      )}
      {w > 0 && <path className="nx-rcpt-seam" d={seam} />}
    </svg>
  );
}

/**
 * A receipt in two halves, like a tally stick. The edge between them is cut from the numbers that
 * were signed, so the halves close only when the receipt still says what was signed.
 */
export function Slab({
  top,
  base,
  cut,
  other,
  fit,
  small = false,
}: {
  top: ReactNode;
  base: ReactNode;
  cut: string;
  other: string;
  fit: "apart" | "shut" | "never" | "missing";
  small?: boolean;
}) {
  const depth = small ? 8 : 15;
  const corner = small ? 14 : 26;
  return (
    <div className={`nx-rcpt-slab is-${fit}${small ? " is-small" : ""}`} style={{ ["--depth" as string]: `${depth}px` }}>
      <div className="nx-rcpt-top">
        <Glass side="top" cut={cut} depth={depth} corner={corner} />
        {top}
      </div>
      <div className="nx-rcpt-base">
        <Glass side="base" cut={other} depth={depth} corner={corner} />
        {base}
      </div>
    </div>
  );
}
