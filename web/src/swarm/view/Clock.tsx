import { useEffect, useReducer } from "react";
import { count } from "./words";

/** Draws a component again and again, so that a time in it is never more than a moment old. */
export function useSeconds() {
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    const timer = setInterval(tick, 250);
    return () => clearInterval(timer);
  }, []);
}

/** The time that is left until a moment, in ms since 1970. */
export function Clock({ until }: { until: number }) {
  useSeconds();
  const seconds = Math.max(0, Math.ceil((until - Date.now()) / 1000));
  return (
    <b className="sw-clock">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </b>
  );
}

/** The same for a screen reader, which says it only once. */
export const inWords = (seconds: number) =>
  seconds < 90 ? count(Math.round(seconds), "second") : count(Math.round(seconds / 60), "minute");
