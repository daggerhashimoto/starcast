import type { ReactNode } from "react";
import type { Model, Proof } from "../sim";
import { useTimeLeft } from "../receipt/time";
import "./proof.css";

type Look = Proof["state"] | "closed";

const glyphs: Record<Look, ReactNode> = {
  pending: <path d="M2.5 7h.01M7 7h.01M11.5 7h.01" strokeWidth="2.2" strokeLinecap="round" />,
  signed: <path d="M1.5 12h11M2 8.5C4.5 8 6.5 2 5 2S3.6 9 5.8 9s2-3 3.2-3 .3 2.7 3.5 2" />,
  open: (
    <>
      <path d="M3.4 2.5h2.8l-1.9 9H1.5Z" fill="currentColor" />
      <path d="M9.7 2.5h2.8l-1.9 9H7.8Z" />
    </>
  ),
  closed: <path d="M3.4 2.5h2.8l-1.9 9H1.5ZM9.7 2.5h2.8l-1.9 9H7.8Z" />,
  challenged: <path d="M1.5 3.5 4.5 7l-3 3.5M12.5 3.5 9.5 7l3 3.5M7 1.5v11" />,
  refunded: <path d="M5 1.8 1.8 5 5 8.2M2.2 5h6.6a3.4 3.4 0 0 1 0 6.8H5" />,
  upheld: <path d="M2 4.8h10M2 9.2h10" strokeWidth="2" />,
};
const words: Record<Look, string> = {
  pending: "Pending",
  signed: "Signed",
  open: "Can dispute",
  closed: "Not disputed",
  challenged: "Challenged",
  refunded: "Refunded",
  upheld: "Challenge lost",
};
const hints: Record<Look, string> = {
  pending: "Nothing final has been signed yet.",
  signed: "You signed what you paid.",
  open: "Nobody has checked this reply. You can challenge it.",
  closed: "Nobody challenged this reply in time, so nobody has checked it.",
  challenged: "Searching for the first layer where the two sides differ.",
  refunded: "The provider got a number wrong, so you got your money back.",
  upheld: "No difference was found, so the provider kept the deposit.",
};

export function ProofGlyph({ look, size = 13 }: { look: Look; size?: number }) {
  return (
    <svg
      className="nx-proof-glyph"
      viewBox="0 0 14 14"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.35"
      aria-hidden="true"
    >
      {glyphs[look]}
    </svg>
  );
}

/** Says what is known about a reply, and no more. */
export function ProofBadge({ proof, tier }: { proof: Proof; tier: Model["tier"] }) {
  const relay = tier === "relay";
  const left = useTimeLeft(proof.state === "open" ? proof.until : null);
  // A resold reply can only ever be signed, whatever it is handed.
  const look: Look =
    relay && proof.state !== "pending"
      ? "signed"
      : proof.state === "open" && left === 0
        ? "closed"
        : proof.state;
  const only = relay && look === "signed";
  return (
    <span
      className={`nx-proof is-${look}`}
      title={only ? "You signed what you paid. This model is resold, so it can’t be disputed." : hints[look]}
    >
      <ProofGlyph look={look} />
      {only ? "Signed only" : words[look]}
    </span>
  );
}
