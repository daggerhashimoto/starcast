/** Weekly epochs: ISO 8601 weeks, Monday 00:00:00 to Sunday 23:59:59 UTC. */

import { ValidationError } from "./json.js";

const DAY_SEC = 86_400;
export const EPOCH_SEC = 7 * DAY_SEC;
/** 1970-01-05, the first Monday of Unix time. */
const FIRST_MONDAY_UNIX = 4 * DAY_SEC;

export interface Epoch {
  /** `YYYY-Www`, such as `2026-W52`. */
  id: string;
  startUnix: number;
  /** The last second that belongs to the epoch. */
  endUnix: number;
}

export function epochAt(unix: number): Epoch {
  const weeks = Math.floor((unix - FIRST_MONDAY_UNIX) / EPOCH_SEC);
  const startUnix = FIRST_MONDAY_UNIX + weeks * EPOCH_SEC;
  // A week belongs to the year that its Thursday is in, which is not always the year of its Monday.
  const thursdayUnix = startUnix + 3 * DAY_SEC;
  const year = new Date(thursdayUnix * 1_000).getUTCFullYear();
  const week = Math.floor((thursdayUnix - Date.UTC(year, 0, 1) / 1_000) / EPOCH_SEC) + 1;
  return {
    id: `${String(year).padStart(4, "0")}-W${String(week).padStart(2, "0")}`,
    startUnix,
    endUnix: startUnix + EPOCH_SEC - 1,
  };
}

/** Throws a `ValidationError` for anything but the ID of a week that exists. */
export function epochById(id: string): Epoch {
  const match = /^(\d{4})-W(\d{2})$/.exec(id);
  if (match) {
    // January 4 is always in week 1.
    const firstWeek = epochAt(Date.UTC(Number(match[1]), 0, 4) / 1_000);
    const epoch = epochAt(firstWeek.startUnix + (Number(match[2]) - 1) * EPOCH_SEC);
    if (epoch.id === id) return epoch;
  }
  throw new ValidationError("An epoch ID is an ISO week, such as 2026-W52");
}
