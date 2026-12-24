import type { State } from "../state";
import { useActions, useSwarm } from "./useSwarm";
import { areWaiting, isAlone, isBusy, needsHelp, times, waitingFor, whole } from "./words";

/**
 * Tells somebody who is alone that strangers' devices wait to help. They are the far stars around the
 * ring, and one tap calls them. It steps back while an answer is written.
 */
export function Lobby() {
  const actions = useActions();
  const waiting = useSwarm((s) => (isAlone(s) && (needsHelp(s) || !isBusy(s)) ? waitingFor(s) : 0));
  const gain = useSwarm(gainOf);
  const unreachable = useSwarm((s) => s.unreachable);
  if (!waiting || !actions?.setOpen) return null;
  return (
    <aside className="sw-lobby">
      <h2>{areWaiting(waiting)} out there.</h2>
      {unreachable ? (
        <p className="sw-problem">{unreachable}</p>
      ) : (
        <>
          <p>
            <span className="sw-gain">{gain} </span>Strangers can then read what you ask.
          </p>
          <button className="sc-button" onClick={() => actions.setOpen!(true)}>
            Let them help
          </button>
        </>
      )}
    </aside>
  );
}

/** What they would make of the best AI that fits into the devices of this page. */
function gainOf({ lobby, models }: State): string {
  const best = models.filter(({ missing }) => !missing).at(-1);
  const bigger = models.filter(({ missing }) => missing && missing <= (lobby?.devices ?? 0)).at(-1);
  if (!bigger) return "They make room for a bigger AI.";
  const who = `With ${bigger.missing === 1 ? "one" : whole(bigger.missing)} of them`;
  if (!best) return `${who}, the AI wakes up.`;
  return `${who}, this AI gets ${times(bigger.size / best.size)} times bigger.`;
}
