import { useContext, useLayoutEffect, useRef } from "react";
import type { State } from "../state";
import { SwarmContext } from "./useSwarm";

/** Nobody can read numbers that change more often than this, in ms. */
const PACE = 80;
const beat = () => Math.floor(performance.now() / PACE);

/** Text that changes many times a second. It goes straight into the page, past React. */
export function Live({ read, className }: { read: (state: State) => string; className?: string }) {
  const swarm = useContext(SwarmContext);
  const text = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    let shown = text.current!.textContent;
    let last = 0;
    let timer = 0;
    const write = () => {
      last = beat();
      clearTimeout(timer);
      timer = 0;
      const next = read(swarm.state);
      if (next !== shown) text.current!.textContent = shown = next;
    };
    write();
    // All of them change on the same beat, so that the browser lays out the page once and not for each.
    const stop = swarm.watch(() => {
      if (beat() !== last) write();
      else timer ||= window.setTimeout(write, PACE);
    });
    return () => {
      stop();
      clearTimeout(timer);
    };
  });
  return <span ref={text} className={className} />;
}
