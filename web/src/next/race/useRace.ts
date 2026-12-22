import { useEffect, useMemo, useState } from "react";
import {
  createBudget,
  getSim,
  model,
  send,
  stopReply,
  useBudget,
  useReplies,
  withdraw,
  type Units,
} from "../sim";
import { useFocusBudget } from "../ui/focus";
import { isOver, type Lane } from "./result";

/** Most tokens each reply may use, thinking included. It is what makes "at most" a real ceiling. */
export const LIMIT = 600;

interface Race {
  budgetId: string;
  prompt: string;
  /** The budget it started with. Taking money back lowers the budget's own cap. */
  cap: Units;
  lanes: { modelId: string; replyId: string | null }[];
  /** The page was closed while someone was still running. */
  away: boolean;
  /** What went back to the wallet, once it has. */
  returned: Units | null;
}
// Kept outside the page, so coming back shows how the last race ended.
let last: Race | null = null;

const running = (race: Race) => {
  const { replies } = getSim();
  return race.lanes.some((l) => l.replyId && !isOver(replies[l.replyId] ?? null));
};
/** Stops everyone and gives back what is left. */
function close(race: Race, away: boolean): Race {
  const budget = getSim().budgets[race.budgetId];
  if (race.returned !== null || !budget) return race;
  const cutOff = away && running(race);
  withdraw(race.budgetId);
  return { ...race, away: race.away || cutOff, returned: budget.cap - getSim().budgets[race.budgetId].spent };
}

export function useRace() {
  const [race, setRace] = useState(last);
  const budget = useBudget(race?.budgetId ?? "");
  const replies = useReplies(race?.budgetId ?? "");
  // Someone may have reset the simulation since.
  const current = budget ? race : null;
  useFocusBudget(current && current.returned === null ? current.budgetId : null);

  const update = (next: Race | null) => {
    last = next;
    setRace(next);
  };
  useEffect(
    () => () => {
      if (last) last = close(last, true);
    },
    [],
  );

  const lanes = useMemo<Lane[]>(
    () =>
      (current?.lanes ?? []).map((l) => ({
        model: model(l.modelId),
        reply: replies.find((r) => r.id === l.replyId) ?? null,
      })),
    [current?.lanes, replies],
  );

  return {
    race: current,
    budget,
    lanes,
    over: !!current && lanes.every((l) => isOver(l.reply)),
    /** False when the wallet can't cover it. */
    start(prompt: string, modelIds: string[], cap: Units): boolean {
      if (last) close(last, false);
      const budgetId = createBudget({ name: "Race", cap, modelId: modelIds[0], kind: "you", demo: true });
      if (!budgetId) return false;
      update({
        budgetId,
        prompt,
        cap,
        lanes: modelIds.map((modelId) => ({
          modelId,
          replyId: send({ budgetId, modelId, prompt, maxOutput: LIMIT }),
        })),
        away: false,
        returned: null,
      });
      return true;
    },
    stopAll() {
      for (const l of current?.lanes ?? []) if (l.replyId) stopReply(l.replyId);
    },
    stopOne: stopReply,
    takeBack() {
      if (current) update(close(current, false));
    },
    reset() {
      if (current) close(current, false);
      update(null);
    },
  };
}
