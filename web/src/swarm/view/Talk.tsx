import { memo, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { Catch, Turn } from "../state";
import { Answer } from "./Answer";
import { isCalled } from "./calls";
import { follow } from "./follow";
import { Live } from "./Live";
import { Try } from "./Try";
import { SwarmContext, turnIn, useSwarm, useTurns } from "./useSwarm";
import { count, NameIn, usdc, waitsFor, whole } from "./words";

interface Props {
  onProof: (turn: number) => void;
  onTell: (lie: Catch) => void;
}

/** The conversation, or the tries at a dare. Every new question goes to the top, and its answer has the room below. */
export function Talk({ onProof, onTell, children }: Props & { children: ReactNode }) {
  const turns = useTurns();
  const scroller = useRef<HTMLDivElement>(null);
  const newest = turns.at(-1)?.id;
  useEffect(() => {
    const talk = scroller.current!;
    const turn = talk.querySelector("article:last-of-type");
    if (!turn) return;
    const still = matchMedia("(prefers-reduced-motion: reduce)").matches;
    turn.scrollIntoView({ block: "start", behavior: still ? "instant" : "smooth" });
    return follow(talk, turn);
  }, [newest]);
  return (
    <div className="sw-talk" ref={scroller} tabIndex={0} role="log" aria-label="Conversation" aria-live="off">
      <h1 className="sr-only">Your questions to the AI</h1>
      {turns.map((turn) => (
        <OneTurn key={turn.id} turn={turn} onProof={onProof} onTell={onTell} />
      ))}
      {children}
    </div>
  );
}

const OneTurn = memo(function OneTurn({ turn, onProof, onTell }: Props & { turn: Turn }) {
  const { id } = turn;
  const lie = useSwarm((s) => s.catches.filter((c) => c.turn === id).at(-1));
  const liar = useSwarm((s) => (lie ? NameIn(s, lie.device) : ""));
  const silent = lie?.judge === "silent";
  return (
    <article className="sw-turn" data-step={turn.step}>
      <h2>{turn.question}</h2>
      {turn.step === "waiting" && (
        <p className="sw-waiting">
          <Live read={waitsFor} />
        </p>
      )}
      <Answer id={id} />
      {turn.problem && <p className="sw-problem">{turn.problem}</p>}
      {(turn.words.length > 0 || turn.step === "stopped") && (
        <p className="sw-meter">
          {turn.words.length > 0 && <Live read={(s) => count(turnIn(s, id).words.length, "word")} />}
          {turn.cost > 0 && <Live className="sw-money" read={(s) => `${usdc(turnIn(s, id).cost)} USDC`} />}
          {turn.step === "writing" && <Speed id={id} />}
          {turn.step === "stopped" && <span>stopped</span>}
          {turn.proof && (
            <button className="sc-link" onClick={() => onProof(id)}>
              See who made it
            </button>
          )}
          {lie && turn.step !== "writing" && (
            <button className="sc-link sw-red" onClick={() => onTell(lie)}>
              {isCalled(lie) ? `${liar} hides its work` : silent ? `${liar} stayed silent` : "See the lie again"}
            </button>
          )}
        </p>
      )}
      {turn.proof?.payment === null && <p className="sw-meter">Nobody was paid for this answer.</p>}
      {turn.dare !== undefined && <Try turn={turn} />}
    </article>
  );
});

/** How fast the words come, or that none do. It takes some seconds until a device that went away is missed. */
function Speed({ id }: { id: number }) {
  const swarm = useContext(SwarmContext);
  const doubts = useSwarm((s) => s.doubt !== null);
  const [waits, setWaits] = useState(false);
  useEffect(() => {
    let { words } = turnIn(swarm.state, id);
    let since = performance.now();
    const timer = setInterval(() => {
      const now = turnIn(swarm.state, id).words;
      if (now !== words) since = performance.now();
      words = now;
      setWaits(performance.now() - since > 1500);
    }, 250);
    return () => clearInterval(timer);
  }, [swarm, id]);
  if (doubts) return <span className="sw-waiting">checking a number</span>;
  if (waits) return <span className="sw-waiting">waiting for a star</span>;
  return <Live read={(s) => `${whole(Math.round(turnIn(s, id).speed))} words a second`} />;
}
