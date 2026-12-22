import { useEffect, useRef, useState, type CSSProperties } from "react";

const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Eases each number towards its target, so 20 updates a second look continuous. */
export function useSmooth(targets: number[]): number[] {
  const [shown, setShown] = useState(targets);
  const goal = useRef(targets);
  goal.current = targets;
  const key = targets.join();
  useEffect(() => {
    if (still()) return;
    let frame = 0;
    let before = performance.now();
    let now = shown;
    const step = (time: number) => {
      const pull = 1 - Math.exp(-(time - before) / 80);
      before = time;
      now = goal.current.map((to, i) => {
        const from = now[i] ?? to;
        return Math.abs(to - from) < to * 0.001 ? to : from + (to - from) * pull;
      });
      setShown(now);
      if (now.some((v, i) => v !== goal.current[i])) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
    // Restarts from wherever it is now each time a target moves.
  }, [key]);
  return still() || shown.length !== targets.length ? targets : shown;
}

/**
 * One lane. How thick it is shows dollars per second, how long it is shows seconds, so its area is
 * the bill. `hidden` and `total` are shares of the full width.
 */
export function Stream({
  thick,
  hidden = 0,
  total = 0,
  flow,
  state = "ready",
}: {
  /** 0 to 1, against the thickest lane. */
  thick: number;
  hidden?: number;
  total?: number;
  /** Tokens a second. Only while waiting to start. */
  flow?: number;
  state?: "ready" | "running" | "over";
}) {
  const at = (share: number) => ({ transform: `translateX(${(Math.min(1, share) - 1) * 100}%)` });
  return (
    <span
      className={`nx-race-stream is-${state}`}
      style={{ "--thick": thick } as CSSProperties}
      aria-hidden="true"
    >
      {flow && <i className="nx-race-flow" style={{ animationDuration: `${(24 / flow) * 1.8}s` }} />}
      {total > 0 && <i className="nx-race-words" style={at(total)} />}
      {hidden > 0 && <i className="nx-race-hidden" style={at(hidden)} />}
    </span>
  );
}
