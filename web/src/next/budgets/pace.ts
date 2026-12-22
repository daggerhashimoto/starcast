import { usd, type Budget, type Entry, type Point, type Units } from "../sim";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The board shows and measures the same stretch of time, so the bars and the rate always agree. */
export const WINDOW = MINUTE;
/** Below this there is too little to go on, so say nothing. */
const ENOUGH = 10_000;
/** A working agent adds a point every half second. A longer gap means it wasn't running. */
const GAP = 3_000;
export const BIN = 2_000;

export type Pace =
  /** Working, but not for long enough to say how fast. */
  | { state: "unknown" }
  | { state: "idle" }
  /** `lasts` is how long the rest of the money lasts at this pace, in milliseconds. */
  | { state: "spending"; perMinute: Units; lasts: number };

/** How fast a budget has been spending over the last minute, or since it last started. */
export function paceOf(budget: Budget, now: number): Pace {
  const { history, spent, cap } = budget;
  let i = history.length - 1;
  if (budget.state !== "active" || i < 0 || now - history[i].t > GAP) return { state: "idle" };
  // A refund lowers the total, and it isn't negative spending.
  let used = Math.max(0, spent - history[i].spent);
  while (i > 0 && history[i].t - history[i - 1].t <= GAP && now - history[i - 1].t <= WINDOW) {
    used += Math.max(0, history[i].spent - history[i - 1].spent);
    i--;
  }
  const seen = now - history[i].t;
  if (seen < ENOUGH) return { state: "unknown" };
  if (used === 0) return { state: "idle" };
  return {
    state: "spending",
    perMinute: (used / seen) * MINUTE,
    lasts: ((cap - spent) * seen) / used,
  };
}

/** Spending in two-second steps, keyed by the start of each step. */
export function bars({ history, spent }: Budget, now: number): Map<number, Units> {
  const bins = new Map<number, Units>();
  const add = (t: number, amount: Units) => {
    const start = Math.floor(t / BIN) * BIN;
    if (amount > 0) bins.set(start, (bins.get(start) ?? 0) + amount);
  };
  let i = history.length - 1;
  if (i >= 0 && now - history[i].t <= GAP) add(now, spent - history[i].spent);
  for (; i > 0 && now - history[i].t <= WINDOW + BIN; i--)
    if (history[i].t - history[i - 1].t <= GAP)
      add(history[i].t, history[i].spent - history[i - 1].spent);
  return bins;
}
/** The next 1, 2 or 5, so the scale changes now and then instead of on every bar. */
export function niceCeiling(value: number) {
  const power = 10 ** Math.floor(Math.log10(Math.max(1, value)));
  return ([1, 2, 5].find((step) => step * power >= value) ?? 10) * power;
}

/** Where a length of time sits on the board's right side. The last minute and a whole day both have
 * to be readable, so the scale is logarithmic. */
export const along = (ms: number) =>
  Math.min(1, Math.log1p(Math.max(0, ms) / 10_000) / Math.log1p(DAY / 10_000));
export const ticks = [
  { at: along(MINUTE), label: "1 min" },
  { at: along(10 * MINUTE), label: "10 min" },
  { at: along(HOUR), label: "1 hour" },
  { at: along(DAY), label: "1 day" },
];

const count = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;
/** Rounded hard, because the pace itself is only a guess. */
function rounded(ms: number, minute = "minute"): string {
  const minutes = ms / MINUTE;
  const plural = minute === "minute" && minutes >= 1.5 ? "s" : "";
  if (minutes < 9.5) return `${Math.max(1, Math.round(minutes))} ${minute}${plural}`;
  if (minutes < 57.5) return `${Math.round(minutes / 5) * 5} ${minute}${plural}`;
  if (ms < 23.5 * HOUR) return count(Math.round(ms / HOUR), "hour");
  return count(Math.round(ms / DAY), "day");
}
export const about = (ms: number) =>
  ms < MINUTE ? "under a minute" : ms > 30 * DAY ? "over a month" : `about ${rounded(ms)}`;
/** The same, for the board: a word that can be dropped on a phone, and the rest. */
export const aboutShort = (ms: number): [string, string] =>
  ms < MINUTE
    ? ["", "under 1 min"]
    : ms > 30 * DAY
      ? ["", "over a month"]
      : ["about ", rounded(ms, "min")];
export function ago(ms: number): string {
  if (ms < MINUTE) return "just now";
  if (ms < HOUR) return `${Math.floor(ms / MINUTE)} min ago`;
  const hours = Math.round(ms / HOUR);
  return hours < 24
    ? `${hours} ${hours === 1 ? "hour" : "hours"} ago`
    : `${Math.round(hours / 24)} days ago`;
}
export const clock = (t: number) =>
  new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** A rate with a steady number of decimals, so the column doesn't wobble. */
export const perMinute = (units: Units) => usd(Math.round(units / 1_000) * 1_000);
/** What a button can promise: whole cents, or the exact amount when it is less than a cent. */
export const plain = (units: Units) => usd(units, units >= 100_000 ? "balance" : "cost");
/** Spending rounds to the nearest cent. Rounded down, a budget at its $1.00 cap would say $0.99. */
export const spentSoFar = (units: Units) =>
  plain(units >= 100_000 ? Math.round(units / 100_000) * 100_000 : units);
/** Under $0.0001. A capped budget keeps a sliver too small for one more token. */
export const nothingLeft = (b: Pick<Budget, "cap" | "spent">) => b.cap - b.spent < 1_000;

// `history` keeps the last 80 seconds or so. The full line needs the older points too, so the control
// room holds on to what it has seen, thinning the old half when it gets long.
const kept = new Map<string, { createdAt: number; points: Point[] }>();
export function remember({ id, createdAt, history }: Budget): Point[] {
  let record = kept.get(id);
  if (record?.createdAt !== createdAt)
    kept.set(id, (record = { createdAt, points: [{ t: createdAt, spent: 0 }] }));
  const { points } = record;
  const last = points[points.length - 1].t;
  for (const point of history) if (point.t > last) points.push(point);
  if (points.length > 900)
    record.points = points.filter((_, i) => i === 0 || i > points.length / 2 || i % 2 === 0);
  return record.points;
}

/**
 * The cap over time, oldest first. It only moves when you move it. Moves closer together than
 * `apart` would draw on top of each other, so only the last of them counts.
 */
export function capSteps(
  budget: Budget,
  entries: Entry[],
  apart: number,
): { t: number; cap: Units }[] {
  let cap = 0;
  const steps: { t: number; cap: Units }[] = [];
  for (const entry of entries.filter((e) => e.budgetId === budget.id).reverse()) {
    if (entry.kind === "fund") cap = entry.amount;
    else if (entry.kind === "raise") cap += entry.amount;
    else if (entry.kind === "withdraw") cap -= entry.amount;
    else continue;
    if (steps.length > 1 && entry.at - steps[steps.length - 1].t < apart) steps.pop();
    if (steps[steps.length - 1]?.cap !== cap) steps.push({ t: entry.at, cap });
  }
  return steps;
}
