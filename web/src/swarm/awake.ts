/**
 * Keeps the screen on until `signal` ends. A phone that goes to sleep drops out of the swarm.
 *
 * Browsers let go of the screen whenever the page is hidden. Safari does not keep it on before the first
 * tap on the page, and `onneed` hears whether that is still to come.
 */
export function stayAwake(signal: AbortSignal, onneed: (needsTap: boolean) => void): void {
  if (!("wakeLock" in navigator)) return;
  let lock: WakeLockSentinel | null = null;
  let isAsking = false;
  const hold = async () => {
    if (isAsking || document.hidden || (lock && !lock.released)) return;
    isAsking = true;
    lock = await navigator.wakeLock.request("screen").catch(() => null);
    isAsking = false;
    if (signal.aborted) return lock?.release();
    // After a tap there is another reason, for example that the battery is low.
    onneed(!lock && navigator.userActivation?.hasBeenActive === false);
  };
  document.addEventListener("visibilitychange", hold, { signal });
  for (const tap of ["pointerup", "keydown"]) addEventListener(tap, hold, { signal });
  signal.addEventListener("abort", () => {
    onneed(false);
    void lock?.release();
  });
  void hold();
}
