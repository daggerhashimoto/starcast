import { usd, type Model, type Reply } from "../sim";

export interface Lane {
  model: Model;
  reply: Reply | null;
}

/** Dollars a lane spends each second while it runs, in units. Known before the race starts. */
export const pace = (m: Model) => (m.speed ?? 0) * m.output * 10;
export const tokensOf = (reply: Reply | null) =>
  reply ? reply.usage.thinking + reply.usage.output : 0;
/**
 * Seconds since the first token. Worked out from the measured speed instead of read off the clock,
 * so a sleeping tab can't change who finished first.
 */
export const secondsOf = ({ model, reply }: Lane) => tokensOf(reply) / (model.speed ?? 1);
export const isOver = (reply: Reply | null) =>
  !reply || reply.phase === "done" || reply.phase === "stopped" || reply.phase === "capped";

const tenths = (seconds: number) => Math.round(seconds * 10) / 10;
export const showSeconds = (seconds: number) => `${tenths(seconds).toFixed(1)} s`;
const later = (seconds: number) =>
  `${seconds.toFixed(1)} ${seconds.toFixed(1) === "1.0" ? "second" : "seconds"} later`;

/** "17% more", "2.6 times the price", "42 times the price". */
function dearer(cost: number, least: number) {
  const ratio = cost / least;
  if (ratio < 1.01) return "about the same price";
  if (ratio < 2) return `${Math.round((ratio - 1) * 100)}% more`;
  return `${ratio < 9.95 ? ratio.toFixed(1).replace(".0", "") : Math.round(ratio)} times the price`;
}
const names = (lanes: Lane[]) => {
  const all = lanes.map((l) => l.model.name);
  return all.length < 3
    ? all.join(" and ")
    : `${all.slice(0, -1).join(", ")} and ${all.at(-1)}`;
};

export interface Result {
  headline: string;
  /** Two or more finished, so there is something to compare. */
  compared: boolean;
  /** Lanes that were cut short, or why nobody can be compared. */
  aside: string | null;
  verdicts: string[];
  total: number;
  hidden: string | null;
}

export function judge(lanes: Lane[], away: boolean): Result {
  const total = lanes.reduce((sum, l) => sum + (l.reply?.cost.total ?? 0), 0);
  const done = lanes.filter((l) => l.reply?.phase === "done");
  const cut = lanes.filter((l) => l.reply?.phase !== "done");
  const ranOut = cut.some((l) => l.reply?.phase === "capped");
  const why = away
    ? "You left the page, so we stopped it."
    : ranOut
      ? "The budget ran out, and it can’t go over."
      : "You stopped it.";

  const thinker = lanes
    .filter((l) => (l.reply?.usage.thinking ?? 0) > 0)
    .sort((a, b) => b.reply!.cost.thinking - a.reply!.cost.thinking)[0];
  const hidden = thinker
    ? `${usd(Math.round(thinker.reply!.cost.thinking))} of ${thinker.model.name}’s ${usd(thinker.reply!.cost.total)} paid for thinking you never saw.`
    : null;
  const cutShort = (l: Lane) =>
    away ? "Stopped when you left" : l.reply?.phase === "capped" ? "The budget ran out here" : "You stopped it here";

  if (done.length < 2) {
    const [only] = done;
    return {
      headline: only
        ? `Only ${only.model.name} finished`
        : ranOut && !away
          ? "The budget ran out before anyone finished"
          : "Nobody finished",
      compared: false,
      aside: only ? `${why} There is nothing to compare it with.` : why,
      verdicts: lanes.map((l) => (l === only ? "Finished" : cutShort(l))),
      total,
      hidden,
    };
  }

  const time = (l: Lane) => tenths(secondsOf(l));
  const cost = (l: Lane) => l.reply!.cost.total;
  const fastest = Math.min(...done.map(time));
  const least = Math.min(...done.map(cost));
  const first = done.filter((l) => time(l) === fastest);
  const cheapest = done.filter((l) => cost(l) === least);
  const same = first.length === cheapest.length && first.every((l) => cheapest.includes(l));
  const ahead = first.length === 1 ? `${names(first)} finished first` : `${names(first)} finished together`;
  return {
    headline: same ? `${ahead} and cost least` : `${ahead}. ${names(cheapest)} cost least`,
    compared: true,
    aside: cut.length
      ? `${names(cut)} didn’t finish, so ${cut.length > 1 ? "they aren’t" : "it isn’t"} compared. ${why}`
      : null,
    verdicts: lanes.map((l) => {
      if (!done.includes(l)) return cutShort(l);
      const quick = first.includes(l);
      const cheap = cheapest.includes(l);
      if (quick && cheap) return "First and cheapest";
      if (quick) return `First, at ${dearer(cost(l), least).replace("the price", "the lowest price")}`;
      if (cheap) return `Cheapest, ${later(time(l) - fastest)}`;
      return `${later(time(l) - fastest)}, ${dearer(cost(l), least)}`;
    }),
    total,
    hidden,
  };
}
