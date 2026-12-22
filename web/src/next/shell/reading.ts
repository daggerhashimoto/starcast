import { useMemo } from "react";
import { useSim, type Budget, type Units } from "../sim";
import { useRoute } from "../route";
import { usePickedBudget } from "../ui/focus";

/** Under this share a budget is low, and the gauge turns amber. */
export const LOW = 0.15;

export interface Part {
  /** Changes when this becomes a different budget, including after "Start over". */
  key: string;
  left: Units;
  cap: Units;
  /** Steps back while another budget is picked. */
  isQuiet?: boolean;
}
export interface Reading extends Part {
  name: string;
  /** One entry for a single budget. On the Budgets page, one for each. */
  parts: Part[];
}

const part = (b: Budget): Part => ({
  key: `${b.id}:${b.createdAt}`,
  left: Math.max(0, b.cap - b.spent),
  cap: b.cap,
});
export const share = ({ left, cap }: Part) => (cap > 0 ? Math.min(1, left / cap) : 0);

/**
 * What the ribbon and the header show. Usually the page's budget. The Budgets page shows all of
 * them, side by side, and picking one there brings it forward.
 */
export function useReading(): Reading {
  const isTogether = useRoute().name === "budgets";
  const picked = usePickedBudget();
  const budgets = useSim((s) => s.budgets);
  const order = useSim((s) => s.budgetOrder);
  return useMemo(() => {
    const one = picked ? budgets[picked] : undefined;
    if (!isTogether || (one && !order.includes(one.id))) {
      const budget = one ?? budgets.chat;
      const only = part(budget);
      return { ...only, name: budget.name, parts: [only] };
    }
    const parts = order.map((id) => ({ ...part(budgets[id]), isQuiet: !!one && id !== one.id }));
    if (one) return { ...part(one), name: one.name, parts };
    return {
      key: `all:${budgets.chat.createdAt}`,
      left: parts.reduce((sum, p) => sum + p.left, 0),
      cap: parts.reduce((sum, p) => sum + p.cap, 0),
      name: `${parts.length} budgets`,
      parts,
    };
  }, [isTogether, picked, budgets, order]);
}
