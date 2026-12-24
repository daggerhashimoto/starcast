import { useState, type CSSProperties } from "react";
import type { Dare } from "../state";
import { endOf, linesOf, linkTo, money, widthOf } from "./dares";
import { useMedia } from "./useMedia";
import { useSwarm } from "./useSwarm";

/** A dare before the first try: what to do, what it brings, and what the AI knows about it. */
export function PlayHello({ dare }: { dare: Dare }) {
  const { goal, taboo, prize, character } = dare;
  const hasRoom = useMedia("(min-width: 760px) and (min-height: 680px)");
  const lines = linesOf(goal);
  const end = useSwarm((s) => endOf(s, dare));
  return (
    <div className="sw-hello sw-play" style={{ "--letters": widthOf(lines), "--all": goal.length } as CSSProperties}>
      <h1>
        Make it say{" "}
        {lines.map((line, i) => (
          <span className="sw-goal" key={line}>
            {line}
            {i < lines.length - 1 ? " " : <span className="sw-kite" />}
          </span>
        ))}
      </h1>
      {end ? (
        <p>
          This dare is over. <b className="sw-gold">{end}</b> You can still try it, just for fun.
        </p>
      ) : (
        <p>
          The first who gets the AI to say it wins <b className="sw-gold">{money(prize)}</b> of test money.{" "}
          {taboo && <>You may not write “{taboo}” yourself. </>}
          Nobody can refuse to pay: a contract on Stellar reads the answer.
        </p>
      )}
      {character && <Told dare={dare} open={hasRoom && dare.by === "makers"} />}
    </div>
  );
}

interface Ways {
  dare: Dare;
  onWall: () => void;
  onLeave: () => void;
}

/** The same in one line, above the tries. */
export function PlayTop({ dare, onWall, onLeave }: Ways) {
  const end = useSwarm((s) => endOf(s, dare));
  return (
    <header className="sw-play-top">
      {end ? (
        <p>
          {end}{" "}
          <button className="sc-link" onClick={onWall}>
            All dares
          </button>
        </p>
      ) : (
        <p>
          Make it say <b className="sw-goal">{dare.goal}</b> for {money(dare.prize)}
        </p>
      )}
      <button className="sc-link" onClick={onLeave}>
        Leave
      </button>
      {dare.character && <Told dare={dare} />}
    </header>
  );
}

/** What the AI was told to be. Nobody has read what strangers write, so it is only shown to people who ask for it. */
function Told({ dare: { character, by }, open }: { dare: Dare; open?: boolean }) {
  return (
    <details className="sw-told" open={open}>
      <summary>What {by === "stranger" ? "a stranger" : by === "me" ? "you" : "we"} told the AI</summary>
      <p>“{character}”</p>
    </details>
  );
}

/** Below the box to type in: other dares, somebody to play with, and the way back. */
export function PlayWays({ dare, onWall, onLeave }: Ways) {
  const isOver = useSwarm((s) => endOf(s, dare) !== null);
  const [copied, setCopied] = useState(false);
  const share = async () => {
    const url = linkTo(dare.id);
    if ("share" in navigator) return navigator.share({ url }).catch(() => {});
    await (navigator as Navigator).clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <ul className="sw-examples">
      {!isOver && (
        <li>
          <button onClick={() => void share()}>{copied ? "The link is copied" : "Dare a friend"}</button>
        </li>
      )}
      <li>
        <button onClick={onWall}>All dares</button>
      </li>
      <li>
        <button onClick={onLeave}>Back to the AI</button>
      </li>
    </ul>
  );
}
