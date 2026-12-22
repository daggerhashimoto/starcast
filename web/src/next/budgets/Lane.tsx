import { useRef, useState, type PointerEvent } from "react";
import { usd, type Budget } from "../sim";
import { aboutShort, along, bars, BIN, niceCeiling, plain, ticks, WINDOW, type Pace } from "./pace";

// Bars are drawn at fixed times and the whole strip slides, so nothing is redrawn as it moves.
const origin = Math.floor(Date.now() / BIN) * BIN;

/**
 * One budget on the shared timeline. Left of the "now" line is what it spent in the last minute.
 * Right of it is how long the money lasts, up to the point where it can't spend any more.
 */
export function Lane({
  budget,
  pace,
  now,
  arrived,
}: {
  budget: Budget;
  pace: Pace;
  now: number;
  /** It hit its cap while you were watching. */
  arrived: boolean;
}) {
  const past = useRef<HTMLDivElement>(null);
  const [pointed, setPointed] = useState<number | null>(null);
  const spent = bars(budget, now);
  const peak = niceCeiling(Math.max(0, ...spent.values()));
  const path = [...spent]
    .map(([t, amount]) => {
      const x = t - origin;
      return `M${x} 100V${(100 - Math.max(3, (amount / peak) * 100)).toFixed(1)}h${BIN * 0.64}V100Z`;
    })
    .join("");
  const slide = { transform: `translateX(${(-(now - origin - WINDOW) / WINDOW) * 100}%)` };

  function point(event: PointerEvent) {
    const box = past.current!.getBoundingClientRect();
    const t = now - WINDOW * (1 - (event.clientX - box.left) / box.width);
    setPointed(Math.floor(t / BIN) * BIN);
  }
  const at =
    pointed === null
      ? null
      : { x: 1 - (now - pointed - BIN / 2) / WINDOW, amount: spent.get(pointed) ?? 0 };

  const { state, cap } = budget;
  const reach = pace.state === "spending" ? along(pace.lasts) : 0;
  const soon = pace.state === "spending" && pace.lasts < WINDOW;
  const [guess, time] = aboutShort(pace.state === "spending" ? pace.lasts : 0);
  const note =
    state === "capped"
      ? `Stopped itself at ${plain(cap)}`
      : state === "stopped"
        ? cap - budget.spent > 0
          ? "Stopped by you"
          : "Empty"
        : pace.state === "idle"
          ? "Not spending"
          : null;
  return (
    <div className={`nx-bud-lane is-${state}${arrived ? " is-arrival" : ""}`}>
      <div
        ref={past}
        className="nx-bud-past"
        onPointerMove={point}
        onPointerLeave={() => setPointed(null)}
      >
        <div className="nx-bud-clip" aria-hidden="true">
          <svg viewBox={`0 0 ${WINDOW} 100`} preserveAspectRatio="none" style={slide}>
            <path d={path} />
          </svg>
        </div>
        {at && at.x > 0 && (
          <span className="nx-bud-tip" style={{ left: `${Math.min(1, at.x) * 100}%` }}>
            <b className="nx-money">{usd(at.amount)}</b> in {BIN / 1000} s,{" "}
            {Math.max(0, Math.round((now - pointed!) / 1000))} s ago
          </span>
        )}
      </div>
      <div className="nx-bud-next">
        {ticks.slice(0, -1).map((tick) => (
          <i key={tick.label} className="nx-bud-tick" style={{ left: `${tick.at * 100}%` }} />
        ))}
        {pace.state === "spending" && (
          <>
            <span
              className={`nx-bud-run${soon ? " is-soon" : ""}`}
              style={{ transform: `scaleX(${reach})` }}
            />
            <span className="nx-bud-end" style={{ transform: `translateX(${reach * 100}%)` }}>
              <i className={soon ? "is-soon" : ""} />
              <span className={reach > 0.45 ? "is-inside" : ""}>
                <span>{guess}</span>
                {time}
              </span>
            </span>
          </>
        )}
        {note && <span className="nx-bud-note">{note}</span>}
      </div>
      <i className="nx-bud-now" />
    </div>
  );
}
