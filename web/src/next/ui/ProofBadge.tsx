import type { Model, Proof } from "../sim";

/** Says what is known about a reply, and no more. */
export function ProofBadge({ proof, tier }: { proof: Proof; tier: Model["tier"] }) {
  const text = {
    pending: "Writing",
    signed: tier === "relay" ? "Signed, can’t be disputed" : "Signed",
    open: "Can be disputed",
    challenged: "Challenged",
    refunded: "Proven wrong, refunded",
    upheld: "Challenge failed",
  }[proof.state];
  return <span className={`nx-proof is-${proof.state}`}>{text}</span>;
}
