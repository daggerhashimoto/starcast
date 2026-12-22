import { useState, type KeyboardEvent, type PointerEvent } from "react";
import { type Budget, type Entry } from "../sim";
import { ago, capSteps, clock, plain, remember, spentSoFar } from "./pace";

/** Everything a budget has spent, under the cap it can't pass. */
export function Ceiling({
  budget,
  entries,
  now,
}: {
  budget: Budget;
  entries: Entry[];
  now: number;
}) {
  const [at, setAt] = useState<number | null>(null);
  const start = budget.createdAt;
  const span = Math.max(10_000, now - start);
  const steps = capSteps(budget, entries, span / 200);
  const points = [...remember(budget), { t: now, spent: budget.spent }];
  const top = Math.max(1, ...steps.map((s) => s.cap)) * 1.24;
  const x = (t: number) => Math.max(0, Math.min(1000, ((t - start) / span) * 1000));
  const y = (units: number) => 100 - (units / top) * 100;

  const line = points
    .map((p, i) => `${i ? "L" : "M"}${x(p.t).toFixed(1)} ${y(p.spent).toFixed(2)}`)
    .join("");
  const edge = steps
    .map((s, i) => `${i ? `H${x(s.t).toFixed(1)}V` : "M0 "}${y(s.cap).toFixed(2)}`)
    .join("");

  // Everything above the cap, walked back from right to left.
  const beyond = ["0% 0%", "100% 0%"]
    .concat(
      steps
        .map((s, i) => {
          const until = i + 1 < steps.length ? x(steps[i + 1].t) / 10 : 100;
          return `${until}% ${y(s.cap)}%, ${i ? x(s.t) / 10 : 0}% ${y(s.cap)}%`;
        })
        .reverse(),
    )
    .join(", ");

  const when = at === null ? now : start + at * span;
  const spent = points.filter((p) => p.t <= when).at(-1)?.spent ?? 0;
  const cap = (steps.filter((s) => s.t <= when).at(-1) ?? steps[0])?.cap ?? budget.cap;
  const share = at ?? 1;

  const point = (event: PointerEvent) => {
    const box = event.currentTarget.getBoundingClientRect();
    setAt(Math.max(0, Math.min(1, (event.clientX - box.left) / box.width)));
  };
  function onKey(event: KeyboardEvent) {
    const step = { ArrowLeft: -0.025, ArrowRight: 0.025, Home: -1, End: 1 }[event.key];
    if (!step) return;
    event.preventDefault();
    setAt(Math.max(0, Math.min(1, share + step)));
  }
  return (
    <figure className="nx-bud-ceiling">
      <figcaption>
        <span>{at === null ? "Spent so far" : clock(when)}</span>
        <b className="nx-money">{spentSoFar(spent)}</b>
        <span>of {plain(cap)}</span>
      </figcaption>
      <div
        className="nx-bud-plot"
        role="slider"
        tabIndex={0}
        aria-label={`What ${budget.name} has spent over time`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(share * 100)}
        aria-valuetext={`${clock(when)}, ${spentSoFar(spent)} spent of a ${plain(cap)} cap`}
        onPointerMove={point}
        onPointerDown={point}
        onPointerLeave={() => setAt(null)}
        onKeyDown={onKey}
        onBlur={() => setAt(null)}
      >
        <div className="nx-bud-hatch" style={{ clipPath: `polygon(${beyond})` }} />
        <svg viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true">
          <path className="nx-bud-area" d={`${line}V100H0Z`} />
          <path className="nx-bud-edge" d={`${edge}H1000`} />
          <path className="nx-bud-line" d={line} />
        </svg>
        <span className="nx-bud-cap" style={{ top: `${y(budget.cap)}%` }}>
          {plain(budget.cap)} cap
        </span>
        <i className="nx-bud-cross" style={{ left: `${share * 100}%` }} hidden={at === null} />
        <i className="nx-bud-dot" style={{ left: `${share * 100}%`, top: `${y(spent)}%` }} />
      </div>
      <p>
        <span>Funded {ago(now - start)}</span>
        <span>Now</span>
      </p>
    </figure>
  );
}
