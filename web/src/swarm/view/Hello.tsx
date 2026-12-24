import { useActions, useSwarm } from "./useSwarm";
import { isLost, needsHelp } from "./words";

/** What this is, for somebody who has never seen it. With `waits`, a link leads to a dare that is not here yet. */
export function Hello({ waits }: { waits: boolean }) {
  const actions = useActions();
  const strangers = useSwarm((s) => s.devices.some((d) => !d.here && d.job === "run" && !isLost(d)));
  const kind = useSwarm((s) => s.devices.find((d) => d.id === s.me)?.kind);
  const isSmall = useSwarm(needsHelp);
  const isAway = useSwarm((s) => s.stellar === "unreachable");
  return (
    <div className="sw-hello">
      <h1>
        This sky
        <br /> is an AI
        <span className="sw-kite" />
      </h1>
      <p>
        {strangers
          ? "Every star is somebody’s phone or laptop. Each one runs a slice of the same AI and gets paid for every word. There is no server."
          : isSmall
            ? `There is no server, and this ${kind ?? "device"} alone is too small for the AI. With others it works: each one takes a slice and gets paid for every word.`
            : "There is no server. The AI runs right here, in this browser. Add a phone or a laptop: each one takes a slice and gets paid for every word."}{" "}
        {actions?.offer && kind && (
          <button className="sc-link" onClick={() => actions.offer!()}>
            Let your {kind} earn, too
          </button>
        )}
      </p>
      {waits &&
        (isAway ? (
          <p className="sw-problem">The dare lies on Stellar, and that can’t be reached right now.</p>
        ) : (
          <p className="sw-waiting">The dare is on its way from Stellar</p>
        ))}
    </div>
  );
}
