import { usd, type Units } from "../sim";

/** Parts of a cost are fractions of the smallest unit. Round up, as the quote and the total do. */
export const roundUp = (units: number): Units => Math.ceil(Number(units.toFixed(4)));

/** A small amount with its leading zeros dimmed, so the digits that matter are easy to find. */
export function Fine({
  units,
  live = false,
  sign = "",
  className = "",
}: {
  units: Units;
  live?: boolean;
  sign?: "" | "+" | "−";
  className?: string;
}) {
  const text = usd(units, live ? "live" : "cost");
  const at = text.search(/[1-9]/);
  const from = at < 0 ? text.length : at;
  return (
    <span className={`nx-money nx-chat-fine ${className}`}>
      <span className="sr-only">
        {sign}
        {text}
      </span>
      <span aria-hidden="true">
        {sign}
        <i>{text.slice(0, from)}</i>
        {text.slice(from)}
      </span>
    </span>
  );
}
