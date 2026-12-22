import { useEffect, useState } from "react";

const MINUTE = 60_000;

/** Milliseconds until `until`. Ticks once a minute, then every second for the last two minutes. */
export function useTimeLeft(until: number | null) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (until === null) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const at = Date.now();
      setNow(at);
      const left = until - at;
      if (left <= 0) return;
      timer = setTimeout(tick, (left % (left > 2 * MINUTE ? MINUTE : 1_000)) + 15);
    };
    tick();
    return () => clearTimeout(timer);
  }, [until]);
  return until === null ? 0 : Math.max(0, until - now);
}

/** "19 min left", then "1:45 left". */
export function timeLeft(ms: number) {
  if (ms > 2 * MINUTE) return `${Math.ceil(ms / MINUTE)} min left`;
  const seconds = Math.ceil(ms / 1_000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")} left`;
}

/** A link can hold any whole number, and most of them are not dates. */
function format(at: number, options: Intl.DateTimeFormatOptions) {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "an unknown time" : date.toLocaleString("en-US", options);
}
export const clock = (at: number) => format(at, { hour: "numeric", minute: "2-digit" });
export const day = (at: number) =>
  format(at, { day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit" });
