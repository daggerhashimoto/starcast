import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

/** How far the page is from its end, in pixels. */
const gap = () => document.documentElement.scrollHeight - innerHeight - scrollY;
/** These scroll by themselves, so moving in them says nothing about the page. */
const isElsewhere = (event: Event) =>
  (event.target as Element).closest?.("aside, dialog, pre, textarea, .nx-cost-more");
const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * Keeps the end of the conversation in view while it grows, but only for someone who is already
 * there. Any move up lets go, and coming back to the end takes hold again.
 */
export function useFollow(content: RefObject<HTMLElement | null>, enabled: boolean) {
  const [away, setAway] = useState(false);
  const held = useRef(true);
  const frame = useRef(0);

  const run = useCallback(() => {
    if (frame.current) return;
    const step = () => {
      frame.current = 0;
      const left = gap();
      if (!held.current || left < 1) return;
      scrollBy(0, still() ? left : Math.max(1, left * 0.2));
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }, []);

  useEffect(() => {
    if (!enabled) return;
    // The page scrolls, not a box inside it. Going back in history must not move it.
    const before = history.scrollRestoration;
    history.scrollRestoration = "manual";
    held.current = true;
    const first = requestAnimationFrame(() => scrollTo(0, document.documentElement.scrollHeight));
    let last = scrollY;
    const letGo = () => {
      if (document.documentElement.scrollHeight > innerHeight) held.current = false;
    };
    const onWheel = (event: WheelEvent) => event.deltaY < 0 && !isElsewhere(event) && letGo();
    let finger = 0;
    const onTouch = (event: TouchEvent) => {
      const y = event.touches[0].clientY;
      if (event.type === "touchmove" && y > finger + 4 && !isElsewhere(event)) letGo();
      finger = y;
    };
    const onScroll = () => {
      const up = scrollY < last - 1;
      last = scrollY;
      const left = gap();
      if (up && left > 2) held.current = false;
      else if (!up && left < 24) held.current = true;
      setAway(!held.current && left > 120);
    };
    const observer = new ResizeObserver(() => {
      if (held.current) run();
      else setAway(gap() > 120);
    });
    observer.observe(content.current!);
    // A phone keyboard shortens the window without changing the page.
    const onResize = () => held.current && run();
    addEventListener("resize", onResize);
    addEventListener("scroll", onScroll, { passive: true });
    addEventListener("wheel", onWheel, { passive: true });
    addEventListener("touchstart", onTouch, { passive: true });
    addEventListener("touchmove", onTouch, { passive: true });
    return () => {
      history.scrollRestoration = before;
      cancelAnimationFrame(first);
      cancelAnimationFrame(frame.current);
      frame.current = 0;
      observer.disconnect();
      removeEventListener("resize", onResize);
      removeEventListener("scroll", onScroll);
      removeEventListener("wheel", onWheel);
      removeEventListener("touchstart", onTouch);
      removeEventListener("touchmove", onTouch);
      setAway(false);
    };
  }, [enabled, run, content]);

  const follow = useCallback(() => {
    held.current = true;
    setAway(false);
    run();
  }, [run]);
  return { away, follow };
}

/** iOS lays the keyboard over the page, so lift whatever is stuck to the bottom above it. */
export function useKeyboard(target: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const view = window.visualViewport;
    if (!view) return;
    const update = () => {
      const covered = view.scale > 1.01 ? 0 : innerHeight - view.height - view.offsetTop;
      target.current?.style.setProperty("--keyboard", `${Math.max(0, Math.round(covered))}px`);
    };
    view.addEventListener("resize", update);
    view.addEventListener("scroll", update);
    return () => {
      view.removeEventListener("resize", update);
      view.removeEventListener("scroll", update);
    };
  }, [target]);
}
