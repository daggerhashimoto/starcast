// A device that got a number wrong and hides its work. The contract calls it, and then it has some time to
// answer on Stellar. Until then its star stays in the sky.

import type { Catch, Claim, Device, State } from "../state";
import { isLost } from "./words";

/** The contract waits for a device to show its work. After a lost connection only `until` says so. */
export const isCalled = ({ judge, until }: Catch) => judge === "calling" || until !== null;

export const callOf = ({ catches }: State, device: string) => catches.find((c) => c.device === device && isCalled(c));

/** A deadline that moves by less than this many ms is still the same one. The contract counts in ledgers. */
const SAME = 4000;
const times = new Map<number, { from: number; until: number }>();

/** The seconds that a device still has, and how many it got. Null as long as nobody knows. */
export function timeLeft({ id, until }: Catch): { left: number; all: number } | null {
  if (until === null) return null;
  const known = times.get(id);
  const from = known && Math.abs(until - known.until) < SAME ? known.from : Date.now();
  times.set(id, { from, until });
  return between(from, until);
}

/** The same for everybody who wants to object to a claim. */
export const timeToObject = ({ from, until }: Claim) => (from !== null && until !== null ? between(from, until) : null);

const between = (from: number, until: number) => ({
  left: Math.max(0, until - Date.now()) / 1000,
  all: (until - from) / 1000,
});

/** All that is left of a device that has gone while the contract waits for it. */
const AWAY: Omit<Device, "id"> = {
  kind: "computer",
  here: false,
  job: "run",
  checks: [],
  step: "caught",
  layers: null,
  bytes: 0,
  loaded: 1,
  words: 0,
  earned: 0,
  stake: 0,
  checked: 0,
  canLie: false,
};

/**
 * Everybody in the picture. Whoever came to help and has left sees nobody any more. A star that the
 * contract calls stays, also when its device is long gone. If it never answers, it goes out.
 */
export function inSight({ devices, catches, invited, me }: State): readonly Device[] {
  if (invited && !me) return [];
  const here = devices.map((device): Device => {
    const last = catches.filter((c) => c.device === device.id).at(-1);
    if (!last || !isLost(device)) return device;
    return { ...device, step: last.judge === "silent" ? "gone" : "caught" };
  });
  const away = catches.filter((c) => isCalled(c) && !devices.some((d) => d.id === c.device));
  return [...here, ...away.map(({ device }) => ({ ...AWAY, id: device }))];
}
