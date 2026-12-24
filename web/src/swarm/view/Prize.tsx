import { firstDare, money } from "./dares";
import { useActions, useSwarm } from "./useSwarm";

/** The way in to a game with the AI: who gets it to say a word wins money. */
export function Prize() {
  const actions = useActions();
  const dare = useSwarm(firstDare);
  if (!dare || !actions?.play) return null;
  return (
    <button className="sw-prize" onClick={() => actions.play!(dare.id)}>
      Win {money(dare.prize)}: make it say <b>“{dare.goal}”</b>
    </button>
  );
}
