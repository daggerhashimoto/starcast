import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Star } from "../../components/Icon";
import { opensToHelp } from "../address";
import { AskBox } from "./AskBox";
import { ClaimSteps } from "./ClaimSteps";
import { dareIn, turnsNow } from "./dares";
import { Hello } from "./Hello";
import { Helping } from "./Helping";
import { Invite, NowRunning } from "./Invite";
import { Lobby } from "./Lobby";
import { News } from "./News";
import { PlayHello, PlayTop, PlayWays } from "./Play";
import { Prize } from "./Prize";
import { ProofSheet } from "./ProofSheet";
import { Sky } from "./Sky";
import type { Target } from "./sky/scene";
import { StarDetails } from "./StarDetails";
import { DoubtOnScreen, StoryOnScreen, TheftOnScreen } from "./StoryOnScreen";
import { Tale, useTale } from "./Tale";
import { Talk } from "./Talk";
import { TryALie } from "./TryALie";
import { useDareInAddress, useFreeCopy } from "./useDareInAddress";
import { useLostClaim } from "./useLostClaim";
import { isClose, useStory, type Story } from "./useStory";
import { useActions, useSwarm } from "./useSwarm";
import { useTheft } from "./useTheft";
import { Wall } from "./Wall";
import { isBusy } from "./words";

/** The stars that a scene is about. Only they keep their names. */
const actorsIn = ({ step, found }: Story) =>
  step === "found" || step === "split" ? [found.device, found.by] : [found.device];

/** The page says for so many ms that a star is about to lie. */
const PLOT = 12_000;

export function SwarmPage() {
  const actions = useActions();
  const [selected, select] = useState<string | null>(null);
  const [aside, setAside] = useState<"invite" | "wall" | null>(null);
  const [proof, setProof] = useState<number | null>(null);
  const [plot, setPlot] = useState<string | null>(null);
  const { story, tell } = useStory(aside !== null || proof !== null, selected);
  const doubt = useSwarm((s) => s.doubt);
  const theft = useTheft(story !== null || doubt !== null || selected !== null || aside !== null || proof !== null);
  const hasTale = useTale();
  const waitsForDare = useDareInAddress();
  useFreeCopy();
  const dare = useSwarm((s) => dareIn(s, s.playing));
  const lostClaim = useLostClaim();
  const me = useSwarm((s) => s.me);
  // The address says it before the engine does.
  const invited = useSwarm((s) => s.invited) || opensToHelp();
  const helps = useSwarm((s) => s.devices.some((d) => d.id === s.me && d.step !== "waiting"));
  const asked = useSwarm((s) => turnsNow(s).length > 0);
  // After a reload in the middle of a claim, the tries look like before.
  const talks = asked || (dare !== undefined && lostClaim !== undefined);
  const busy = useSwarm(isBusy);
  const closeAside = useCallback(() => setAside(null), []);
  const openWall = () => setAside("wall");
  const close = useCallback(() => select(null), []);

  // A lie is the main event. It closes whatever is open.
  const event = story?.found.id ?? doubt;
  useEffect(() => {
    if (!event) return;
    setPlot(null);
    select(null);
    setAside(null);
    setProof(null);
  }, [event]);

  const target = useMemo((): Target => {
    if (story) {
      return isClose(story.step) ? { view: "number", found: story.found } : { view: "sky", calm: true };
    }
    if (doubt || theft) return { view: "sky", calm: true };
    if (selected) return { view: "star", id: selected, words: true };
    if (invited && me && helps) return { view: "star", id: me };
    return { view: "sky", wide: aside === "invite" };
  }, [story, doubt, theft, selected, invited, me, helps, aside]);

  // Another device may come soon, and it should not have to wait for the bigger AI then. Whoever has stopped
  // that download is not asked again.
  const loadsAhead = useRef(false);
  const invite = () => {
    select(null);
    setAside("invite");
    if (loadsAhead.current || !actions?.loadAhead) return;
    loadsAhead.current = true;
    actions.loadAhead(true);
  };
  const play = (dare: number | null) => {
    setAside(null);
    actions?.play?.(dare);
  };

  // It begins at the next word. Nobody tells a page that only helps how it goes on.
  useEffect(() => {
    const timer = setTimeout(() => setPlot(null), PLOT);
    return () => clearTimeout(timer);
  }, [plot]);

  const actors = story ? actorsIn(story) : doubt ? doubt.devices : theft || target.view === "star" ? [] : null;
  const quiet = story !== null || doubt !== null || theft !== null || selected !== null;
  const below = lostClaim ? (
    <ClaimSteps claim={lostClaim} />
  ) : hasTale ? (
    <Tale waits={asked} />
  ) : (
    !dare && (
      <>
        <Lobby />
        {asked && !busy && <Prize />}
      </>
    )
  );

  return (
    <div
      className="sc-app sc-page sw-app"
      data-view={target.view}
      data-inviting={aside === "invite" || undefined}
      data-doubt={doubt !== null || undefined}
    >
      <header className="sw-top">
        <a className="sw-brand" href="/" aria-label="Starcast, home">
          <Star size={28} />
          Starcast
        </a>
        <NowRunning helps={invited} open={aside !== null} onToggle={aside ? closeAside : invite} />
      </header>
      {aside === "invite" ? (
        <Invite onClose={closeAside} />
      ) : aside === "wall" ? (
        <Wall onPlay={play} onClose={closeAside} />
      ) : invited ? (
        <Helping />
      ) : (
        <main className="sw-main">
          {talks && dare && <PlayTop dare={dare} onWall={openWall} onLeave={() => play(null)} />}
          {talks ? (
            <Talk onProof={setProof} onTell={tell}>
              {below}
            </Talk>
          ) : dare ? (
            <PlayHello dare={dare} />
          ) : (
            <Hello waits={waitsForDare} />
          )}
          <AskBox first={!talks} dare={dare} onAdd={invite} />
          {!talks && dare && <PlayWays dare={dare} onWall={openWall} onLeave={() => play(null)} />}
          {!talks && <div className="sw-below">{below}</div>}
        </main>
      )}
      <Sky target={target} actors={actors} onSelect={select} />
      {!invited && !aside && !dare && <TryALie away={quiet} onPick={select} onAdd={invite} />}
      {story ? (
        <StoryOnScreen key={story.found.id} {...story} />
      ) : doubt ? (
        <DoubtOnScreen {...doubt} />
      ) : theft ? (
        <TheftOnScreen {...theft} />
      ) : (
        selected && <StarDetails key={selected} id={selected} onPlot={setPlot} onClose={close} />
      )}
      <News quiet={quiet || aside === "invite"} hasTale={hasTale} plot={plot} />
      {proof !== null && <ProofSheet id={proof} onClose={() => setProof(null)} onTell={tell} />}
    </div>
  );
}
