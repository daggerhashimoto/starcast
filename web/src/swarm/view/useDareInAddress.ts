import { useContext, useEffect, useState } from "react";
import { dareInAddress } from "../address";
import { copyToPlay, showInAddress } from "./dares";
import { SwarmContext, useSwarm } from "./useSwarm";

/**
 * Goes to the dare that somebody's link leads to, as soon as Stellar has said what it is about. Later the
 * address follows the page, so that a reload comes back to the same dare. Returns whether the page still waits.
 */
export function useDareInAddress(): boolean {
  const swarm = useContext(SwarmContext);
  const playing = useSwarm((s) => s.playing);
  const [wanted, setWanted] = useState(dareInAddress);
  const dares = useSwarm((s) => (wanted === null ? null : s.dares));
  useEffect(() => {
    if (wanted === null || !dares || !swarm.actions?.play) return;
    const copy = copyToPlay(swarm.state, wanted);
    if (copy) swarm.actions.play(copy);
    setWanted(null);
  }, [swarm, dares, wanted]);
  useEffect(() => {
    if (wanted === null) showInAddress(playing);
  }, [playing, wanted]);
  return wanted !== null;
}

/** Goes on with the next copy when somebody else has claimed the one that is played. Both look the same. */
export function useFreeCopy() {
  const swarm = useContext(SwarmContext);
  const playing = useSwarm((s) => s.playing);
  const copy = useSwarm((s) => copyToPlay(s, s.playing));
  useEffect(() => {
    if (copy !== playing) swarm.actions?.play?.(copy);
  }, [swarm, playing, copy]);
}
