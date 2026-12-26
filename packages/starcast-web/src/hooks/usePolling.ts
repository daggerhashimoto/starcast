import { useEffect } from "react";

/** Runs `refresh` now, then every `everyMs` while the page is on show, and when it comes back into view. */
export function usePolling(refresh: () => Promise<void>, everyMs: number): void {
  useEffect(() => {
    let ranAt = 0;
    const run = () => {
      ranAt = Date.now();
      void refresh();
    };
    const runIfDue = () => {
      if (document.visibilityState === "visible" && Date.now() - ranAt >= everyMs * 0.9) run();
    };
    run();
    const timer = setInterval(runIfDue, everyMs);
    document.addEventListener("visibilitychange", runIfDue);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", runIfDue);
    };
  }, [refresh, everyMs]);
}
