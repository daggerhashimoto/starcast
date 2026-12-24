// How the page says things. Everything a person reads about money, sizes and devices goes through here.

import { chain, newest, type Device, type State, type Units } from "../state";
import { callOf } from "./calls";
import { dareIn } from "./dares";
import { starName } from "./names";

const USDC = 10_000_000;

/** USDC with as many digits as it takes: 0.0000426, 0.0123, 4.20. */
export function usdc(units: Units): string {
  const amount = units / USDC;
  return amount.toFixed(units === 0 || amount >= 1 ? 2 : amount >= 0.01 ? 4 : 7);
}

export function whole(n: number): string {
  return (n < 0 ? "−" : "") + Math.abs(n).toLocaleString("en-US");
}

export function count(n: number, one: string, many = `${one}s`): string {
  return `${whole(n)} ${n === 1 ? one : many}`;
}

/** 260,000, 135 million, 1.1 billion. */
export function large(n: number): string {
  if (n < 1e6) return whole(Math.round(n / 1000) * 1000);
  if (n < 999.5e6) return `${Math.round(n / 1e6)} million`;
  return `${(n / 1e9).toFixed(1).replace(".0", "")} billion`;
}

/** How many times bigger something is: 2.7, 3, 1,400. */
export const times = (n: number) => whole(Number(n.toPrecision(2)));

export function megabytes(bytes: number): string {
  return `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB`;
}

/** "layers 6 to 10", counted from 1 like people do. */
export function layersOf([from, to]: readonly [number, number]): string {
  return to - from === 1 ? `layer ${to}` : `layers ${from + 1} to ${to}`;
}

/** This page's own stars, and what they are. If one lies, a new one takes its place, but it was still yours. */
const own = new Map<string, string>();

/** A device's name in the middle of a sentence. */
export function nameIn({ me, devices }: State, id: string): string {
  if (me) own.set(me, devices.find((d) => d.id === me)?.kind ?? own.get(me) ?? "device");
  return own.has(id) ? `your ${own.get(id)}` : starName(id);
}

/** Its name where there is only room for a word. */
export const nameOnStar = (id: string, me: string | null) => (id === me || own.has(id) ? "You" : starName(id));

/** The same at the start of one. */
export const NameIn = (state: State, id: string) => capital(nameIn(state, id));

/** "3:14 PM" */
export const timeOf = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export const listOf = (names: string[]) => new Intl.ListFormat("en").format(names);

export const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export const kindOf = ({ kind, hasCard }: Device) => (hasCard ? "graphics card" : kind);

/** Whose device it is. */
export function ownerOf(device: Device, me: string | null): string {
  if (device.id === me) return `This ${device.kind}. Others see it as ${starName(device.id)}.`;
  if (!device.here) return `Somebody’s ${kindOf(device)}`;
  return device.hasCard ? "This computer’s graphics card, the fastest star here" : "Runs in this browser too";
}

/** "Vega", "Vega and Altair", "all the others". */
export function whomItChecks(state: State, { id, checks }: Device): string {
  if (checks.length === 0) return "the others";
  const others = chain(state.devices).filter((d) => d.id !== id);
  if (checks.length > 1 && others.every((d) => checks.includes(d.id))) return "all the others";
  return listOf(checks.map((other) => nameIn(state, other)));
}

/** What a device is doing right now. */
export function doing(state: State, device: Device): string {
  switch (device.step) {
    case "waiting":
      return "waiting for somebody";
    case "connecting":
      return isStaking(state, device) ? "getting ready" : "saying hello";
    case "downloading":
      return `downloading ${Math.floor(device.loaded * 100)}%`;
    case "stalled":
      return "waiting for a connection";
    case "verifying":
      return "checking the fingerprint";
    case "gone":
      return "left";
    case "caught":
      return callOf(state, device.id) ? "hides its work" : "caught lying";
    case "ready":
      if (isLens(device)) return `checks ${whomItChecks(state, device)}`;
      if (device.job === "spare") return "standing by";
      return isBusy(state) ? "working" : "ready";
  }
}

/** The same where there is only room for a word: on the stars of a phone. */
export function doingBriefly({ step, loaded }: Device): string {
  if (step === "connecting") return "hello";
  if (step === "downloading") return `${Math.floor(loaded * 100)}%`;
  if (step === "stalled") return "paused";
  return step === "verifying" ? "checking" : "";
}

/** A device that came to help first puts its stake into the contract. */
export const isStaking = ({ invited }: State, { step, stake }: Device) => invited && step === "connecting" && !stake;

/** It has a place and is on its way there. */
export const isJoining = ({ step }: Device) =>
  step === "connecting" || step === "downloading" || step === "stalled" || step === "verifying";

/** The device that runs this layer now. */
export const runnerOf = (devices: readonly Device[], layer: number) =>
  chain(devices).find(({ layers }) => layers![0] <= layer && layer < layers![1]);

export const isLost = ({ step }: Device) => step === "gone" || step === "caught";

/** It has no slice of its own and only runs others' work again. In the sky it is a lens, not a star. */
export const isLens = ({ job, checks }: Device) => job === "check" || (job === "spare" && checks.length > 0);

/** Everybody whose work the AI uses, or uses to check. */
export const workers = ({ devices }: State) =>
  devices.filter((d) => !isLost(d) && (d.job === "run" || isLens(d)));

/**
 * Whether it sees words, and not only numbers. They go in at the first slice and come out of the last
 * one, so whoever runs one of these can read them, also just to check it.
 */
export function readsTheChat({ devices, model }: State, { id, checks }: Device): boolean {
  const order = chain(devices);
  const ends = [order.find((d) => d.layers![0] === 0), order.find((d) => d.layers![1] === model?.layers)];
  return ends.some((end) => end && (end.id === id || checks.includes(end.id)));
}

/** All devices are in this browser. */
export const isAlone = ({ devices }: State) => devices.every((d) => d.here || isLost(d));

/** How many devices of strangers could come here, but may not yet. */
export const waitingFor = ({ lobby, open, invited }: State) => (open || invited ? 0 : (lobby?.devices ?? 0));

export const areWaiting = (n: number) => `${count(n, "device")} ${n === 1 ? "is" : "are"} waiting`;

/** Strangers may come, but nobody has yet. */
export const isCalling = (state: State) => state.open && !state.unreachable && !state.invited && isAlone(state);

export const isBusy = (state: State) => newest(state)?.step === "writing";

/** Nobody runs anybody's work again, so a lie would go unnoticed. */
export function isUnchecked({ devices }: State): boolean {
  const run = chain(devices);
  return run.length > 0 && run.every((d) => d.step === "ready" && !devices.some((o) => o.checks.includes(d.id)));
}

/** Nothing here can answer yet. */
export const isAsleep = ({ model, models }: State) => !models.some(({ name }) => name === model?.name);

/** And nothing ever will without another device. In the first moment, the page only waits for its own ones. */
export const needsHelp = (state: State) =>
  state.devices.length > 0 && isAsleep(state) && !state.next && (state.models[0]?.missing ?? 0) > 0;

/** What a question waits for. A dare can be about another AI than the one that runs now. */
export function waitsFor(state: State): string {
  const { next, model, models, playing } = state;
  const wanted = dareIn(state, playing)?.model;
  if (wanted ? wanted === model?.name : !isAsleep(state)) return "Waking up the stars";
  if (next) return `The AI is still loading. ${howFar(next)}`;
  return needsHelp(state)
    ? `The AI needs ${count(models[0].missing, "more device")} to wake up`
    : "The AI is still loading";
}

/** "38% is here, about 20 seconds left" */
export function howFar({ loaded, stalled, left }: NonNullable<State["next"]>): string {
  const here = `${Math.floor(loaded * 100)}% is here`;
  if (stalled) return `${here}, the rest waits for a connection`;
  if (left === null || left === undefined) return here;
  if (left >= 90) return `${here}, about ${Math.round(left / 60)} minutes left`;
  return `${here}, ${left > 7 ? `about ${Math.round(left / 10) * 10}` : "a few"} seconds left`;
}
