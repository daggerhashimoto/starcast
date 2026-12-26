import { memo, useEffect, useRef } from "react";
import type { DirectoryOffering, OfferingTelemetry } from "../hooks/index.js";
import { fleetStats, scoreOf } from "./fleet.js";
import { number, percent } from "./format.js";

const at = (radius: number, degrees: number) => {
  const angle = ((degrees - 90) * Math.PI) / 180;
  return `${(Math.cos(angle) * radius).toFixed(2)} ${(Math.sin(angle) * radius).toFixed(2)}`;
};
const ticks = (count: number, outer: number, inner: number, skip = 0) =>
  Array.from({ length: count }, (_, i) => skip && i % skip === 0 ? "" :
    `M${at(outer, (i * 360) / count)}L${at(inner, (i * 360) / count)}`).join("");

const fineTicks = ticks(180, 226, 220, 5);
const coarseTicks = ticks(36, 226, 214);
const cross = ticks(8, 820, 246);

/** Each point of the star has a lit and a shaded side, like a cut stone. */
function Facets({ length, waist, turn }: { length: number; waist: number; turn: number }) {
  return [0, 90, 180, 270].map(angle => (
    <g key={angle} transform={`rotate(${angle + turn})`}>
      <path className="lit" d={`M0 0L0 ${-length}L${-waist} ${-waist}Z`} />
      <path className="shaded" d={`M0 0L0 ${-length}L${waist} ${-waist}Z`} />
    </g>
  ));
}

/** A photon on a tilted orbit. Undoing turn and tilt around it keeps the photon round. */
function Photon({ rx, ry, seconds, phase, size, tone = "" }: {
  rx: number; ry: number; seconds: number; phase: number; size: number; tone?: string;
}) {
  const style = { animationDuration: `${seconds}s`, animationDelay: `${-seconds * phase}s` };
  return (
    <g transform={`scale(1 ${ry / rx})`}>
      <g className="turning" style={style}>
        <g transform={`translate(${rx} 0)`}>
          <g className="turning back" style={style}>
            <g transform={`scale(1 ${rx / ry})`}>
              <circle r={size * 2.6} className={`halo ${tone}`} /><circle r={size} className={`photon ${tone}`} />
            </g>
          </g>
        </g>
      </g>
    </g>
  );
}

/** Half a circle less a gap at both ends, in hundredths of the way round. */
const HALF = 46;

/** The left half of a dial, which fills from the bottom. */
function Dial({ share }: { share: number }) {
  const circle = { r: 194, pathLength: 100, transform: `rotate(${90 + (50 - HALF) * 1.8})` };
  return (
    <>
      <circle {...circle} className="dial" strokeDasharray={`${HALF} 100`} />
      <circle {...circle} className="dial value" strokeDasharray={`${Math.min(1, Math.max(0, share)) * HALF} 100`} />
    </>
  );
}

interface SignalProps {
  item: DirectoryOffering | null;
  probe?: OfferingTelemetry;
  offerings: DirectoryOffering[];
  streaming: boolean;
  /** The next message will be end-to-end encrypted. Closes the ring around the star. */
  locked: boolean;
}

/**
 * The model in use as an instrument. The left dial is its Secret Shopper score, the right one its
 * speed next to the fastest listing.
 */
export const Signal = memo(function Signal({ item, probe, offerings, streaming, locked }: SignalProps) {
  const ref = useRef<SVGSVGElement>(null);
  const fastest = fleetStats(offerings).fastest;
  const score = item && scoreOf(item, probe);
  const speed = item?.tokensPerSec ?? null;

  useEffect(() => {
    const svg = ref.current;
    const stage = svg?.parentElement;
    if (!svg || !stage || !matchMedia("(hover: hover) and (prefers-reduced-motion: no-preference)").matches) return;
    function lean(event: PointerEvent) {
      const box = stage!.getBoundingClientRect();
      svg!.style.setProperty("--lean-x", ((event.clientX - box.left) / box.width - 0.5).toFixed(3));
      svg!.style.setProperty("--lean-y", ((event.clientY - box.top) / box.height - 0.5).toFixed(3));
    }
    stage.addEventListener("pointermove", lean);
    return () => stage.removeEventListener("pointermove", lean);
  }, []);

  return (
    <svg ref={ref} className="signal" viewBox="-260 -260 520 520" fill="none" aria-hidden="true"
      data-state={streaming ? "streaming" : "idle"} data-locked={locked}>
      <g className="sky">
        {[262, 340, 436, 552, 690, 850].map(r => <circle key={r} r={r} />)}
        <path d={cross} strokeDasharray="1 9" />
      </g>
      <g className="layer far">
        <g className="turning bezel"><path d={fineTicks} className="fine" /><path d={coarseTicks} /></g>
        <circle r="232" className="hair" />
      </g>
      <Dial share={score ?? 0} />
      <g transform="scale(-1 1)"><Dial share={speed !== null && fastest ? speed / fastest : 0} /></g>
      <g className="layer near">
        <g transform="rotate(-24)">
          <ellipse rx="166" ry="58" className="orbit" />
          <Photon rx={166} ry={58} seconds={26} phase={0.1} size={3.4} />
          <Photon rx={166} ry={58} seconds={26} phase={0.62} size={2} />
          <g className="burst">
            <Photon rx={166} ry={58} seconds={3.4} phase={0.2} size={2.6} />
            <Photon rx={166} ry={58} seconds={3.4} phase={0.7} size={2.6} />
          </g>
        </g>
        <g transform="rotate(38)">
          <ellipse rx="150" ry="46" className="orbit" />
          <Photon rx={150} ry={46} seconds={19} phase={0.4} size={2.6} tone="amber" />
          <g className="burst"><Photon rx={150} ry={46} seconds={2.6} phase={0.5} size={2.4} tone="amber" /></g>
        </g>
      </g>
      <circle r="102" className="hair" />
      <circle r="96" className="lock" pathLength="96" transform="rotate(-90)" />
      <g className="prism">
        <g opacity=".62"><Facets length={50} waist={8} turn={45} /></g>
        <Facets length={84} waist={13} turn={0} />
        <path d="M0 -84V84M-84 0H84" className="edge" />
      </g>
      {item && (
        <g className="readouts">
          <text x="-250" y="-230">Score</text><text x="-250" y="-206" className="figure">{percent(score)}</text>
          <text x="250" y="-230" textAnchor="end">Tok/s</text>
          <text x="250" y="-206" textAnchor="end" className="figure">{number(speed)}</text>
          <text x="-250" y="220">First token</text>
          <text x="-250" y="242" className="figure">{item.ttftMs === null ? "—" : `${number(item.ttftMs)} ms`}</text>
          <text x="250" y="220" textAnchor="end">Cipher</text>
          <text x="250" y="242" textAnchor="end" className="figure">{locked ? "AES-256-GCM" : "none"}</text>
        </g>
      )}
    </svg>
  );
});
