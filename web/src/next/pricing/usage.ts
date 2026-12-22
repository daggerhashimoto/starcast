import { costOf, type Model, type Units } from "../sim";

/** Everything is kept in tokens. Words are only how it is shown. */
export interface Habit {
  messages: number;
  /** Tokens you send. */
  read: number;
  /** Tokens you get back. */
  write: number;
  /** Hidden tokens, on models that think first. */
  hidden: number;
  /** Tokens of earlier conversation sent again with each message. */
  again: number;
}
export const WORDS_PER_TOKEN = 0.75;
export const DAYS = 30;

const fromWords = (messages: number, read: number, write: number, hidden: number, again: number) => ({
  messages,
  read: read / WORDS_PER_TOKEN,
  write: write / WORDS_PER_TOKEN,
  hidden: hidden / WORDS_PER_TOKEN,
  again: again / WORDS_PER_TOKEN,
});
export const presets: { name: string; habit: Habit }[] = [
  { name: "Typical", habit: fromWords(20, 150, 300, 150, 0) },
  { name: "Long chats", habit: fromWords(40, 150, 450, 150, 3_000) },
  { name: "Coding agent", habit: fromWords(400, 1_500, 600, 300, 21_000) },
];
export const typical = presets[0].habit;
export const sameHabit = (a: Habit, b: Habit) =>
  (Object.keys(a) as (keyof Habit)[]).every((k) => Math.abs(a[k] - b[k]) < 0.01);

export interface Priced {
  model: Model;
  /** null when this model can't take a message this long. */
  bill: {
    message: Units;
    day: Units;
    month: Units;
    /** Shares of the total, adding up to 1. */
    reading: number;
    thinking: number;
  } | null;
}

export function price(model: Model, habit: Habit): Priced {
  const read = Math.round(habit.read);
  const again = Math.round(habit.again);
  const write = Math.round(habit.write);
  const hidden = model.thinks ? Math.round(habit.hidden) : 0;
  if (write + hidden > model.maxOutput || read + again + write + hidden > model.context)
    return { model, bill: null };
  // Without a cache price, what you send again costs the same as new text.
  const cost = costOf(model, {
    input: model.cached === null ? read + again : read,
    cached: model.cached === null ? 0 : again,
    thinking: hidden,
    output: write,
  });
  const parts = cost.input + cost.cached + cost.thinking + cost.output || 1;
  const day = cost.total * Math.round(habit.messages);
  return {
    model,
    bill: {
      message: cost.total,
      day,
      month: day * DAYS,
      reading: (cost.input + cost.cached) / parts,
      thinking: cost.thinking / parts,
    },
  };
}

export type SortKey = "name" | "input" | "cached" | "output" | "month";
export function sorted(rows: Priced[], key: SortKey, down: boolean): Priced[] {
  const value = ({ model, bill }: Priced) =>
    key === "month"
      ? (bill?.month ?? Infinity)
      : key === "cached"
        ? (model.cached ?? model.input)
        : key === "name"
          ? 0
          : model[key];
  return [...rows].sort((a, b) => {
    // Models that can't do it stay at the bottom, whichever way the rest is sorted.
    if (key === "month" && (!a.bill || !b.bill)) return a.bill ? -1 : b.bill ? 1 : 0;
    const by = value(a) - value(b) || a.model.output - b.model.output || a.model.name.localeCompare(b.model.name);
    return (key === "name" ? a.model.name.localeCompare(b.model.name) : by) * (down ? -1 : 1);
  });
}
