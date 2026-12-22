import { useEffect, useSyncExternalStore } from "react";

// The ribbon and the header show one budget at a time: the one the current page is about.
let focused: string | null = null;
let release: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
/** Points the ribbon at a budget from an event handler. null hands it back to the page's default. */
export function focusBudget(id: string | null) {
  clearTimeout(release);
  if (focused === id) return;
  focused = id;
  for (const listener of listeners) listener();
}
/** Call from a page to point the ribbon at its budget. Goes back to "chat" when the page closes. */
export function useFocusBudget(id: string | null) {
  useEffect(() => {
    if (!id) return;
    focusBudget(id);
    return () => {
      // The next page may be about to claim it. Without this pause the gauge would swing to Chat
      // and back between two pages.
      clearTimeout(release);
      release = setTimeout(() => {
        if (focused === id) focusBudget(null);
      }, 250);
    };
  }, [id]);
}
export const useFocusedBudget = () => useSyncExternalStore(subscribe, () => focused ?? "chat");
/** null when no page has picked a budget, so a page can have its own default. */
export const usePickedBudget = () => useSyncExternalStore(subscribe, () => focused);
