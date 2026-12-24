import { useContext, useEffect, useRef, useState } from "react";
import type { Claim } from "../state";
import { SwarmContext } from "./useSwarm";

const SHOWN_FOR = 14_000;

/**
 * Somebody else has claimed a prize with a lie, and was caught. Such a claim soon leaves the list, so the page
 * keeps it until it has been told. While somebody reads something else (`waits`), it is told later.
 */
export function useTheft(waits: boolean): Claim | null {
  const swarm = useContext(SwarmContext);
  const told = useRef(new Set<string>());
  const [theft, setTheft] = useState<Claim | null>(null);
  const id = theft?.id;

  useEffect(() => {
    const isNew = ({ id, mine, step, objection }: Claim) =>
      !mine && step === "wrong" && objection !== null && !told.current.has(id);
    const look = () => {
      const now = swarm.state.claims.find((claim) => (id ? claim.id === id : isNew(claim)));
      if (now) setTheft(now);
    };
    look();
    return swarm.watch(look);
  }, [swarm, id]);

  useEffect(() => {
    if (!id || waits) return;
    const timer = setTimeout(() => {
      told.current.add(id);
      setTheft(null);
    }, SHOWN_FOR);
    return () => clearTimeout(timer);
  }, [id, waits]);

  return waits || theft?.objection?.step === "asking" ? null : theft;
}
