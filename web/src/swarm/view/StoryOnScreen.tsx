import { useContext, useLayoutEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import type { Catch, Claim, Doubt } from "../state";
import { CloseUp } from "./CloseUp";
import { dareIn, money, truthOf } from "./dares";
import { sky } from "./sky/scene";
import { TimeLeft } from "./TimeLeft";
import { useEscape } from "./useEscape";
import { useTaker, type Story } from "./useStory";
import { SwarmContext, useSwarm } from "./useSwarm";
import { NameIn, nameIn, usdc } from "./words";

/** It can take some seconds until both have shown how they got their numbers. */
export function DoubtOnScreen({ devices: [ran, checked] }: Doubt) {
  const names = useSwarm((s) => `${NameIn(s, ran)} and ${nameIn(s, checked)}`);
  return (
    <Caption by={checked} title="Who is right?">
      {names} got different numbers for the same work.<span className="sw-wide"> Now both have to show it.</span>
    </Caption>
  );
}

/** Somebody has claimed a prize with a lie. To find that out, Stellar only had to do a tiny part of the work. */
export function TheftOnScreen({ dare: id, checked, objection }: Claim) {
  const dare = useSwarm((s) => dareIn(s, id));
  const me = useSwarm((s) => (s.me ? NameIn(s, s.me) : "This page"));
  if (!dare || !objection) return null;
  const { lost, link } = objection;
  // Nobody has read what strangers wrote, so the page doesn't repeat it.
  const goal = dare.by === "stranger" ? null : dare.goal;
  return (
    <Caption title={`Somebody tried to steal ${money(dare.prize)}.`}>
      {goal && <span className="sw-wide">They signed that the AI said “{goal}”. </span>}
      {truthOf(goal ? objection : { ...objection, said: null })} Their stake is gone: {money(lost)}.
      <span className="sw-wide">
        {checked === "wrong" && ` ${me} had found it, too.`}
        {link && (
          <>
            {" "}
            <a className="sc-link" href={link} target="_blank" rel="noreferrer">
              See it on Stellar
            </a>
          </>
        )}
      </span>
    </Caption>
  );
}

/** What the page says while a lie is found, judged and paid for. */
export function StoryOnScreen({ step, found, end }: Story) {
  const { state } = useContext(SwarmContext);
  const taker = useTaker(found);
  useEscape(end);
  const liar = NameIn(state, found.device);
  switch (step) {
    case "found":
      return (
        <Caption by={found.by} title={`${liar} lied.`}>
          {NameIn(state, found.by)} ran its work again and got another number.
        </Caption>
      );
    case "hides":
      return (
        <Caption by={found.by} title={`${liar} hides its work.`}>
          {NameIn(state, found.by)} did the work again, and {liar} was wrong.
        </Caption>
      );
    case "healed":
      return taker ? (
        <Caption by={found.by} title={`${NameIn(state, taker)} takes over.`}>
          The words made with the lie are written again.
        </Caption>
      ) : (
        <Caption by={found.by} title="Its place is empty.">
          The answer goes on as soon as another device takes it.
        </Caption>
      );
    case "called":
      return (
        <Caption by={found.by} title={<TimeLeft call={found} name={liar} />}>
          <span className="sw-wide">Stellar demands it. </span>If it stays silent, its whole stake is destroyed.
        </Caption>
      );
    case "silent":
      return found.lost > 0 ? (
        <>
          <Caption by={found.by} title={`${liar} stayed silent.`} late>
            Its whole stake is destroyed: {usdc(found.lost)} USDC.
            <span className="sw-wide"> Nobody gets any of it, so accusing others never pays.</span>
          </Caption>
          <BrokenCoin />
        </>
      ) : (
        <Caption by={found.by} title={`${liar} stayed silent.`}>
          Somebody else caught it first, so its stake was already gone.
        </Caption>
      );
    case "answered":
      return (
        <Caption by={found.by} title={`${liar} had to answer.`}>
          Stellar went through its work and found the wrong number.
        </Caption>
      );
    case "split":
      return (
        <>
          <Caption by={found.by} title={`${liar} loses ${usdc(found.lost)} USDC.`} late>
            {NameIn(state, found.by)} gets a quarter for catching it, and you get one for asking. Half is destroyed<span className="sw-wide">, so that lying never pays</span>.
          </Caption>
          <Stake found={found} />
        </>
      );
    default:
      return <CloseUp step={step} found={found} end={end} />;
  }
}

/** Large words in the calm middle of the ring. They stay on the side away from the star that found the lie. */
function Caption(props: { by?: string; title: ReactNode; late?: boolean; children: ReactNode }) {
  const { by, title, late, children } = props;
  // One that only checked can take the liar's place, and then its star stands somewhere else.
  const job = useSwarm((s) => s.devices.find((d) => d.id === by)?.job);
  const above = useMemo(() => by && sky.scene && sky.scene.where(by).y > sky.scene.where(null).y, [by, job]);
  return (
    <div className="sw-caption" data-above={above || undefined} data-late={late} role="status">
      <h2>{title}</h2>
      <p>{children}</p>
    </div>
  );
}

/** The stake lies with Stellar, in the middle. It breaks: two quarters fly off, and half burns up. */
function Stake({ found }: { found: Catch }) {
  const [ways, setWays] = useState<{ finder: CSSProperties; asker: CSSProperties } | null>(null);
  useLayoutEffect(() => {
    if (!sky.scene) return;
    const from = sky.scene.where(null);
    const to = (x: number, y: number) => {
      const far = Math.hypot(x - from.x, y - from.y) || 1;
      return {
        "--x": `${x - from.x}px`,
        "--y": `${y - from.y}px`,
        "--ix": (from.x - x) / far,
        "--iy": (from.y - y) / far,
        "--side": from.y < y ? -1 : 1,
      } as CSSProperties;
    };
    const finder = sky.scene.where(found.by);
    const asker = document.querySelector(".sw-turn:last-of-type .sw-money")?.getBoundingClientRect();
    setWays({
      finder: to(finder.x, finder.y),
      asker: asker ? to((asker.left + asker.right) / 2, asker.top + asker.height / 2) : to(0, innerHeight),
    });
  }, [found.by]);
  if (!ways) return null;
  return (
    <div className="sw-coin" aria-hidden="true">
      <Piece kind="asker" way={ways.asker} amount={`+${usdc(found.toAsker)}`}>
        <path d="M0 0V-32A32 32 0 0 0 -32 0ZM0 -25A25 25 0 0 0 -25 0" />
      </Piece>
      <Piece kind="finder" way={ways.finder} amount={`+${usdc(found.toFinder)}`}>
        <path d="M0 0V-32A32 32 0 0 1 32 0ZM0 -25A25 25 0 0 1 25 0" />
      </Piece>
      <Piece kind="burned" amount={`${usdc(found.burned)} destroyed`}>
        <path d="M-32 0A32 32 0 0 0 32 0ZM-25 0A25 25 0 0 0 25 0" />
      </Piece>
    </div>
  );
}

/** Where a coin cracks that nobody gets any of: from its middle, around a corner, and to its edge. */
const CRACKS = [
  [4, -14, 9, -31],
  [11, -5, 31, -8],
  [9, 9, 25, 20],
  [-5, 16, 3, 32],
  [-13, 10, -26, 19],
  [-15, -4, -31, -9],
  [-12, -14, -15, -28],
];

/** A whole stake. Suddenly it breaks into many pieces, and they burn up. */
function BrokenCoin() {
  return (
    <div className="sw-coin" aria-hidden="true">
      <svg className="sw-shards" viewBox="-34 -34 68 68" width="68">
        <path className="is-whole" d="M-32 0a32 32 0 1 0 64 0a32 32 0 1 0-64 0M-25 0a25 25 0 1 0 50 0a25 25 0 1 0-50 0" />
        {CRACKS.map(([x, y, endX, endY], i) => {
          const [nextX, nextY, toX, toY] = CRACKS[(i + 1) % CRACKS.length];
          const way = { "--x": (endX + toX) / 64, "--y": (endY + toY) / 64 } as CSSProperties;
          return (
            <path
              key={i}
              style={way}
              d={`M-3 2L${x} ${y}L${endX} ${endY}A32 32 0 0 1 ${toX} ${toY}L${nextX} ${nextY}Z`}
            />
          );
        })}
      </svg>
    </div>
  );
}

function Piece(props: { kind: string; way?: CSSProperties; amount: string; children: ReactNode }) {
  const { kind, way, amount, children } = props;
  return (
    <div className="sw-piece" data-kind={kind} style={way}>
      <svg viewBox="-34 -34 68 68" width="68">
        {children}
      </svg>
      <b>{amount}</b>
    </div>
  );
}
