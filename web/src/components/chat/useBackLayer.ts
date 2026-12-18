import { useLayoutEffect, useRef } from "react";

// One same-document history entry protects transient UI. Its state contains
// no route payload, prompts or callbacks. Going forward never replays an action.
const layers = new Map<symbol, { priority: number; dismiss: () => void }>();
let returning = false;
function sync() {
  if (returning) return;
  if (layers.size > 0) {
    if (!history.state?.starcastPanel)
      history.pushState({ ...history.state, starcastPanel: true }, "");
  } else if (history.state?.starcastPanel) {
    returning = true;
    history.back();
  }
}

function pop() {
  if (returning) {
    returning = false;
    sync();
    if (!layers.size) window.removeEventListener("popstate", pop);
    return;
  }
  if (history.state?.starcastPanel) return;
  const top = [...layers.values()].sort((a, b) => a.priority - b.priority).at(-1);
  top?.dismiss();
}

export function useBackLayer(active: boolean, dismiss: () => void, priority = 1) {
  const callback = useRef(dismiss);
  useLayoutEffect(() => {
    callback.current = dismiss;
  });
  useLayoutEffect(() => {
    if (!active) return;
    const key = Symbol();
    layers.set(key, { priority, dismiss: () => callback.current() });
    window.addEventListener("popstate", pop);
    sync();
    return () => {
      layers.delete(key);
      // Replacing one sheet with another should retain its entry and avoid
      // a second trip through history, including during a breakpoint change.
      queueMicrotask(() => {
        if (!layers.size && !returning && !history.state?.starcastPanel)
          window.removeEventListener("popstate", pop);
        sync();
      });
    };
  }, [active, priority]);
}
