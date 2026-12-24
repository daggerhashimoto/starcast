import { useEffect, useState } from "react";
import type { Dare } from "../state";
import { isClaiming, missingFor, money, onTheWall, rivalsFor } from "./dares";
import { PutUp } from "./PutUp";
import { useEscape } from "./useEscape";
import { useFocus } from "./useFocus";
import { useActions, useSwarm } from "./useSwarm";
import { count, timeOf } from "./words";

interface Props {
  onPlay: (dare: number) => void;
  onClose: () => void;
}

/** All dares that can still be won, or the form to put one up. */
export function Wall({ onPlay, onClose }: Props) {
  const [putsUp, setPutsUp] = useState(false);
  useEscape(putsUp ? () => setPutsUp(false) : onClose);
  return (
    <main className="sw-main sw-invite sw-wall">
      {putsUp ? <PutUp onDone={() => setPutsUp(false)} /> : <Dares onPlay={onPlay} onPutUp={() => setPutsUp(true)} />}
    </main>
  );
}

function Dares({ onPlay, onPutUp }: { onPlay: Props["onPlay"]; onPutUp: () => void }) {
  const actions = useActions();
  const title = useFocus<HTMLHeadingElement>();
  const [showsStrangers, showStrangers] = useState(false);
  const dares = useSwarm((s) => s.dares);
  const claims = useSwarm((s) => s.claims);
  const open = onTheWall({ dares, claims });
  const of = (who: Dare["by"]) => open.filter(({ by }) => by === who);
  const unsolved = of("makers").filter(({ isUnsolved }) => isUnsolved);
  const strangers = of("stranger");
  return (
    <>
      <h1 ref={title} tabIndex={-1}>
        Make it say something
      </h1>
      <p>
        Somebody bets that nobody gets the AI to say a word. The money lies on Stellar, and the contract there reads
        the answer itself. So nobody can refuse to pay.
      </p>
      <List dares={[...of("me"), ...of("makers").filter(({ isUnsolved }) => !isUnsolved)]} onPlay={onPlay} />
      {unsolved.length > 0 && (
        <>
          <h2>Nobody has managed {unsolved.length === 1 ? "this one" : "these"} yet. Not even we.</h2>
          <List dares={unsolved} onPlay={onPlay} />
        </>
      )}
      {showsStrangers && (
        <>
          <h2>By strangers. Nobody has looked at what they wrote.</h2>
          <List dares={strangers} onPlay={onPlay} />
        </>
      )}
      <div className="sw-choices">
        {actions?.putUp && (
          <button className="sc-button" onClick={onPutUp}>
            Put up your own
          </button>
        )}
        {strangers.length > 0 && !showsStrangers && (
          <button className="sc-button" onClick={() => showStrangers(true)}>
            Show {count(strangers.length, "dare")} by strangers
          </button>
        )}
      </div>
    </>
  );
}

function List({ dares, onPlay }: { dares: Dare[]; onPlay: Props["onPlay"] }) {
  return (
    <ul>
      {dares.map((dare) => (
        <li key={dare.id}>
          <button onClick={() => onPlay(dare.id)}>
            <b className="sw-goal">{dare.goal}</b>
            <em>{money(dare.prize)}</em>
            <About dare={dare} />
          </button>
          {dare.by === "me" && dare.step === "open" && <TakeBack id={dare.id} />}
        </li>
      ))}
    </ul>
  );
}

/** What the AI thinks it is, because that is the fun of it, and how things stand. */
function About({ dare }: { dare: Dare }) {
  const runs = useSwarm((s) => s.model?.name === dare.model);
  const missing = useSwarm((s) => missingFor(s.models, dare));
  const claims = useSwarm((s) => rivalsFor(s, dare.id).length);
  const isMine = useSwarm((s) => isClaiming(s, dare.id));
  const facts = [
    dare.by === "me" && "Yours",
    !runs && dare.model,
    missing > 0 && `needs ${count(missing, "more device")}`,
    claims > 0 && count(claims, "claim"),
    isMine && "you claim it",
    dare.until !== null && `until ${timeOf(dare.until)}`,
  ].filter(Boolean);
  return (
    <>
      {dare.by === "makers" && dare.character && <span>“{dare.character}”</span>}
      {facts.length > 0 && <small>{facts.join(", ")}</small>}
    </>
  );
}

/** Stellar takes some seconds for this. If the dare is still open after so many ms, it did not work. */
const PATIENCE = 30_000;

function TakeBack({ id }: { id: number }) {
  const actions = useActions();
  const [waits, setWaits] = useState(false);
  useEffect(() => {
    if (!waits) return;
    const timer = setTimeout(() => setWaits(false), PATIENCE);
    return () => clearTimeout(timer);
  }, [waits]);
  if (!actions?.takeBack) return null;
  return (
    <button className="sc-link" disabled={waits} onClick={() => (setWaits(true), actions.takeBack!(id))}>
      {waits ? "On its way" : "Take it back"}
    </button>
  );
}
