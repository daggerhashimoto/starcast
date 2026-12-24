// Which dares and claims the page shows, and how it says what they are about.

import { dareInAddress } from "../address";
import type { Claim, Dare, Objection, State, Turn, Units } from "../state";

/** "5 USDC", "0.05 USDC" */
export const money = (units: Units) =>
  `${(units / 10_000_000).toLocaleString("en-US", { maximumFractionDigits: 7 })} USDC`;

/** Two short lines have room for larger letters than a long one. */
export function linesOf(goal: string): string[] {
  const words = goal.split(" ");
  if (goal.length < 15 || words.length < 2) return [goal];
  const halves = words.slice(1).map((_, i) => [words.slice(0, i + 1).join(" "), words.slice(i + 1).join(" ")]);
  return halves.sort((a, b) => widthOf(a) - widthOf(b))[0];
}
/** The letters in the longest line. */
export const widthOf = (lines: string[]) => Math.max(...lines.map((line) => line.length));

export const dareIn = ({ dares }: State, id: number | null) => dares?.find((dare) => dare.id === id);

/** Whether somebody can still win it. */
export const canBeWon = ({ step, until }: Dare) =>
  step === "open" || (step === "closing" && (until === null || Date.now() < until));

/** How many more devices it takes to play it. */
export const missingFor = (models: State["models"], { model }: Dare) =>
  models.find(({ name }) => name === model)?.missing ?? 0;

const ENDS: readonly Claim["step"][] = ["won", "beaten", "wrong", "failed"];
export const isOver = ({ step }: Claim) => ENDS.includes(step);

/** What it takes to know which dares are still there. */
type Offer = Pick<State, "claims" | "dares">;

/** Whether this page has won it. */
export const hasWon = ({ claims }: State, dare: number) =>
  claims.some((claim) => claim.dare === dare && claim.mine && claim.step === "won");

/** Whether somebody can win it, and nobody is about to. */
export const isFree = ({ claims }: Offer, dare: Dare) =>
  canBeWon(dare) && !claims.some((claim) => claim.dare === dare.id && !isOver(claim));

/** The makers put up some of their dares several times, so that not all is over after the first winner. */
export const isCopy = (a: Dare, b: Dare) =>
  a.id === b.id ||
  (a.by === "makers" && b.by === "makers" && a.goal === b.goal && a.model === b.model && a.character === b.character);

const freeCopyOf = (state: Offer, dare: Dare) =>
  state.dares?.find((other) => isCopy(other, dare) && isFree(state, other));

/** This page has won one of the copies, or may be about to. One is enough for one person. A lie does not count. */
const hasOne = (state: State, dare: Dare) =>
  state.claims.some((claim) => {
    const counts = claim.mine && !claim.isLie && (claim.step === "won" || !isOver(claim));
    const claimed = counts && dareIn(state, claim.dare);
    return claimed && isCopy(claimed, dare);
  });

/** The dares that can be won. Of several copies that nobody has claimed, one is enough. */
export const onTheWall = (state: Offer) =>
  (state.dares ?? []).filter((dare) => canBeWon(dare) && (!isFree(state, dare) || freeCopyOf(state, dare) === dare));

/** The copy to play for whoever wants to play this one: the same one, unless somebody else has claimed it. */
export function copyToPlay(state: State, id: number | null): number | null {
  const dare = dareIn(state, id);
  if (!dare) return null;
  const stays = isFree(state, dare) || hasOne(state, dare);
  return (stays ? dare : (freeCopyOf(state, dare) ?? dare)).id;
}

/** Either the conversation, or the tries at the dare that is played and at its copies. */
export function turnsNow(state: State): Turn[] {
  const played = dareIn(state, state.playing);
  return state.turns.filter(({ dare = null }) => {
    const tried = dareIn(state, dare);
    return played ? tried !== undefined && isCopy(tried, played) : dare === null;
  });
}

/**
 * The one for the first page. The makers number theirs from easy to hard, so the first one can be won in a few
 * tries. It has to fit the devices here, and nobody should be about to get its prize.
 */
export const firstDare = (state: State) =>
  state.dares
    ?.filter((dare) => dare.by === "makers" && !dare.isUnsolved && !missingFor(state.models, dare))
    .find((dare) => isFree(state, dare) && !hasOne(state, dare));

/** Why nobody can win it any more. Null as long as somebody can, or this page may be the one that has won it. */
export function endOf(state: State, dare: Dare): string | null {
  if (canBeWon(dare) || isClaiming(state, dare.id)) return null;
  const prize = money(dare.prize);
  if (dare.step !== "won") return `Whoever put it up has taken the ${prize} back.`;
  return `${hasWon(state, dare.id) ? "You have" : "Somebody has"} won the ${prize}.`;
}

/** This page wants the prize already, with an earlier answer. That can also be a lie. */
export const isClaiming = ({ claims }: State, dare: number) =>
  claims.some((claim) => claim.dare === dare && claim.mine && !isOver(claim));

/** The same with an answer in which the AI did say it. */
export const isClaimingRightly = ({ claims }: State, dare: number) =>
  claims.some((claim) => claim.dare === dare && claim.mine && !claim.isLie && !isOver(claim));

/** The claims of others on a dare that can still win. Whoever claims now stands behind them. */
export const rivalsFor = ({ claims }: State, dare: number) =>
  claims.filter((claim) => claim.dare === dare && !claim.mine && !isOver(claim));

/** The claim that people can object to right now. One of this page comes first. */
export function claimInSight({ claims }: State): Claim | undefined {
  const open = claims.filter(({ step, until }) => step === "checking" && until !== null);
  return open.filter(({ mine }) => mine).at(-1) ?? open.at(-1);
}

/** What Stellar found where a claim lies. A word that is only a new line is empty, and says nothing. */
export function truthOf({ said, right }: Objection): string {
  if (said && right) return `Stellar worked out one word itself: it is “${right}”, not “${said}”.`;
  if (said) return `Stellar worked out one word itself, and it is not “${said}”.`;
  return "Stellar worked out one number itself, and theirs was wrong.";
}

export const linkTo = (dare: number) => `${location.origin}${location.pathname}#dare-${dare}`;

/** Keeps the address up to date, so that a reload comes back to the same dare. */
export function showInAddress(dare: number | null) {
  if (dare === dareInAddress()) return;
  history.replaceState(null, "", location.pathname + location.search + (dare ? `#dare-${dare}` : ""));
}
