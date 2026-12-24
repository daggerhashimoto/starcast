import { useMemo, type ReactNode } from "react";
import type { Claim, Dare, Objection } from "../state";
import { Clock, inWords } from "./Clock";
import { dareIn, money, truthOf } from "./dares";
import { useActions, useSwarm } from "./useSwarm";
import { capital, count, listOf, nameIn } from "./words";

const ORDER: readonly Claim["step"][] = ["signing", "sealing", "asking", "checking", "paying", "won"];

/** How far a claim of this page is. It goes on by itself until the end. */
export function ClaimSteps({ claim }: { claim: Claim }) {
  const actions = useActions();
  const dare = useSwarm((s) => dareIn(s, claim.dare));
  const signers = useSwarm((s) => listOf(claim.signers.map((id) => nameIn(s, id))));
  if (!dare) return null;
  const { step, isLie, until, text, reply, turn, links, objection } = claim;
  if (step === "failed")
    return (
      <section className="sw-claim" aria-label="Your claim">
        <p className="sw-problem" role="alert">
          {claim.problem ?? "This did not work."}
        </p>
        {turn !== null && actions?.claim && (
          <button className="sc-button" onClick={() => actions.claim!(turn, isLie)}>
            Try again
          </button>
        )}
      </section>
    );
  // The rows after the one where a claim ended would only raise hopes.
  const isLost = step === "wrong" || step === "beaten";
  const at = isLost ? ORDER.indexOf("checking") : ORDER.indexOf(step);
  const rows = rowsOf(claim, dare, signers);
  return (
    <section className="sw-claim" aria-label="Your claim" data-step={step} data-lie={isLie || undefined}>
      {turn === null && text && (
        <p>
          You wrote “{text}”{reply && <> and the AI said “{reply}”</>}
        </p>
      )}
      <ol>
        {(isLost ? rows.slice(0, at) : rows).map(({ later, now, done }, i) => {
          const is = i < at || step === "won" ? "done" : i === at ? "now" : "later";
          return (
            <li key={later} data-is={is}>
              {is === "done" ? done : is === "now" ? now : later}
            </li>
          );
        })}
      </ol>
      {objection && <Objected objection={objection} />}
      {step === "checking" && !objection && until !== null && (
        <p>
          Nobody has objected so far. {isLie ? "But anybody can work it out again." : "Leave this page open."}
          {!isLie && (
            <span className="sw-wide">
              {" "}
              If somebody objects, {signers || "your star"} can show the work. A wrong answer costs at least{" "}
              {money(dare.stake)}.
            </span>
          )}
        </p>
      )}
      {links.length > 0 && (
        <p className="sw-links">
          On Stellar:{" "}
          {links.map(({ label, url }) => (
            <a key={url} className="sc-link" href={url} target="_blank" rel="noreferrer">
              {label}
            </a>
          ))}
        </p>
      )}
      <p className="sw-end" role="status">
        {endOf(claim, dare)}
      </p>
    </section>
  );
}

/** What one step of a claim is called before it begins, while it runs, and when it is done. */
interface Row {
  later: string;
  now: ReactNode;
  done: string;
}

function rowsOf({ ahead, until, isLie, step }: Claim, { goal, prize }: Dare, signers: string): Row[] {
  const who = signers || "your stars";
  return [
    {
      later: "A signature",
      now: isLie ? "Your star signs the lie" : "Your stars work it out again and sign it",
      done: `${capital(who)} signed: the AI said “${goal}”`,
    },
    {
      later: "A place in line",
      now: "Taking a place in line",
      done: ahead
        ? `${count(ahead, "claim")} came before yours`
        : `You ${step === "beaten" ? "had a place" : "are first"} in line`,
    },
    {
      later: "Everybody can read it",
      now: "Stellar gets the question and the answer",
      done: "Everybody can read the question and the answer",
    },
    {
      later: "Time to object",
      now: until === null ? "Anybody can object" : <>Anybody can object for <Clock until={until} /></>,
      done: "Nobody could prove it wrong",
    },
    {
      later: money(prize),
      now: "The contract reads the answer",
      done: `${money(prize)} is yours`,
    },
  ];
}

function Objected({ objection }: { objection: Objection }) {
  const { device, step, until, lost, link } = objection;
  const name = useSwarm((s) => nameIn(s, device));
  // A screen reader says it once, and not every second.
  const time = useMemo(() => until && inWords((until - Date.now()) / 1000), [until]);
  const loses = `${capital(name)} loses ${money(lost)}.`;
  return (
    <p className={step === "dropped" ? undefined : "sw-red"} role="status">
      {step === "asking" && (
        <>
          Somebody worked it out again and got something else. {capital(name)} has to show the work
          {until !== null && (
            <>
              {" "}
              in{" "}
              <span aria-hidden="true">
                <Clock until={until} />
              </span>
              <span className="sr-only">{time}</span>
            </>
          )}
          .
        </>
      )}
      {step === "proven" && `${truthOf(objection)} ${loses}`}
      {step === "silent" && `${capital(name)} did not show the work. ${loses}`}
      {step === "dropped" && "Somebody objected, but could not show that it was wrong."}
      {link && (
        <>
          {" "}
          <a className="sc-link" href={link} target="_blank" rel="noreferrer">
            See it on Stellar
          </a>
        </>
      )}
    </p>
  );
}

function endOf({ step, isLie }: Claim, { goal, prize }: Dare): string {
  if (step === "won") return "The contract read the answer itself and paid. Nobody had to say yes.";
  if (step === "beaten") return `An earlier claim was right, so the ${money(prize)} is gone.`;
  if (step !== "wrong") return "";
  if (isLie) return `The ${money(prize)} is safe, and nobody had to judge it. That is what Stellar is for.`;
  return `The ${money(prize)} stays where it is: the contract did not find “${goal}” in the answer.`;
}
