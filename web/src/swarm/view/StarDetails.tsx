import { useContext, useEffect } from "react";
import { Icon } from "../../components/Icon";
import type { Device, Lie } from "../state";
import { EXAMPLES } from "./AskBox";
import { callOf } from "./calls";
import { Figures } from "./Figures";
import { Live } from "./Live";
import { starName } from "./names";
import { TimeLeft } from "./TimeLeft";
import { useEscape } from "./useEscape";
import { useFocus } from "./useFocus";
import { SwarmContext, useDevices, useSwarm } from "./useSwarm";
import {
  capital,
  doing,
  isBusy,
  isJoining,
  isLens,
  layersOf,
  nameIn,
  nameOnStar,
  ownerOf,
  readsTheChat,
  whomItChecks,
} from "./words";

const LIES: { how: Lie; name: string; about: string; plot: string }[] = [
  {
    how: "number",
    name: "Change one number",
    about: "One in thousands, off by one.",
    plot: "is about to change one number",
  },
  { how: "layer", name: "Skip a layer", about: "Less work for the same pay.", plot: "is about to skip a layer" },
  {
    how: "copy",
    name: "Use a cheaper copy",
    about: "Half the size, rougher numbers.",
    plot: "is about to use a cheaper copy",
  },
  {
    how: "silent",
    name: "Lie, then stay silent",
    about: "It shows its work to nobody.",
    plot: "is about to lie and hide it",
  },
];

/** The view needs this many ms to get back to the sky. A lie is caught so fast that nobody would see it. */
const CURTAIN = 1600;

interface Props {
  id: string;
  /** Somebody chose a lie. The text says what is going to happen. */
  onPlot: (text: string) => void;
  onClose: () => void;
}

/** One star up close: whose it is, what it does and earns, and four ways to make it lie. */
export function StarDetails({ id, onPlot, onClose }: Props) {
  const device = useDevices().find((d) => d.id === id);
  const me = useSwarm((s) => s.me);
  const reads = useSwarm((s) => s.devices.some((d) => d.id === id && readsTheChat(s, d)));
  const others = useSwarm((s) => (device ? whomItChecks(s, device) : ""));
  const call = useSwarm((s) => callOf(s, id));
  const who = useSwarm((s) => capital(nameIn(s, id)));
  const name = useFocus<HTMLHeadingElement>();
  useEscape(onClose);
  // A star can go out while somebody looks at it.
  useEffect(() => {
    if (!device) onClose();
  }, [device, onClose]);
  if (!device) return null;
  const canLie = device.canLie && device.step === "ready";
  const isOnItsWay = isJoining(device) || device.step === "waiting";
  return (
    <section className="sw-details" aria-labelledby="sw-details-name">
      <h2 id="sw-details-name" ref={name} tabIndex={-1}>
        {nameOnStar(id, me)}
      </h2>
      {call ? (
        <>
          <p>It got a number wrong and hides its work, so Stellar demands it.</p>
          <p>
            <TimeLeft call={call} name={who} />. If it stays silent, its whole stake is destroyed.
          </p>
        </>
      ) : (
        <>
          <p>{ownerOf(device, me)}</p>
          <p>
            {isOnItsWay ? (
              <Live read={(s) => `${capital(doing(s, s.devices.find((d) => d.id === id) ?? device))}.`} />
            ) : (
              roleOf(device, others)
            )}{" "}
            {device.step === "ready" && reads && "It can read the chat."}
          </p>
          <Figures id={id} />
          {!canLie && <Unchecked device={device} />}
        </>
      )}
      {canLie && (
        <MakeItLie
          device={device}
          onDone={(plot) => {
            onPlot(`${who} ${plot}. Watch.`);
            onClose();
          }}
        />
      )}
      <button className="sc-button sw-back" onClick={onClose}>
        Back to the sky
      </button>
    </section>
  );
}

/** Why nobody can make it lie here: it is somebody else's, nobody would notice, or nobody could judge it. */
function Unchecked({ device: { id, step, job, here } }: { device: Device }) {
  const checkers = useDevices().filter((d) => d.checks.includes(id));
  const stellar = useSwarm((s) => s.stellar);
  if (step !== "ready" || job !== "run") return null;
  if (!here) return <p>Only its owner can make it lie.</p>;
  if (checkers.length === 0)
    return <p>Nobody can check it yet. With one more device you could make it lie, and watch it get caught.</p>;
  if (!checkers.some((d) => d.step === "ready"))
    return <p>{starName(checkers[0].id)} is going to check it. As soon as that is ready, you can make this one lie.</p>;
  if (stellar === "connecting")
    return <p>Its stake is on the way to Stellar. As soon as it is there, you can make this one lie.</p>;
  return stellar === "unreachable" && <p>Stellar can’t be reached, so nobody could judge a lie.</p>;
}

/** What it does. `others` are the ones that it checks. */
function roleOf(device: Device, others: string): string {
  const { job, layers, step, checks } = device;
  if (step === "gone") return "It left.";
  if (step === "caught") return "It lied, so nobody uses it any more.";
  if (isLens(device)) return `It runs the work of ${others} again and compares every number.`;
  if (job === "spare") return "It is ready to take the place of a star that leaves or lies.";
  if (!layers) return "";
  return `It runs ${layersOf(layers)}, one ray for each${checks.length ? `, and checks ${others}` : ""}.`;
}

function MakeItLie({ device, onDone }: { device: Device; onDone: (plot: string) => void }) {
  const swarm = useContext(SwarmContext);
  // Somebody else asks where this page only helps.
  const waits = useSwarm((s) => isBusy(s) || s.invited);
  const lie = (how: Lie, plot: string) => {
    setTimeout(() => {
      swarm.actions?.lie(device.id, how);
      if (!isBusy(swarm.state)) swarm.actions?.ask(EXAMPLES[0]);
    }, CURTAIN);
    onDone(plot);
  };
  return (
    <div className="sw-lies">
      <h3>Make it lie</h3>
      <ul>
        {LIES.map(({ how, name, about, plot }) => (
          <li key={how}>
            <button onClick={() => lie(how, plot)}>
              <b>{name}</b>
              <span>{about}</span>
              <Icon name="onward" size={15} />
            </button>
          </li>
        ))}
      </ul>
      {!waits && <p>It lies while the AI answers “{EXAMPLES[0]}”</p>}
    </div>
  );
}
