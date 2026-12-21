import { useEffect, useSyncExternalStore } from "react";

// The ribbon and the header show one budget at a time: the one the current page is about.
let focused = "chat";
const listeners = new Set<() => void>();
const set = (id: string) => {
  focused = id;
  for (const listener of listeners) listener();
};
/** Call from a page to point the ribbon at its budget. Goes back to "chat" when the page closes. */
export function useFocusBudget(id: string | null) {
  useEffect(() => {
    if (!id) return;
    set(id);
    return () => set("chat");
  }, [id]);
}
export const useFocusedBudget = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    () => focused,
  );
