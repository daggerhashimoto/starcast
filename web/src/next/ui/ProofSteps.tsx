import type { Model, Proof } from "../sim";
import { ProofBadge } from "./ProofBadge";

/** Signed, Challenged, Proven: how far this reply has got, and what each step means. */
export function ProofSteps({ proof, tier }: { proof: Proof; tier: Model["tier"] }) {
  return <ProofBadge proof={proof} tier={tier} />;
}
