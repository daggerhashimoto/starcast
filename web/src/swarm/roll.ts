/** Who is here, what they do, and which models they can run, in the words of `state.ts`. */
import type { Asker, Brain, Team } from "./asker.ts";
import type { Stage } from "./line.ts";
import type { Member, Seat } from "./member.ts";
import type { KnownModel } from "./models/catalog.ts";
import { missing, slice } from "./plan.ts";
import type { Device, Model } from "./state.ts";

/** A model of the catalog. */
export interface Known extends Brain {
  known: KnownModel;
}

/** A device's place in a line. Whoever leads a slice runs it, and the others run it again to check. */
interface Place {
  stage: Stage;
  seat: Seat;
  lead: Seat;
}

const KINDS = ["phone", "tablet", "laptop"] as const;
/** What another device could probably do: that of a phone. */
const USUAL = { room: 350e6, speed: 4e9, way: 0.015 };
/** More devices than this are not worth a guess. */
const MANY = 33;

/** Whoever has the first place in a slice, or will have it once it has loaded. */
export const leadOf = ({ seats, coming }: Stage): Seat => seats[0] ?? coming[0];

function placesOf(team: Team | null, member: Member): Place[] {
  return (team?.line.stages ?? []).flatMap((stage) => {
    const seat = [...stage.seats, ...stage.coming].find((seat) => seat.member === member);
    return seat ? [{ stage, seat, lead: leadOf(stage) }] : [];
  });
}

/** Size of a slice, and how much of it is there, in bytes. */
function weigh(asker: Asker<Known>, { brain }: Team, { lo, hi, step, loaded, bytes }: Seat) {
  const { parts } = asker.models.find((model) => model.brain === brain)!;
  const size = slice(parts, lo, hi).bytes;
  // A device only loads what it does not have yet, so it may count fewer bytes.
  const share = step === "ready" ? 1 : bytes > 0 ? loaded / bytes : 0;
  return { size, there: share * size };
}

/** `checked` says how many words of the newest answer two devices agree on. The page knows the rest. */
export function describe(asker: Asker<Known>, member: Member, checked: (seat: Seat) => number): Device {
  const { team, next, isSettled } = asker;
  const working = placesOf(team, member);
  // Whoever has no place yet may get one in the line that is being prepared.
  const [from, places] = working.length > 0 ? [team, working] : [next, placesOf(next, member)];
  const led = places.filter(({ seat, lead }) => seat === lead);
  const others = places.filter(({ seat, lead }) => seat !== lead);
  const isIn = from !== null && from === (team ?? next);
  const weights = places.map(({ seat }) => weigh(asker, from!, seat));
  const bytes = weights.reduce((sum, { size }) => sum + size, 0);
  const there = weights.reduce((sum, { there }) => sum + there, 0);
  const isReady = places.some(({ seat }) => seat.step === "ready");
  const loading = there >= bytes ? "verifying" : isStalled(places.map(({ seat }) => seat)) ? "stalled" : "downloading";
  const waiting = isSettled ? "ready" : "connecting";
  const isPaid = from !== null && from.line.terms.session.id > 0n;
  const tally = asker.tally(member);
  return {
    id: member.id,
    kind: KINDS.find((kind) => kind === member.about.kind) ?? "computer",
    here: false,
    job: !isIn ? "spare" : led.length > 0 ? "run" : "check",
    checks: [...new Set(others.map(({ lead }) => lead.member.id))],
    step: places.length === 0 ? waiting : isReady ? "ready" : loading,
    layers: together(led.length > 0 ? led : others),
    bytes,
    loaded: bytes > 0 ? there / bytes : 0,
    words: tally.positions,
    earned: Math.floor(tally.earned / 1000),
    stake: 0,
    checked: led.reduce((most, { seat }) => Math.max(most, checked(seat)), 0),
    // It is only worth showing if somebody is there to notice, and if there is money to lose.
    canLie: member.about.canLie && isPaid && places.some(({ stage }) => stage.seats.length > 1),
  };
}

/** The layers of these places, as far as they follow each other. */
function together(places: Place[]): Device["layers"] {
  if (places.length === 0) return null;
  let { lo, hi } = places[0].stage;
  for (const { stage } of places) if (stage.lo === hi) ({ hi } = stage);
  return [lo, hi];
}

/** A model, and how many more devices it needs. */
export function describeModel(asker: Asker<Known>, { brain, parts }: Asker<Known>["models"][number]): Model {
  const { name, numbers, config } = brain.known;
  const more = missing(parts, asker.hands(brain), USUAL) ?? MANY;
  return { name, size: numbers, layers: config.layers, row: config.d, missing: more };
}

/** How much of a line's model has arrived, from 0 to 1. It can begin once one device has loaded every slice. */
export function progress(asker: Asker<Known>, team: Team): number {
  const first = team.line.stages.flatMap(({ seats, coming }) => {
    const weights = [...seats, ...coming].map((seat) => weigh(asker, team, seat));
    return weights.sort((a, b) => b.there - a.there).slice(0, 1);
  });
  const bytes = first.reduce((sum, { size }) => sum + size, 0);
  return bytes > 0 ? first.reduce((sum, { there }) => sum + there, 0) / bytes : 0;
}

/** Whether one of these downloads has lost the connection. */
export const isStalled = (seats: Seat[]) => seats.some(({ step, stalled }) => step === "loading" && stalled);
