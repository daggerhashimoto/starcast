import { useLayoutEffect, useRef, useState, type CSSProperties } from "react";

import type { ChatController } from "../../lib/useChats";

export interface Departure {
  snapshot: ChatController;
  entry: HTMLDivElement;
  scene: CSSProperties;
  glass: DOMRect;
}

export function useChatEntrance(inChat: boolean, chat: ChatController) {
  const [origin, setOrigin] = useState<Departure | null>(null);
  const footer = useRef<HTMLDivElement>(null);
  const departure = inChat && origin?.snapshot.current.id === chat.current.id ? origin : null;

  // The inert outgoing form holds the draft as it looked before the first send.
  // The new conversation owns the stream, focus and all input immediately.
  function depart(entry: HTMLDivElement) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches || !entry.animate) return;
    const home = entry.closest(".sc-home")!;
    const { top, height } = home.getBoundingClientRect();
    const header = getComputedStyle(home).getPropertyValue("--header");
    setOrigin({
      scene: { top, height, "--header": header } as CSSProperties,
      entry,
      snapshot: chat,
      glass: entry.querySelector(".sc-composer > .sc-glass")!.getBoundingClientRect(),
    });
  }

  useLayoutEffect(() => {
    if (!origin) return;
    const box = footer.current?.querySelector<HTMLElement>(".sc-composer");
    const glass = box?.querySelector(":scope > .sc-glass");
    if (!departure || !box || !glass) {
      setOrigin(null);
      return;
    }
    const from = origin.glass;
    const to = glass.getBoundingClientRect();
    // Anchor to the bevel even when warnings sit above either input.
    const oldInset = from.top - origin.entry.getBoundingClientRect().top;
    const newInset = to.top - box.getBoundingClientRect().top;
    const x = from.left - to.left;
    const y = from.top - to.top;
    const sx = from.width / to.width;
    const sy = from.height / to.height;
    // Release the review as the rim lights fall away. No network work waits
    // for the choreography, and resizing can interrupt it at any frame.
    const timing: KeyframeAnimationOptions = {
      delay: 118,
      duration: 510,
      easing: "cubic-bezier(.21,.77,.19,1)",
      fill: "both",
    };
    // Both pieces of glass follow the same rectangle. Only their contents
    // cross-fade, so the mobile button can fold into its compact position.
    const previous = origin.entry.animate(
      [
        { transform: "none" },
        {
          transform: `translate3d(${-x}px, ${-y + oldInset * (1 - 1 / sy)}px, 0) scale(${1 / sx}, ${1 / sy})`,
        },
      ],
      timing,
    );
    const motion = box.animate(
      [
        { transform: `translate3d(${x}px, ${y + newInset * (1 - sy)}px, 0) scale(${sx}, ${sy})` },
        { transform: "none" },
      ],
      timing,
    );
    // The dock changes the width as well as the height. Counter-scale the
    // contents so the type and icons stay in proportion while the rim moves.
    const labels = Array.from(box.querySelectorAll<HTMLElement>(".sc-entry > *, .sc-terms"));
    const labelMotion = labels.map((el) =>
      el.animate(
        Array.from({ length: 7 }, (_, i) => {
          const t = i / 6;
          return { scale: `${1 / (sx + (1 - sx) * t)} ${1 / (sy + (1 - sy) * t)}` };
        }),
        timing,
      ),
    );
    const finish = () => setOrigin(null);
    const reduced = matchMedia("(prefers-reduced-motion: reduce)");
    motion.onfinish = finish;
    motion.oncancel = finish;
    reduced.addEventListener("change", finish);
    window.addEventListener("resize", finish);
    return () => {
      motion.onfinish = motion.oncancel = null;
      motion.cancel();
      previous.cancel();
      labelMotion.forEach((a) => a.cancel());
      reduced.removeEventListener("change", finish);
      window.removeEventListener("resize", finish);
    };
  }, [origin, departure]);

  return { inChat, depart, departure, footer };
}
