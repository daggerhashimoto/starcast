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
      aria-valuetext={`${usd(left, "balance")} of ${usd(cap, "balance")} left`}
    >
      <i style={{ transform: `scaleX(${share})` }} />
    </span>
  );
}
