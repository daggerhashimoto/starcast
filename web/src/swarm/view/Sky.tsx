import { useContext, useEffect, useRef, useState } from "react";
import { chain, type Device } from "../state";
import { Clock } from "./Clock";
import { claimInSight } from "./dares";
import { Live } from "./Live";
import { fitRing, lengthOf } from "./sky/curve";
import { createPainter } from "./sky/painter";
import { createScene, sky, type Target } from "./sky/scene";
import { labels } from "./sky/stars";
import { useMedia } from "./useMedia";
import { SwarmContext, useDevices, useSwarm } from "./useSwarm";
import { doing, doingBriefly, isJoining, isLens, kindOf, layersOf, nameOnStar, usdc } from "./words";

/** Seconds that the camera takes to get to a view. */
const TRIP = { sky: 1.4, star: 1.2, number: 2 };
/** On an upright screen the sky is above the words, and the ring opens downwards. The styles know this too. */
const UPRIGHT = "(width < 760px) and (aspect-ratio < 3/2), (aspect-ratio < 1)";
/** On any phone there is little room for words between the stars. */
const SMALL = `${UPRIGHT}, (height < 520px)`;
/** The pixels of the ring that a star needs to have room for its name, and for its money too. */
const ROOM = { name: 84, all: 130 };
/** There is room for this many names inside the ring. */
const LENSES = 2;
/** The words at the top of the page are this high, and small stars keep away from the edges, in pixels. */
const HEADER = 74;
const EDGE = 16;

interface Props {
  target: Target;
  /** The only stars that matter right now, or null if all of them do. */
  actors: readonly string[] | null;
  /** Null: somebody clicked where there is no star. */
  onSelect: (id: string | null) => void;
}

export function Sky({ target, actors, onSelect }: Props) {
  const swarm = useContext(SwarmContext);
  const canvas = useRef<HTMLCanvasElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const still = useMedia("(prefers-reduced-motion: reduce)");
  const [flat, setFlat] = useState(false);
  const [length, setLength] = useState(0);
  const [starts, setStarts] = useState(0);
  const looked = useRef(-1);

  useEffect(() => {
    const element = canvas.current!;
    const painter = painterFor(element);
    const scene = painter && createScene(painter, still);
    sky.scene = scene;
    setFlat(!scene);
    const fit = () => {
      const { left, top, right, bottom, width, height } = stage.current!.getBoundingClientRect();
      const ring = fitRing(left, top, width, height, matchMedia(UPRIGHT).matches);
      const room = { left: left + EDGE, top: Math.max(top, HEADER), right: right - EDGE, bottom: bottom - EDGE };
      scene?.resize(innerWidth, innerHeight, ring, room);
      setLength(lengthOf(ring));
      pin({ "--ring-x": ring.x, "--ring-y": ring.y, "--ring-w": ring.rx, "--ring-h": ring.ry });
      pinColumn();
    };
    const sync = () => scene?.sync(swarm.state);
    fit();
    sync();
    scene?.start();
    const size = new ResizeObserver(fit);
    size.observe(stage.current!);
    addEventListener("resize", fit);
    // The graphics chip can drop a page at any time. A new canvas is a new start.
    const restart = () => setStarts((n) => n + 1);
    element.addEventListener("webglcontextlost", restart);
    const stops = [swarm.watch(sync), swarm.watchFlashes((flash) => scene?.flash(flash))];
    return () => {
      scene?.stop();
      sky.scene = null;
      size.disconnect();
      removeEventListener("resize", fit);
      element.removeEventListener("webglcontextlost", restart);
      for (const stop of stops) stop();
    };
  }, [swarm, still, starts]);

  const { view } = target;
  const what = view === "sky" ? `${target.calm} ${target.wide}` : view === "star" ? target.id : target.found.id;
  useEffect(() => {
    sky.scene?.look(target, looked.current === starts ? TRIP[view] : 0);
    looked.current = starts;
    pinColumn();
    // `target` is a new object more often than there is something new to look at.
  }, [view, what, starts, still]);

  return (
    <>
      <canvas
        key={starts}
        ref={canvas}
        className="sw-canvas"
        aria-hidden="true"
        hidden={flat}
        onClick={() => onSelect(null)}
      />
      <div className="sw-shade" />
      <div ref={stage} className="sw-stage" />
      {!flat && <Pole />}
      <Stars flat={flat} length={length} actors={actors} onSelect={onSelect} />
    </>
  );
}

/** Null if this browser can't draw the sky. Then the stars are a list. */
function painterFor(canvas: HTMLCanvasElement) {
  try {
    return createPainter(canvas);
  } catch (reason) {
    console.error(reason);
    return null;
  }
}

/** The words at the star in the middle. */
function Pole() {
  const stellar = useSwarm((s) => s.stellar);
  const until = useSwarm((s) => claimInSight(s)?.until);
  if (until)
    return (
      <p className="sw-pole" data-pays>
        Stellar
        <small>
          pays in <Clock until={until} />
        </small>
      </p>
    );
  return (
    <p className="sw-pole">
      Stellar
      <small>
        {stellar === "connected" ? "holds every stake" : stellar === "connecting" ? "connecting" : "can’t be reached"}
      </small>
    </p>
  );
}

/** Tells the styles where things stand in the sky, so that words can be placed around them. */
function pin(places: Record<string, number>) {
  for (const [name, value] of Object.entries(places))
    document.documentElement.style.setProperty(name, `${value.toFixed(1)}px`);
}
function pinColumn() {
  const column = sky.scene?.column();
  if (column) pin({ "--foot-x": column.x, "--foot-y": column.y, "--tall": column.height });
}

function Stars({ flat, length, actors, onSelect }: Omit<Props, "target"> & { flat: boolean; length: number }) {
  const devices = useDevices();
  const order = chain(devices);
  const all = [...order, ...devices.filter((d) => !order.includes(d))];
  const brief = useMedia(SMALL) && !flat;
  const room = flat ? Infinity : length / order.length;
  const shown = room < ROOM.name ? "mine" : room < ROOM.all && !brief ? "names" : undefined;
  return (
    <ul
      className="sw-stars"
      data-flat={flat || undefined}
      data-shown={shown}
      data-crowded={(!flat && all.filter(isLens).length > LENSES) || undefined}
      aria-label="The devices that are the AI"
    >
      {all.map((device) => (
        <li key={device.id}>
          <StarButton
            device={device}
            brief={brief}
            quiet={actors !== null && !actors.includes(device.id)}
            onSelect={onSelect}
          />
        </li>
      ))}
    </ul>
  );
}

function StarButton(props: { device: Device; brief: boolean; quiet: boolean; onSelect: (id: string) => void }) {
  const { device, brief, quiet, onSelect } = props;
  const { id, step, job, layers } = device;
  const { state } = useContext(SwarmContext);
  const me = useSwarm((s) => s.me);
  const name = nameOnStar(id, me);
  const works = job === "run" && step === "ready";
  const staked = useSwarm((s) => works && !brief && s.devices.some((d) => d.id === id && d.stake > 0));
  return (
    <button
      ref={(element) => {
        if (element) labels.set(id, element);
        return () => void labels.delete(id);
      }}
      className="sw-star"
      data-step={step}
      data-joining={isJoining(device) || undefined}
      data-job={isLens(device) ? "check" : job}
      data-quiet={quiet || undefined}
      data-mine={me === id || undefined}
      aria-label={`${name}, ${works && layers ? layersOf(layers) : isJoining(device) ? "joining" : doing(state, device)}`}
      onClick={() => onSelect(id)}
    >
      <span className="sw-star-label">
        <b>{name}</b>
        <small>
          <Live
            read={(s) => {
              const now = { ...device, ...s.devices.find((d) => d.id === id), step };
              if (brief) return doingBriefly(now);
              if (!works) return doing(s, now);
              return now.earned && !now.hasCard ? usdc(now.earned) : kindOf(now);
            }}
          />
        </small>
        {staked && (
          <small className="sw-stake">
            <Live read={(s) => usdc(s.devices.find((d) => d.id === id)?.stake ?? 0)} />
          </small>
        )}
      </span>
    </button>
  );
}
