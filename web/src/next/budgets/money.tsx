import { usd, USD, useSim, type Units } from "../sim";
import { Meter } from "../ui/kit";
import { plain } from "./pace";

/** Dollars and cents to read at a glance, and quieter digits after them that show it moving. */
export function Ticking({ units }: { units: Units }) {
  const text = usd(units, "live");
  if (units < 100_000) return <span className="nx-money nx-bud-ticking">{text}</span>;
  return (
    <span className="nx-money nx-bud-ticking">
      {text.slice(0, -4)}
      <i>{text.slice(-4)}</i>
    </span>
  );
}

// These change 20 times a second, so they subscribe on their own and the rows around them don't.
export function Left({ id }: { id: string }) {
  const left = useSim((s) => s.budgets[id].cap - s.budgets[id].spent);
  return <Ticking units={left} />;
}
export function LeftMeter({ id, name }: { id: string; name: string }) {
  const cap = useSim((s) => s.budgets[id].cap);
  const left = useSim((s) => s.budgets[id].cap - s.budgets[id].spent);
  return <Meter left={left} cap={cap} label={`Left in ${name}`} />;
}
/** Only budgets on the board. Other pages keep small demo budgets of their own. */
export function LeftInAll() {
  const left = useSim((s) =>
    s.budgetOrder.reduce((sum, id) => sum + s.budgets[id].cap - s.budgets[id].spent, 0),
  );
  return <Ticking units={left} />;
}
export function LeftIn({ id }: { id: string }) {
  const left = useSim((s) => s.budgets[id].cap - s.budgets[id].spent);
  return <>{plain(left)}</>;
}

/** $1.00 at a time, or whatever is left in the wallet. */
export const topUp = (wallet: Units): Units =>
  Math.min(USD, Math.floor(wallet / 100_000) * 100_000);

/** Carries an amount from where it was to where it went. */
export function fly(from: string, to: string, text: string) {
  const [a, b] = [from, to].map((s) => document.querySelector(s)?.getBoundingClientRect());
  const root = document.querySelector(".nx-bud");
  if (!a || !b || !root || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const chip = document.createElement("span");
  chip.className = "nx-bud-fly nx-money";
  chip.textContent = text;
  chip.setAttribute("aria-hidden", "true");
  root.append(chip);
  const spot = (r: DOMRect) => `translate(${r.left}px, ${r.top + r.height / 2 - 14}px)`;
  const lift = `translate(${(a.left * 2 + b.left) / 3}px, ${Math.min(a.top, b.top) - 6}px)`;
  void chip
    .animate(
      [
        { transform: spot(a), opacity: 0 },
        { transform: lift, opacity: 1, offset: 0.35 },
        { transform: spot(b), opacity: 1, offset: 0.9 },
        { transform: spot(b), opacity: 0 },
      ],
      { duration: 820, easing: "cubic-bezier(.3,.1,.2,1)" },
    )
    .finished.catch(() => {})
    .then(() => chip.remove());
}
export const walletSpot = "[data-bud-wallet]";
export const budgetSpot = (id: string) => `[data-bud-left="${id}"]`;
