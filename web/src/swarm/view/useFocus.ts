import { useEffect, useRef } from "react";

/**
 * Moves the focus to an element when it shows up, and back to where it was when it goes away. Whoever is
 * somewhere else by then, for example in the middle of a question, stays there.
 */
export function useFocus<T extends HTMLElement>() {
  const element = useRef<T>(null);
  useEffect(() => {
    const own = element.current;
    const before = document.activeElement as HTMLElement | null;
    own?.focus({ preventScroll: true });
    return () => {
      const now = document.activeElement;
      if (now === document.body || now === own) before?.focus({ preventScroll: true });
    };
  }, []);
  return element;
}
