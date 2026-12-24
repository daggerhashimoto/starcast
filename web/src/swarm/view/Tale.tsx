import { useEffect, useRef, useState } from "react";
import type { State } from "../state";
import { Answer } from "./Answer";
import { follow } from "./follow";
import { Live } from "./Live";
import { Lobby } from "./Lobby";
import { useSwarm } from "./useSwarm";
import { count, howFar, isAsleep, needsHelp, times, waitingFor } from "./words";

/** Seconds that the end of the tale stays when the real AI is here. */
const STAYS = 6;

/** Whether the page shows the tale: until the AI has said its first word, or until everybody has seen the end. */
export function useTale(): boolean {
  const tells = useSwarm(({ tale, turns }) => tale !== null && !turns.some(({ words }) => words.length > 0));
  const isOver = useSwarm((s) => tells && !isAsleep(s) && s.tale!.step !== "writing");
  const [isGone, setGone] = useState(false);
  useEffect(() => {
    setGone(false);
    if (!isOver) return;
    const timer = setTimeout(() => setGone(true), STAYS * 1000);
    return () => clearTimeout(timer);
  }, [isOver]);
  return tells && !(isOver && isGone);
}

/**
 * The first minute. The AI that answers is still loading, so a tiny one tells something. That shows at once
 * what this page is about: light goes from star to star, and each time a word falls out. If a question
 * `waits`, the words above say already how much of the AI is here.
 */
export function Tale({ waits }: { waits: boolean }) {
  const id = useSwarm((s) => s.tale!.id);
  const title = useSwarm((s) => (waits ? "While you wait, a tiny AI tells a story." : titleOf(s)));
  const bigger = useSwarm(sizeOfTheReal);
  // Without the devices that wait out there, the real one would never come.
  const calls = useSwarm((s) => needsHelp(s) && waitingFor(s) > 0);
  const view = useRef<HTMLDivElement>(null);
  useEffect(() => follow(view.current!, view.current!.firstElementChild!), [id]);
  return (
    <aside className="sw-tale">
      {calls && <Lobby />}
      <h2>{title}</h2>
      <div className="sw-tale-text" ref={view}>
        <Answer key={id} id={id} />
      </div>
      {!waits && !calls && (
        <p>
          <span className="sw-wide">{bigger} </span>
          <Live read={whatComes} />
        </p>
      )}
    </aside>
  );
}

function titleOf(state: State): string {
  if (!isAsleep(state)) return "The AI is here. Ask it something.";
  return `${state.next ? "While the AI loads" : "Until the AI wakes up"}, a tiny one tells a story.`;
}

function sizeOfTheReal(state: State): string {
  const { next, model, models } = state;
  const real = models.find((m) => (next ? m.name === next.name : m.missing > 0));
  return isAsleep(state) && real && model ? `The real one is ${times(real.size / model.size)} times bigger.` : "";
}

function whatComes(state: State): string {
  const { next, models } = state;
  if (!isAsleep(state)) return "";
  if (next) return `${howFar(next)}.`;
  return models[0]?.missing ? `It takes ${count(models[0].missing, "more device")} to wake it up.` : "";
}
