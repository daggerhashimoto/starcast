import type { ReactNode } from "react";
import { LAYERS, usd, type Model, type Proof, type Round, type Units } from "../sim";
import { timeLeft, useTimeLeft } from "../receipt/time";
import "./proof.css";

const count = (n: number) => n.toLocaleString("en-US").replace("-", "−");
/** "$1" in a sentence, "$1.50" when there are cents. */
export const plain = (units: Units) => usd(units).replace(/\.00$/, "");

/**
 * The search, drawn as it happened: every row is the range that was still in question, and the
 * bright layer is the one both sides compared. It narrows to a single layer.
 */
export function LayerSearch({
  rounds,
  lo,
  hi,
  end,
}: {
  rounds: Round[];
  lo: number;
  hi: number;
  end: "searching" | "wrong" | "same";
}) {
  const rows = [...rounds, { lo, hi, mid: -1, agree: true }];
  const words = {
    searching: `Searching layers ${lo} to ${hi}`,
    wrong: `The search ended at layer ${lo}, where the two sides differ`,
    same: "The search found no layer where the two sides differ",
  }[end];
  return (
    <div className={`nx-proof-search is-${end}`} role="img" aria-label={words}>
      {rows.map((row, i) => {
        const before = rows[i - 1];
        const span = row.hi - row.lo + 1;
        return (
          <i
            key={i}
            style={{
              left: `${(row.lo / LAYERS) * 100}%`,
              width: `${(span / LAYERS) * 100}%`,
              // Each range starts as wide as the last one and closes in on the half that is left.
              ["--from" as string]: before ? (before.hi - before.lo + 1) / span : 1,
              ["--slat" as string]: `${100 / span}%`,
              transformOrigin: before?.agree ? "right" : "left",
            }}
          >
            {row.mid >= 0 && (
              <b
                className={row.agree ? "" : "is-different"}
                style={{ left: `${((row.mid - row.lo) / span) * 100}%`, width: `${100 / span}%` }}
              />
            )}
          </i>
        );
      })}
    </div>
  );
}

interface Story {
  /** 0 nothing yet, 1 signed, 2 challenged, 3 settled. */
  at: 0 | 1 | 2 | 3;
  title: string;
  means: ReactNode;
  next?: ReactNode;
  tone?: "warm" | "plain";
}

function tell(proof: Proof, relay: boolean, left: number): Story {
  if (proof.state === "pending")
    return {
      at: 0,
      title: "Nothing final to sign yet",
      means: "Your browser signs the final total when the reply ends.",
      next: relay
        ? "The path stops there. This model is resold, so its replies can’t be disputed."
        : "After that you have about 20 minutes to dispute it.",
    };
  if (relay)
    return {
      at: 1,
      title: "You signed what you paid",
      means:
        "It stops here because this model is resold. No provider put money behind this reply, so there is nothing to challenge.",
    };
  switch (proof.state) {
    case "signed":
      return {
        at: 1,
        title: "You signed what you paid",
        means: "The provider is publishing its work for each layer.",
        next: "The time to dispute starts in a moment.",
      };
    case "open":
      return left > 0
        ? {
            at: 1,
            title: "You can dispute this reply",
            means: `The provider published its work for all ${LAYERS} layers and put down $1. Nobody has checked it.`,
            next: "Challenge it with $1. If the provider was wrong, you get the reply’s cost, your $1 and its $1. If it was right, it keeps your $1.",
          }
        : {
            at: 1,
            title: "The time to dispute has passed",
            means: "Nobody challenged this reply, so nobody has checked the provider’s work.",
            next: "Nothing more. What you paid stands.",
          };
    case "challenged": {
      const { lo, hi } = proof;
      return {
        at: 2,
        tone: "warm",
        title: "Looking for the first difference",
        means:
          lo < hi ? (
            <>
              Layers <b>{lo}</b> to <b>{hi}</b> are left. Each step compares one layer and rules out
              half.
            </>
          ) : (
            <>
              Down to layer <b>{lo}</b>.
            </>
          ),
        next: "One row of that layer is multiplied out again. That settles who gets the money.",
      };
    }
    case "refunded": {
      const { mismatch: m, refund, bond, stake } = proof;
      return {
        at: 3,
        title: "The provider was wrong, so you were refunded",
        means: (
          <>
            In layer {m.layer} it published <s>{count(m.claimed)}</s>. The row adds up to{" "}
            <b>{count(m.computed)}</b>.
          </>
        ),
        next: (
          <span className="nx-proof-back">
            <span>
              <b>{usd(refund)}</b> for the reply
            </span>
            <span>
              <b>{plain(bond)}</b> your deposit
            </span>
            <span>
              <b>{plain(stake)}</b> the provider’s deposit
            </span>
          </span>
        ),
      };
    }
    case "upheld":
      return {
        at: 3,
        tone: "plain",
        title: "No difference found",
        means: `All ${proof.rounds.length} comparisons matched, so the provider keeps your ${plain(proof.bond)} deposit.`,
        next: "Nothing more. What you paid for the reply stands.",
      };
  }
}

/** The three slats. A resold reply has one, and the path visibly ends after it. */
export function ProofPath({
  at,
  relay = false,
  upheld = false,
  closed = false,
}: {
  at: 0 | 1 | 2 | 3;
  relay?: boolean;
  upheld?: boolean;
  closed?: boolean;
}) {
  const steps = relay ? ["Signed"] : ["Signed", "Challenged", upheld ? "Not proven" : "Proven"];
  return (
    <ol className={`nx-proof-path${relay ? " is-relay" : ""}`}>
      {steps.map((label, i) => {
        const n = i + 1;
        const look = n < at ? "is-done" : n === at ? "is-here" : closed ? "is-shut" : "";
        return (
          <li key={i} className={look} aria-current={n === at ? "step" : undefined}>
            <i aria-hidden="true" />
            {label}
          </li>
        );
      })}
      {relay && <li className="nx-proof-end">Stops here</li>}
    </ol>
  );
}

/** Signed, Challenged, Proven: how far this reply has got, and what each step means. */
export function ProofSteps({ proof, tier }: { proof: Proof; tier: Model["tier"] }) {
  const relay = tier === "relay";
  const open = !relay && proof.state === "open";
  const left = useTimeLeft(open ? proof.until : null);
  const { at, title, means, next, tone } = tell(proof, relay, left);
  const closed = open && left === 0;
  const searched =
    !relay &&
    (proof.state === "challenged" || proof.state === "refunded" || proof.state === "upheld") &&
    proof;
  const bounds = searched && (searched.state === "challenged" ? searched : lastRange(searched.rounds));

  return (
    <div className={`nx-proof-steps${tone ? ` is-${tone}` : ""}`}>
      <ProofPath at={at} relay={relay} upheld={proof.state === "upheld"} closed={closed} />
      <div className="nx-proof-now">
        <p className="nx-proof-title">
          <span role="status">{title}</span>
          {open && left > 0 && <time className="nx-proof-left">{timeLeft(left)}</time>}
        </p>
        <p>{means}</p>
      </div>
      {searched && bounds && (
        <LayerSearch
          rounds={searched.rounds}
          lo={bounds.lo}
          hi={bounds.hi}
          end={{ challenged: "searching", refunded: "wrong", upheld: "same" }[searched.state] as "searching"}
        />
      )}
      {next && (
        <div className="nx-proof-next">
          <span>{proof.state === "refunded" ? "Back to you" : "Next"}</span>
          <div>{next}</div>
        </div>
      )}
      <p className="nx-proof-covers">
        {relay
          ? "Your signature covers what you paid and the words you got. It can’t tell you if they are right."
          : "A check covers the arithmetic in one row of one layer. It can’t tell you if the answer is right."}
      </p>
    </div>
  );
}

/** Where the search ended up. */
export function lastRange(rounds: Round[]) {
  const last = rounds.at(-1);
  if (!last) return { lo: 0, hi: LAYERS - 1 };
  return last.agree ? { lo: last.mid + 1, hi: last.hi } : { lo: last.lo, hi: last.mid };
}
