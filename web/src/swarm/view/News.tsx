import { useSyncExternalStore } from "react";
import { chain, type Claim, type State } from "../state";
import { isCalled } from "./calls";
import { dareIn, isOver, money } from "./dares";
import { Live } from "./Live";
import { TimeLeft } from "./TimeLeft";
import { useNews } from "./useNews";
import { useSwarm } from "./useSwarm";
import { count, isAlone, isCalling, isJoining, megabytes, NameIn, waitingFor } from "./words";

interface Props {
  quiet: boolean;
  /** The tale says how much of the AI is here. */
  hasTale: boolean;
  /** What is going to happen, because somebody has chosen a lie. */
  plot: string | null;
}

/** What just happened, on screen and for screen readers. The answer itself is read out when it is done. */
export function News({ quiet, hasTale, plot }: Props) {
  const happened = useNews();
  const news = plot ?? happened;
  const online = useOnline();
  const call = useSwarm((s) => s.catches.find(isCalled));
  const called = useSwarm((s) => (call ? NameIn(s, call.device) : ""));
  const loading = useSwarm((s) => online && !hasTale && isLoading(s));
  const lasting = useSwarm((s) => whatLasts(s, online));
  const [first, more] = lasting?.split("\n") ?? [];
  const answer = useSwarm(whatCameOut);
  return (
    <>
      {!quiet && (news || call || loading || first) && (
        <p className="sw-news" key={news}>
          {news ??
            (call ? (
              <TimeLeft call={call} name={called} />
            ) : loading ? (
              <Live read={onItsWay} />
            ) : (
              <>
                {first} <span className="sw-wide">{more}</span>
              </>
            ))}
        </p>
      )}
      <p className="sr-only" role="status">
        {news ?? lasting}
      </p>
      <p className="sr-only" aria-live="polite">
        {answer}
      </p>
    </>
  );
}

/** The newest answer when it is there, and what it means in a dare. Or why there is none. */
function whatCameOut({ turns }: State): string | null {
  const last = turns.at(-1);
  if (last?.step === "failed") return last.problem;
  if (last?.step !== "done") return null;
  const text = last.words.join("");
  return last.dare === undefined ? text : `${text} ${last.hit ? "It said it!" : "It didn’t say it."}`;
}

/** The AI, or the next one, is not all here yet. A page that came to help only cares about its own device. */
const isLoading = ({ next, invited, devices }: State) =>
  !invited && (next !== null || chain(devices).some(isJoining));

/** How much of it has arrived. */
function onItsWay({ next, model, models, devices }: State): string {
  if (next) {
    const grows = models.some(({ name, size }) => name === next.name && size > (model?.size ?? 0));
    const loaded = `${Math.floor(next.loaded * 100)}%`;
    if (next.stalled) return `The download of a ${grows ? "smarter" : "smaller"} AI waits for a connection: ${loaded}`;
    return `A ${grows ? "smarter" : "smaller"} AI is on its way: ${loaded}`;
  }
  const all = chain(devices);
  const bytes = all.reduce((sum, d) => sum + d.bytes, 0);
  const here = all.reduce((sum, d) => sum + d.bytes * d.loaded, 0);
  const loaded = `${megabytes(here)} of ${megabytes(bytes)}`;
  const stands = all.some((d) => d.step === "stalled") && !all.some((d) => d.step === "downloading");
  if (stands) return `The download waits for a connection: ${loaded}`;
  if (here < bytes) return `The AI is on its way: ${loaded}`;
  return all.some(isJoining) ? "Checking the fingerprint of every number" : "";
}

/** What stays true for a while, and is worth knowing. A phone has only room for the first line. */
function whatLasts(state: State, online: boolean): string | null {
  const { stellar, devices, browser, model, models, invited, lobby, open, unreachable } = state;
  if (!online) return "You are offline, so nobody can join or be paid.\nThe stars that are here keep working.";
  if (!model && models[0]?.missing && (devices.length || browser === "watches"))
    return `The AI needs ${count(models[0].missing, "more device")} to wake up.`;
  if (stellar === "unreachable") return "No connection to Stellar, so nobody is paid now.\nThe AI still works.";
  const claim = aboutClaim(state);
  if (claim) return claim;
  if (browser === "watches") return "This browser can’t run a slice.\nYou can still ask and watch.";
  if (invited || waitingFor(state)) return null;
  const coming = devices.filter(isJoining).length;
  if (coming) return `${count(coming, "device")} ${coming === 1 ? "is" : "are"} joining.`;
  if (open && unreachable && isAlone(state)) return unreachable;
  if (isCalling(state))
    return lobby?.devices ? "Calling the stars out there." : "Nobody is waiting right now.\nWhoever comes can help here.";
  if (chain(devices).length === 1) return "Only one star so far.\nWith a second one, they check each other.";
  return null;
}

/** Somebody else wants a prize. The strongest thing to say is what this page found out itself. */
function aboutClaim(state: State): string | null {
  // How a new one was found to be wrong is a story of its own.
  const isOld = (claim: Claim) => claim.step === "wrong" && !claim.objection;
  const claim = state.claims.filter((c) => !c.mine && c.step !== "sealing" && (!isOver(c) || isOld(c))).at(-1);
  const dare = claim && dareIn(state, claim.dare);
  if (!dare) return null;
  if (isOld(claim)) return `Somebody claimed ${money(dare.prize)}, and it was wrong.`;
  const me = state.me ? NameIn(state, state.me) : "This page";
  if (claim.checked === "right" || claim.checked === "wrong")
    return `${me} checked a claim for ${money(dare.prize)}:\u00a0${claim.checked}.\nIt worked out the whole answer again.`;
  // Nobody has read what strangers wrote, so the page doesn't repeat it.
  const why = dare.by === "stranger" ? "" : `They say that the AI said “${dare.goal}”.`;
  return `Somebody claims ${money(dare.prize)}.\n${why} ${claim.checked ? `${me} works it out again.` : ""}`;
}

function useOnline(): boolean {
  return useSyncExternalStore(
    (listener) => {
      addEventListener("online", listener);
      addEventListener("offline", listener);
      return () => {
        removeEventListener("online", listener);
        removeEventListener("offline", listener);
      };
    },
    () => navigator.onLine,
  );
}
