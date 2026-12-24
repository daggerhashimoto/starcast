import { createContext, useContext, useMemo, useSyncExternalStore } from "react";
import type { Device, Model, State, Swarm, Turn } from "../state";
import { inSight } from "./calls";
import { turnsNow } from "./dares";

export const SwarmContext = createContext<Swarm>(null!);

/** Reads a part of the state. The component is drawn again only when that part is another one. */
export function useSwarm<T>(select: (state: State) => T): T {
  const swarm = useContext(SwarmContext);
  return useSyncExternalStore(swarm.watch, () => select(swarm.state));
}

export function useActions() {
  const swarm = useContext(SwarmContext);
  return useSyncExternalStore(swarm.watch, () => swarm.actions);
}

/**
 * All devices, again when one of them changes its shape. Their counters change with every word, and `Live`
 * shows those without React.
 */
export function useDevices(): readonly Device[] {
  const swarm = useContext(SwarmContext);
  const shape = useSwarm((s) => inSight(s).map((d) => [d.id, d.job, d.step, d.layers, d.checks, d.canLie].join()).join(";"));
  return useMemo(() => inSight(swarm.state), [swarm, shape]);
}

/** All that can answer, again when another number of devices is missing for one of them. */
export function useModels(): readonly Model[] {
  const swarm = useContext(SwarmContext);
  const shape = useSwarm((s) => s.models.map(({ name, missing }) => `${name}:${missing}`).join(";"));
  return useMemo(() => swarm.state.models, [swarm, shape]);
}

/** What is on the screen, again when a turn gets to its next step. The words in between go past React too. */
export function useTurns(): readonly Turn[] {
  const swarm = useContext(SwarmContext);
  const shape = useSwarm((s) =>
    turnsNow(s)
      .map((t) => [t.id, t.step, t.problem, t.words.length > 0, t.cost > 0, t.proof?.links.length, !!t.hit].join())
      .join(";"),
  );
  return useMemo(() => turnsNow(swarm.state), [swarm, shape]);
}

export const turnIn = ({ turns }: State, id: number) => turns.find((turn) => turn.id === id)!;
