import { BOND, challenge, usd, type Mismatch, type Reply, type Round } from "../sim";
import { useTimeLeft } from "../receipt/time";
import { Fine } from "./Fine";

const LAYERS = 48;

/** The search, one slanted mark per layer. Layers that are ruled out go dark. */
function Layers({
  lo,
  hi,
  probe,
  found,
  settled,
}: {
  lo: number;
  hi: number;
  probe: number | null;
  found: number | null;
  settled: boolean;
}) {
  return (
    <span className="nx-chat-layers" aria-hidden="true">
      {Array.from({ length: LAYERS }, (_, i) => (
        <i
          key={i}
          className={
            found === i
              ? "is-found"
              : probe === i
                ? "is-probe"
                : settled || (i >= lo && i <= hi)
                  ? ""
                  : "is-out"
          }
        />
      ))}
    </span>
  );
}

const roundText = (round: Round | undefined) =>
  !round
    ? "Comparing the 48 layers the provider published with the real ones."
    : round.agree
      ? `Both sides match up to layer ${round.mid}, so any difference comes later.`
      : `The two sides differ at layer ${round.mid}, so it starts there or earlier.`;

const foundText = (m: Mismatch) =>
  `Layer ${m.layer}, row ${m.row.toLocaleString("en-US")}: the provider said ${m.claimed.toLocaleString("en-US")}. The multiplication gives ${m.computed.toLocaleString("en-US")}.`;

/** A challenge, seen from inside the chat. The money it moves goes in the money column. */
export function Catch({
  reply,
  canChallenge,
  onReceipt,
}: {
  reply: Reply;
  canChallenge: boolean;
  onReceipt: (id: string) => void;
}) {
  const { proof } = reply;
  const inTime = useTimeLeft(proof.state === "open" ? proof.until : null) > 0;
  const rounds = "rounds" in proof ? proof.rounds : [];
  const last = rounds.at(-1);
  const found = proof.state === "refunded" ? proof.mismatch.layer : null;

  return (
    <>
      <section className={`nx-chat-catch is-${proof.state}`} aria-label="Challenge">
        {proof.state === "open" && (
          <>
            <h3>One number behind this reply is wrong</h3>
            <p>
              You asked the provider to cheat, and nothing in the words gives it away.{" "}
              {inTime
                ? "Put down $1 and the wrong number can be found."
                : "The time to challenge it has passed, so what you paid stands."}
            </p>
          </>
        )}
        {proof.state === "challenged" && (
          <>
            <h3>Searching for the first wrong layer</h3>
            <p>{roundText(last)}</p>
          </>
        )}
        {proof.state === "refunded" && (
          <>
            <h3>Caught at layer {proof.mismatch.layer}</h3>
            <p>{foundText(proof.mismatch)}</p>
          </>
        )}
        {proof.state === "upheld" && (
          <>
            <h3>The provider was right</h3>
            <p>
              Every layer compared was the same, so it keeps your $1. That is the risk that stops
              people from challenging for nothing.
            </p>
          </>
        )}
        <Layers
          lo={proof.state === "challenged" ? proof.lo : 0}
          hi={proof.state === "challenged" ? proof.hi : LAYERS - 1}
          probe={proof.state === "challenged" ? (last?.mid ?? null) : null}
          found={found}
          settled={proof.state !== "challenged"}
        />
        {proof.state === "open" && inTime && (
          <button
            type="button"
            className="sc-button"
            disabled={!canChallenge}
            onClick={() => void challenge(reply.id)}
          >
            {canChallenge ? "Challenge it for $1" : "You need $1 in your wallet to challenge"}
          </button>
        )}
        {proof.state === "refunded" && (
          <button type="button" className="sc-text-action" onClick={() => onReceipt(reply.id)}>
            See the arithmetic
          </button>
        )}
        <p className="sr-only" role="status">
          {proof.state === "refunded"
            ? `The provider was wrong at layer ${proof.mismatch.layer}. You got back ${usd(proof.refund)} and your $1 deposit, plus the provider’s $1.`
            : proof.state === "upheld"
              ? "The provider was right and keeps your $1 deposit."
              : ""}
        </p>
      </section>
      <ul className="nx-chat-cell nx-chat-moves" aria-label="Money moved by the challenge">
        {proof.state !== "open" && (
          <li className="is-down">
            <Fine units={BOND} sign="−" />
            <small>{proof.state === "upheld" ? "deposit, lost" : "your deposit"}</small>
          </li>
        )}
        {proof.state === "refunded" && (
          <>
            <li>
              <Fine units={proof.bond} sign="+" />
              <small>deposit back</small>
            </li>
            <li>
              <Fine units={proof.stake} sign="+" />
              <small>from the provider</small>
            </li>
            <li>
              <Fine units={proof.refund} sign="+" />
              <small>for the reply</small>
            </li>
          </>
        )}
      </ul>
    </>
  );
}
