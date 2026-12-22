import { useCallback, useLayoutEffect, useRef, useState } from "react";

/** What a chat remembers while you look at another page. */
export interface Kept {
  draft: string;
  modelId: string;
  limit: number;
  /** "New chat" hides everything up to and including this reply. */
  since: string | null;
}
const kept = new Map<string, Kept>();

export function useKept(key: string, modelId: string) {
  const [value, setValue] = useState<Kept>(
    () => kept.get(key) ?? { draft: "", modelId, limit: 4_096, since: null },
  );
  const keep = useCallback(
    (patch: Partial<Kept>) =>
      setValue((now) => {
        const next = { ...now, ...patch };
        kept.set(key, next);
        return next;
      }),
    [key],
  );
  return [value, keep] as const;
}

/** A function that never changes identity but always runs the latest version. */
export function useStable<A extends unknown[], R>(fn: (...args: A) => R) {
  const latest = useRef(fn);
  useLayoutEffect(() => {
    latest.current = fn;
  });
  return useCallback((...args: A) => latest.current(...args), []);
}
