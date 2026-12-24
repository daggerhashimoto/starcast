import { useEffect, useMemo, useState } from "react";
import { Icon } from "../../components/Icon";
import { qrCode } from "../link/qr";
import { chain } from "../state";
import { Live } from "./Live";
import { starName } from "./names";
import { useEscape } from "./useEscape";
import { useFocus } from "./useFocus";
import { useNews } from "./useNews";
import { useActions, useDevices, useModels, useSwarm } from "./useSwarm";
import {
  areWaiting,
  count,
  doing,
  isAlone,
  isJoining,
  isLost,
  large,
  megabytes,
  waitingFor,
  whole,
  workers,
} from "./words";

interface NowProps {
  /** The page came to help, so it knows neither the other devices nor their room. */
  helps: boolean;
  open: boolean;
  onToggle: () => void;
}

/** What runs now, in one line, and the way to make it more. */
export function NowRunning({ helps, open, onToggle }: NowProps) {
  const loading = useSwarm((s) => chain(s.devices).some(isJoining));
  const running = useSwarm((s) => workers(s).filter((d) => loading || d.step === "ready").length);
  const model = useSwarm((s) => s.model?.name);
  const larger = useModels().find((m) => m.missing > 0);
  const waiting = useSwarm((s) => (isAlone(s) ? 0 : waitingFor(s)));
  const room = useSwarm((s) => s.room !== null);
  const run = running === 1 ? (loading ? "is loading" : "runs") : loading ? "are loading" : "run";
  return (
    <div className="sw-now">
      {model && running > 0 && !helps && (
        <p>
          {count(running, "device")} {run} {model}
          {(waiting > 0 || larger) && (
            <small>{waiting ? `${areWaiting(waiting)} out there` : `With ${whole(larger!.missing)} more: ${larger!.name}`}</small>
          )}
        </p>
      )}
      {(room || !helps) && (
        <button className="sc-button" aria-expanded={open} onClick={onToggle}>
          {open ? "Done" : "Add a device"}
          <Icon name={open ? "check" : "plus"} size={13} />
        </button>
      )}
    </div>
  );
}

/** The code stands in the middle of the ring, so that everybody sees the new star being born around it. */
export function Invite({ onClose }: { onClose: () => void }) {
  const room = useSwarm((s) => s.room);
  const waits = useSwarm((s) => !s.room && s.stellar === "unreachable");
  const unreachable = useSwarm((s) => s.unreachable);
  const title = useFocus<HTMLHeadingElement>();
  useEscape(onClose);
  return (
    <main className="sw-main sw-invite">
      <h1 ref={title} tabIndex={-1}>
        Bring in another device
      </h1>
      <p>
        {waits ? (
          "Devices find each other on Stellar, and it can’t be reached right now. The link will be here as soon as it is back."
        ) : (
          <Arrival />
        )}
      </p>
      {unreachable && <p className="sw-problem">{unreachable}</p>}
      {room ? <Link link={room.link} /> : !waits && <p className="sw-waiting">The room is opening</p>}
      <Ahead />
      <Strangers />
      <Ladder />
      {room && <QrCode text={room.code} />}
    </main>
  );
}

/** How to bring in a device and, as soon as one comes, how far it is. */
function Arrival() {
  const news = useNews();
  const coming = useDevices().find((d) => !d.here && isJoining(d));
  if (coming)
    return (
      <>
        {starName(coming.id)} is joining. It is{" "}
        <Live read={(s) => doing(s, s.devices.find((d) => d.id === coming.id) ?? coming)} />.
      </>
    );
  return (
    news ??
    "Point a phone’s camera at the code. The page opens there, and the phone becomes a star that gets paid for every word. No app and no account."
  );
}

/** Every phone gets a code of its own, so it changes when one has come in. */
function QrCode({ text }: { text: string | null }) {
  const actions = useActions();
  const { path, size } = useMemo(() => (text ? qrCode(text) : { path: "", size: 1 }), [text]);
  useEffect(() => {
    actions?.showCode?.(true);
    return () => actions?.showCode?.(false);
  }, [actions]);
  return (
    <svg className="sw-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label="QR code with the link to this room">
      <path key={text} d={path} shapeRendering="crispEdges" />
    </svg>
  );
}

function Link({ link }: { link: string }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    await navigator.clipboard.writeText(link);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };
  return (
    <div className="sw-link">
      <code>{link.replace(/^https?:\/\//, "")}</code>
      <button className="sc-button" onClick={() => void copy()}>
        <Icon name={copied ? "check" : "copy"} size={15} />
        {copied ? "Copied" : "Copy the link"}
      </button>
      {"share" in navigator && (
        <button className="sc-button" onClick={() => void navigator.share({ url: link }).catch(() => {})}>
          Send it
        </button>
      )}
    </div>
  );
}

/** The bigger AI that is loaded already, so that it is here when the next device comes. */
function Ahead() {
  const actions = useActions();
  const model = useSwarm((s) => s.ahead?.model);
  const isHere = useSwarm((s) => s.ahead?.loaded === 1);
  const missing = useSwarm((s) => s.models.find(({ name }) => name === model)?.missing ?? 0);
  if (!model) return null;
  if (isHere)
    return (
      <p className="sw-ahead">
        {model} is here already.{missing > 0 && ` It only needs ${count(missing, "more device")}.`}
      </p>
    );
  return (
    <p className="sw-ahead">
      {model} is already on its way:{" "}
      <Live
        read={({ ahead }) => {
          if (!ahead) return "";
          const loaded = `${megabytes(ahead.bytes * ahead.loaded)} of ${megabytes(ahead.bytes)}`;
          return ahead.isPaused ? `${loaded}, and it goes on after the answer` : loaded;
        }}
      />
      .{" "}
      <button className="sc-link" onClick={() => actions?.loadAhead?.(false)}>
        Stop
      </button>
    </p>
  );
}

/** The other way: devices that wait for anybody who needs them. */
function Strangers() {
  const actions = useActions();
  const open = useSwarm((s) => s.open);
  const waiting = useSwarm((s) => s.lobby?.devices);
  // Whoever is here already stays when Stellar can't be reached, so the switch does too.
  if (!actions?.setOpen || (waiting === undefined && !open)) return null;
  const who = waiting === undefined ? "Nobody else can come right now" : "Nobody is waiting right now";
  return (
    <div className="sw-strangers">
      <h3 id="strangers">Let strangers’ devices help</h3>
      <p>{waiting ? areWaiting(waiting) : who}. They can read what you ask.</p>
      <button
        className="sc-switch"
        role="switch"
        aria-checked={open}
        aria-labelledby="strangers"
        onClick={() => actions.setOpen!(!open)}
      >
        <i />
      </button>
    </div>
  );
}

/** Which AI fits into the devices that are here, and what more of them would unlock. */
function Ladder() {
  const models = useModels();
  const model = useSwarm((s) => s.model?.name);
  const next = useSwarm((s) => s.next?.name);
  const here = useSwarm((s) => s.devices.filter((d) => !isLost(d)).length);
  if (models.length < 2) return null;
  return (
    <section className="sw-ladder">
      <h3>More devices hold a bigger AI</h3>
      <ol>
        {models.map(({ name, size, missing }) => (
          <li key={name} data-now={name === model || undefined}>
            <span>
              <b>{large(size)} numbers</b>
              {name}
            </span>
            <span className="sw-dots" aria-hidden="true">
              {Array.from({ length: here + missing }, (_, i) => (
                <i key={i} data-here={i < here || undefined} />
              ))}
            </span>
            <em>
              {name === model ? (
                "runs now"
              ) : name === next ? (
                <>
                  comes next, <Live read={(s) => (s.next ? `${Math.floor(s.next.loaded * 100)}%` : "")} />
                </>
              ) : missing ? (
                count(missing, "more device")
              ) : (
                "fits too"
              )}
            </em>
          </li>
        ))}
      </ol>
    </section>
  );
}
