import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { usd, type Units } from "../sim";

/** A dollar amount. `live` keeps a fixed width while it changes. */
export function Money({
  units,
  style = "cost",
  className = "",
}: {
  units: Units;
  style?: "balance" | "cost" | "live";
  className?: string;
}) {
  return <span className={`nx-money ${className}`}>{usd(units, style)}</span>;
}

/**
 * Counts up when money comes back, so you see it land. It holds back what has not landed yet, so
 * the budget can go on being spent in the meantime.
 */
function useCountUp(id: string, value: Units) {
  const [held, setHeld] = useState(0);
  const before = useRef({ id, value });
  const rise = useRef({ amount: 0, held: 0, start: 0, frame: 0 });
  useLayoutEffect(() => {
    const r = rise.current;
    const old = before.current;
    before.current = { id, value };
    const hold = (amount: number) => setHeld((r.held = amount));
    const step = (now: number) => {
      const p = Math.max(0, Math.min(1, (now - r.start) / 950));
      hold(r.amount * (1 - p) ** 3);
      r.frame = p < 1 ? requestAnimationFrame(step) : 0;
    };
    if (old.id !== id) {
      cancelAnimationFrame(r.frame);
      r.frame = 0;
      hold(0);
    } else if (value > old.value && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      hold((r.amount = r.held + value - old.value));
      r.start = performance.now() + 260;
      r.frame ||= requestAnimationFrame(step);
    }
  }, [id, value]);
  useEffect(() => {
    const r = rise.current;
    return () => {
      cancelAnimationFrame(r.frame);
      r.frame = 0;
    };
  }, []);
  return Math.max(0, value - held);
}

/**
 * What is left of a budget, always the same width. Dollars and cents stand out, and the digits
 * that tick are quieter. `id` says which budget it is, so changing budget never looks like a refund.
 */
export function MoneyLeft({ id, left, cap }: { id: string; left: Units; cap: Units }) {
  const shown = useCountUp(id, left);
  // Round down: never show more than there is.
  const text = usd(Math.floor(shown / 10) * 10, "live");
  // A budget of a few cents or less is all small digits, so none of them are quiet.
  const loud = cap < 500_000 ? text.length : text.length - 4;
  return (
    <span className="nx-money">
      {text.slice(0, loud)}
      <span className="nx-money-fine">{text.slice(loud)}</span>
    </span>
  );
}

/** Cents are enough for most budgets, but a demo budget can be a fraction of one. */
export const usdLeft = (left: Units, cap: Units) =>
  usd(left, cap < 500_000 ? "cost" : "balance");

/** What is left of a budget. Turns amber under 15%. */
export function Meter({ left, cap, label }: { left: Units; cap: Units; label: string }) {
  const share = cap > 0 ? Math.max(0, Math.min(1, left / cap)) : 0;
  return (
    <span
      className={`nx-meter${share < 0.15 ? " is-low" : ""}`}
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(share * 100)}
      aria-valuetext={`${usdLeft(left, cap)} of ${usdLeft(cap, cap)} left`}
    >
      <i style={{ transform: `scaleX(${share})` }} />
    </span>
  );
}
