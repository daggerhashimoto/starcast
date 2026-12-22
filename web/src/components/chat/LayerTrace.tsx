import { memo, useId, useState, type CSSProperties } from "react";
import { truncateId } from "../../config/contracts";
import { CopyButton } from "../Controls";
import { Scrub } from "./Scrub";

interface Props {
  /** The layer with a mismatch. */
  layer?: number;
  /** Layers still in question during a dispute. The rest go dark. */
  bounds?: { lo: number; hi: number };
  count?: number;
  /** One hash per layer. Each sets the light in its plate, so every reply leaves its own pattern. */
  hashes?: string[];
  /** Lets people pick a layer and read its hash. Needs `hashes`. */
  inspect?: boolean;
  /** Passes a light through the plates once, when the trace first appears. */
  reveal?: boolean;
}

const WIDTH = 686;
const TOP = 46;
const PLATE = 142;
/** Where the visible edge of the first plate starts, and how far the last one is from it. */
const EDGE = 31;
const SPAN = 638.73;

const FACE = `M0 12 11 0h3l24 13v${PLATE - 24}L27 ${PLATE}h-3L0 ${PLATE - 13}Z`;
const BACK_SPINE = `M0 12 11 0h3L3 12V${PLATE - 13}H0Z`;
const CAP = "M0 12 11 0H14L38 13 27 25h-3Z";
const EDGES = `M0 12 11 0H14L38 13 27 25H24L0 12ZM3 12 14 0M3 14v${PLATE - 29}l20 11V25`;
const FRONT_SPINE = `M24 25h3v${PLATE - 25}h-3Z`;
const SIDE = `M27 25 38 13v${PLATE - 24}L27 ${PLATE}Z`;

/** The first byte of a layer's hash sets how much light its plate holds. */
function light(hash?: string) {
  const byte = parseInt(hash?.slice(0, 2) || "50", 16) / 255 || 0;
  const length = 10 + byte * 74;
  return { y: 86 - length / 2, length };
}

const Plate = memo(function Plate({
  n,
  x,
  id,
  hash,
  mismatch,
  picked,
  lift,
  dark,
  delay,
}: {
  n: number;
  x: number;
  id: string;
  hash?: string;
  mismatch: boolean;
  picked: boolean;
  lift: number;
  dark: boolean;
  delay?: number;
}) {
  const paint = (name: string) => `url(#${id}-${name})`;
  const spine = paint(mismatch ? "amber" : picked ? "lit" : "spine");
  const edge = mismatch ? "#ffdda8" : picked ? "#f2fffb" : "#a5f8d6";
  const { y, length } = light(hash);
  return (
    <g
      data-layer={n}
      className={dark ? "sc-plate is-dark" : "sc-plate"}
      transform={`translate(${x} ${TOP})`}
    >
      <title>Layer {n}</title>
      <g
        className="sc-plate-lift"
        style={{
          transform: `translateY(${-lift}px)`,
          animationDelay: delay == null ? undefined : delay + "ms",
        }}
      >
        <path
          d={FACE}
          stroke={edge}
          strokeOpacity=".6"
          fill={paint(mismatch ? "amber" : picked ? "lit" : "panel")}
        />
        <path d={BACK_SPINE} fill={spine} />
        <path d={CAP} fill={paint(mismatch ? "amber" : picked ? "lit" : "side")} opacity=".6" />
        <path d={EDGES} stroke={edge} strokeOpacity=".8" />
        <path d={FRONT_SPINE} fill={spine} opacity={mismatch || picked ? 1 : 0.62} />
        {!mismatch && !picked && (
          <>
            <path d={`M24 ${y}h3v${length}h-3Z`} fill="#f1fffa" />
            <path d={`M27 ${y} 38 ${y - 12}v${length}L27 ${y + length}Z`} fill="#8dffd9" opacity=".5" />
          </>
        )}
        {delay != null && (
          <path className="sc-glint" d={SIDE} fill="#effff9" style={{ animationDelay: delay + "ms" }} />
        )}
      </g>
    </g>
  );
});

/** The model's layers as glass plates. Layer 0 is in front. */
export const LayerTrace = memo(function LayerTrace({
  layer,
  bounds,
  count = 48,
  hashes,
  inspect = false,
  reveal = false,
}: Props) {
  const id = useId();
  const [hover, setHover] = useState<number>();
  const [kept, setKept] = useState<number>();
  const total = Math.max(2, count);
  const last = total - 1;
  const step = SPAN / last;
  const picked = hover ?? kept;
  const hash = picked == null ? undefined : hashes?.[picked];
  const at = (n: number) => ((7 + EDGE + n * step) / WIDTH) * 100;
  return (
    <figure className="sc-trace">
      <div className="sc-trace-view">
        <svg
          viewBox={`0 0 ${WIDTH} 204`}
          preserveAspectRatio="none"
          className="sc-layers"
          fill="none"
          role="img"
          aria-label={`${total} model layers${layer != null ? ", layer " + layer + " highlighted" : ""}`}
        >
          <defs>
            <linearGradient id={id + "-panel"} x1=".42" y1="0" x2=".54" y2="1">
              <stop stopColor="#b1fae3" stopOpacity=".16" />
              <stop offset=".17" stopColor="#7fd8c0" stopOpacity=".3" />
              <stop offset=".4" stopColor="#43695f" stopOpacity=".42" />
              <stop offset=".72" stopColor="#1f2f2a" stopOpacity=".8" />
              <stop offset="1" stopColor="#6fdcc0" stopOpacity=".34" />
            </linearGradient>
            <linearGradient id={id + "-spine"} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor="#fcfffd" />
              <stop offset=".08" stopColor="#a5f3d6" />
              <stop offset=".3" stopColor="#3f7265" />
              <stop offset=".74" stopColor="#24564b" />
              <stop offset="1" stopColor="#b9f6e0" />
            </linearGradient>
            <linearGradient id={id + "-side"} x1="0" y1=".6" x2=".95" y2=".3">
              <stop stopColor="#96f0d3" />
              <stop offset=".36" stopColor="#548575" />
              <stop offset=".67" stopColor="#e0fff1" />
              <stop offset="1" stopColor="#a0ffe0" />
            </linearGradient>
            <linearGradient id={id + "-lit"} x1=".2" y1="0" x2=".8" y2="1">
              <stop stopColor="#ffffff" />
              <stop offset=".3" stopColor="#d5fff0" />
              <stop offset=".75" stopColor="#7eeac6" />
              <stop offset="1" stopColor="#e8fff7" />
            </linearGradient>
            <linearGradient id={id + "-amber"} x1=".15" y1="0" x2=".8" y2="1">
              <stop stopColor="#ffe6a8" />
              <stop offset=".1" stopColor="#ffb067" />
              <stop offset=".52" stopColor="#e2712b" />
              <stop offset=".91" stopColor="#ffcd81" />
              <stop offset="1" stopColor="#fff9d5" />
            </linearGradient>
            <radialGradient id={id + "-ground"}>
              <stop stopColor="#5deeb2" stopOpacity=".3" />
              <stop offset="1" stopColor="#5deeb2" stopOpacity="0" />
            </radialGradient>
          </defs>
          <ellipse cx="343" cy="180" rx="340" ry="24" fill={`url(#${id}-ground)`} />
          {Array.from({ length: total }, (_, i) => {
            const n = last - i;
            const near = picked == null ? 9 : Math.abs(picked - n);
            return (
              <Plate
                key={n}
                n={n}
                x={7 + n * step}
                id={id}
                hash={hashes?.[n]}
                mismatch={layer === n}
                picked={near === 0 && layer !== n}
                lift={layer === n ? 38 : [20, 9, 3][near] ?? 0}
                dark={!!bounds && layer !== n && (n < bounds.lo || n > bounds.hi)}
                delay={reveal ? Math.round((n / last) * 420) : undefined}
              />
            );
          })}
        </svg>
        {inspect && hashes && (
          <Scrub
            count={total}
            value={picked}
            start={layer}
            label="Layer"
            text={picked == null ? "None picked" : `${picked}, hash ${truncateId(hashes[picked], 7, 7)}`}
            left={at(-0.5)}
            width={(total * step * 100) / WIDTH}
            onHover={setHover}
            onPick={setKept}
          />
        )}
      </div>
      <figcaption>
        <span className="sc-trace-ends">
          <span hidden={layer != null && layer / last < 0.2}>Layer 0</span>
          {layer != null && (
            <span className="sc-gold sc-layer-index" style={{ "--at": at(layer) + "%" } as CSSProperties}>
              Layer {layer}
            </span>
          )}
          <span hidden={layer != null && layer / last > 0.8}>Layer {last}</span>
        </span>
        {inspect && hashes && (
          <span className="sc-readout">
            {picked == null || !hash ? (
              <span>Pick a layer to see its hash.</span>
            ) : (
              <>
                <strong className={picked === layer ? "sc-gold" : undefined}>Layer {picked}</strong>
                <code title={hash}>{truncateId(hash, 7, 7)}</code>
                <CopyButton key={picked} label={`Copy the hash of layer ${picked}`} value={hash} />
              </>
            )}
          </span>
        )}
      </figcaption>
    </figure>
  );
});
