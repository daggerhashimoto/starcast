import { useEffect, useState } from "react";
import type { Claim, State } from "../state";
import { dareIn, isCopy, isOver } from "./dares";
import { useSwarm } from "./useSwarm";

/** A claim of this page whose answer is not here any more, because the page has been loaded again. */
const isLost = ({ turns }: State, { mine, turn }: Claim) => mine && !turns.some(({ id }) => id === turn);

/** Nothing is played, or this dare, or another copy of it. */
function isPlayed(state: State, { dare }: Claim): boolean {
  const [played, claimed] = [dareIn(state, state.playing), dareIn(state, dare)];
  return !played || (claimed !== undefined && isCopy(played, claimed));
}

/** One of those, about what is played now. When it is over, people see how it ended until the next question. */
export function useLostClaim(): Claim | undefined {
  const claim = useSwarm((s) => s.claims.filter((claim) => isLost(s, claim) && isPlayed(s, claim)).at(-1));
  const asked = useSwarm((s) => s.turns.length);
  const [askedBefore, setAskedBefore] = useState(asked);
  const isEnded = claim !== undefined && isOver(claim);
  useEffect(() => {
    if (!isEnded) setAskedBefore(asked);
  }, [isEnded, asked]);
  return isEnded && asked > askedBefore ? undefined : claim;
}
