import { useContext, useEffect, useState } from "react";
import { chain, newest, type State } from "../state";
import { dareIn, hasWon, isClaiming, money } from "./dares";
import { SwarmContext } from "./useSwarm";
import { isJoining, large, NameIn, nameIn, runnerOf, usdc } from "./words";

const SHOWN_FOR = 4500;
const WATCHED = ["devices", "model", "catches", "stellar", "dares", "claims"] as const;

/** The last thing that happened, in one sentence, for a few seconds. */
export function useNews(): string | null {
  const swarm = useContext(SwarmContext);
  const [news, setNews] = useState<string | null>(null);

  useEffect(() => {
    let before = swarm.state;
    const away = new Set<string>();
    return swarm.watch(() => {
      const now = swarm.state;
      if (WATCHED.every((part) => now[part] === before[part])) return;
      for (const { id, step } of now.devices) if (step === "gone") away.add(id);
      const next = whatHappened(before, now, away);
      before = now;
      if (next) setNews(next);
    });
  }, [swarm]);

  useEffect(() => {
    if (!news) return;
    const timer = setTimeout(() => setNews(null), SHOWN_FOR);
    return () => clearTimeout(timer);
  }, [news]);
  return news;
}

function whatHappened(before: State, now: State, away: Set<string>): string | null {
  const last = newest(now);
  for (const device of now.devices) {
    const old = before.devices.find((d) => d.id === device.id);
    if (!old) continue;
    const name = NameIn(now, device.id);
    // A device of this page has only frozen for a moment, and the page brings it back.
    const left = `${name} ${device.here ? "takes a break" : "went dark"}`;
    if (device.step === "gone" && device.layers) {
      const had = runnerOf(before.devices, device.layers[0]);
      const has = runnerOf(now.devices, device.layers[0]);
      if (has && (!had || had.id === device.id)) return `${left}. ${NameIn(now, has.id)} took over.`;
    }
    if (device.step === "gone" && old.step !== "gone")
      return `${left}${last?.step === "writing" ? ` in the middle of word ${last.words.length}` : ""}.`;
    if (device.step === "ready" && isJoining(old)) {
      if (away.delete(device.id)) return `${name} is back.`;
      if (device.id === now.me) continue;
      return `${name} is ${chain(now.devices).includes(device) ? "now part of the AI" : "ready to help"}.`;
    }
  }
  // Whoever did not wait for the end of a story hears about it here.
  for (const { id, judge, device, lost } of now.catches) {
    if (!before.catches.some((old) => old.id === id && old.judge !== judge)) continue;
    const name = NameIn(now, device);
    if (judge === "proven") return `Stellar worked it out. ${name} loses ${usdc(lost)} USDC.`;
    if (judge === "silent") return `${name} stayed silent${lost ? ` and loses ${usdc(lost)} USDC` : ""}.`;
  }
  for (const { id, dare, mine, step } of now.claims) {
    if (!mine || step !== "won" || !before.claims.some((old) => old.id === id && old.step !== "won")) continue;
    return `${money(dareIn(now, dare)!.prize)} is yours.`;
  }
  for (const { id, prize, step } of now.dares ?? []) {
    if (step !== "won" || !before.dares?.some((old) => old.id === id && old.step !== "won")) continue;
    // The prize is gone a moment before a claim of this page knows who has it.
    if (!isClaiming(now, id) && !hasWon(now, id)) return `Somebody just won ${money(prize)}.`;
  }
  if (now.model && before.model && now.model.size !== before.model.size) {
    // It gets smaller when devices have left, and also when a dare is about a smaller one.
    const isSmarter = now.model.size > before.model.size;
    return `${isSmarter ? "The AI just got smarter" : "A smaller AI runs now"}. It has ${large(now.model.size)} numbers${isSmarter ? " now" : ""}.`;
  }
  if (now.stellar === "unreachable" && before.stellar === "connected")
    return `Stellar can’t be reached. ${now.me ? nameIn(now, now.me) : "The AI"} keeps working.`;
  return null;
}
