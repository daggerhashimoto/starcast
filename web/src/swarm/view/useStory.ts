import { useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Catch } from "../state";
import { isCalled } from "./calls";
import { SwarmContext, useSwarm } from "./useSwarm";
import { runnerOf } from "./words";

/**
 * The scenes of one lie. `found`: the star turns red. `healed`: another device takes its place and the
 * answer goes on. `dive`: the view moves in, down to the wrong number. `number`: we wait for Stellar.
 * `ruled`: its answer. `split`: back in the sky, the stake goes to the two who get it.
 *
 * A star can also hide its work (`hides`). Then Stellar calls it (`called`), and the page belongs to
 * whoever asks until its time is up. Some time later it has stayed `silent`, or it has `answered`.
 */
export type Step =
  | "found"
  | "hides"
  | "healed"
  | "called"
  | "silent"
  | "answered"
  | "dive"
  | "number"
  | "ruled"
  | "split";

const SECONDS: Record<Step, number> = {
  found: 1.9,
  hides: 3.4,
  healed: 2.1,
  called: 6,
  silent: 7,
  answered: 3.4,
  dive: 2,
  number: 1.8,
  ruled: 4.2,
  split: 7,
};

const hasRow = ({ row }: Catch) => row > 0;
/** What can come after the first scene, and which lies have it. */
const LATER: [Step, (lie: Catch) => boolean][] = [
  ["healed", () => true],
  ["called", isCalled],
  ["silent", ({ judge }) => judge === "silent"],
  // Only the end of a long story begins with this one.
  ["answered", () => false],
  ["dive", hasRow],
  ["number", hasRow],
  ["ruled", hasRow],
  // Without a ruling nobody loses anything.
  ["split", (lie) => lie.judge === "asking" || lie.judge === "proven"],
];

/** The scenes about one wrong number. A lie about something else is told without them. */
export const isClose = (step: Step) => step === "dive" || step === "number" || step === "ruled";

export interface Story {
  step: Step;
  found: Catch;
  end: () => void;
}

/**
 * Tells the story of a lie when it is found, and again when somebody wants to see it. A star that hides
 * its work can take minutes to end its story. Whoever `reads` something then, or looks at another star
 * (`selected`), is not interrupted.
 */
export function useStory(reads: boolean, selected: string | null): { story: Story | null; tell: (found: Catch) => void } {
  const swarm = useContext(SwarmContext);
  const newest = useSwarm((s) => s.catches.at(-1)?.id ?? 0);
  const told = useRef(newest);
  const [at, setAt] = useState<{ id: number; step: Step } | null>(null);
  const found = useSwarm((s) => (at && s.catches.find((c) => c.id === at.id)) ?? null);
  const next = at && found && stepAfter(at.step, found);
  const waits =
    (found?.judge === "asking" && (next === "ruled" || next === "split")) ||
    (at?.step === "called" && found?.judge === "calling" && found.until === null);

  useEffect(() => {
    if (newest === told.current) return;
    told.current = newest;
    setAt({ id: newest, step: first(swarm.state.catches.at(-1)!) });
  }, [swarm, newest]);

  useEffect(() => {
    if (reads) return;
    let before = swarm.state.catches;
    return swarm.watch(() => {
      const { catches } = swarm.state;
      const over = catches.find((c) => isOver(c) && before.some((old) => old.id === c.id && isCalled(old)));
      before = catches;
      if (!over || isAsking() || (selected && selected !== over.device)) return;
      setAt((at) => at ?? { id: over.id, step: over.judge === "silent" ? "silent" : "answered" });
    });
  }, [swarm, reads, selected]);

  useEffect(() => {
    if (!at || waits) return;
    const timer = setTimeout(() => setAt(next ? { ...at, step: next } : null), SECONDS[at.step] * 1000);
    return () => clearTimeout(timer);
  }, [at, next, waits]);

  const end = useCallback(() => setAt(null), []);
  const tell = useCallback((lie: Catch) => setAt({ id: lie.id, step: lie.row ? "dive" : first(lie) }), []);
  return { story: at && found ? { step: at.step, found, end } : null, tell };
}

/** Somebody is in the middle of a question. */
const isAsking = () => document.activeElement instanceof HTMLTextAreaElement && document.activeElement.value !== "";

const isOver = ({ judge }: Catch) => judge === "silent" || judge === "proven";
const first = (lie: Catch): Step => (isCalled(lie) || lie.judge === "silent" ? "hides" : "found");

function stepAfter(step: Step, lie: Catch): Step | null {
  const last = LATER.findIndex(([one]) => one === step);
  return LATER.slice(last + 1).find(([, belongs]) => belongs(lie))?.[0] ?? null;
}

/** The device that runs the liar's layers now. The lie itself can be about a layer that it only checked. */
export function useTaker(found: Catch | null): string | null {
  return useSwarm(({ devices }) => {
    if (!found) return null;
    const had = devices.find((d) => d.id === found.device)?.layers;
    return runnerOf(devices, had ? had[0] : found.layer)?.id ?? null;
  });
}
