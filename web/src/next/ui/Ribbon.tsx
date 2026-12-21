import { useBudget } from "../sim";
import { useFocusedBudget } from "./focus";

/** The green ribbon is the budget: it drains as tokens arrive and fills when money comes back. */
export function Ribbon({ size }: { size: "scene" | "strip" }) {
  const budget = useBudget(useFocusedBudget());
  const left = budget && budget.cap > 0 ? 1 - budget.spent / budget.cap : 0;
  return <div className={`nx-ribbon is-${size}`} aria-hidden="true" data-left={left.toFixed(3)} />;
}
