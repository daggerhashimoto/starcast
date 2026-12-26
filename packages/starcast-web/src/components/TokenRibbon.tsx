import { memo } from "react";

/** Strokes in a group, on the live trail, and in the mark on a finished receipt. */
const GROUP = 8;
const TRAIL = 80;
const MARK = 16;
const PITCH = 4.6;
const GAP = 3.4;

const reach = (stroke: number) => stroke * PITCH + Math.floor(stroke / GROUP) * GAP;

/**
 * Tokens as strokes of light. While a reply streams, the newest stroke comes first and pushes the others to
 * the right. A group stays dim while it grows and lights up from its newest stroke once it is full.
 * Without `drawn` it is the short mark on a finished receipt, lit throughout.
 */
export const TokenRibbon = memo(function TokenRibbon({ drawn = 0, done = false }: { drawn?: number; done?: boolean }) {
  const lit = Math.floor(drawn / GROUP) * GROUP;
  // The mark always looks the same, so receipts line up under each other.
  const front = done ? MARK - 1 : drawn - 1;
  const shown = done ? MARK : Math.min(drawn, TRAIL);
  const width = Math.ceil(reach(done ? MARK : TRAIL) + GAP);
  return (
    <svg className="sc-ribbon" data-live={!done} viewBox={`0 0 ${width} 21`} preserveAspectRatio="xMinYMid slice" fill="none"
      aria-hidden="true">
      <g style={{ transform: `translateX(${reach(Math.max(0, front))}px)` }}>
        {Array.from({ length: shown }, (_, rank) => {
          const stroke = front - rank;
          const place = GROUP - 1 - (stroke % GROUP);
          return (
            <path key={stroke} className={done || stroke < lit ? "lit" : undefined} d={`M${(1 - reach(stroke)).toFixed(1)} 18.5l3.75-15`}
              style={{ animationDelay: `${done ? rank * 12 : place * 22}ms` }}
              strokeOpacity={(0.7 + 0.3 * Math.cos(stroke * 0.68)).toFixed(2)} stroke="currentColor" strokeWidth="1.9" />
          );
        })}
      </g>
    </svg>
  );
});
