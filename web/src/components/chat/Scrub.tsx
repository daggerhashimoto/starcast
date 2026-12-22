import { useRef, type PointerEvent } from "react";

/**
 * Picks one item from a tight row of many, laid over the picture of that row. Hovering previews an
 * item; a press, a drag or the arrow keys keep it. The range input carries the keyboard and screen
 * readers, and the pointer is mapped by hand because the items are narrower than a slider's thumb.
 */
export function Scrub({
  count,
  value,
  start = 0,
  label,
  text,
  left = 0,
  width = 100,
  onHover,
  onPick,
}: {
  count: number;
  value?: number;
  /** Where the keyboard starts when nothing is picked. */
  start?: number;
  label: string;
  /** What a screen reader says for the current item. */
  text: string;
  /** The row's position inside the picture, in percent. */
  left?: number;
  width?: number;
  onHover: (index: number | undefined) => void;
  onPick: (index: number) => void;
}) {
  const range = useRef<HTMLInputElement>(null);
  const at = (e: PointerEvent<HTMLDivElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const index = Math.floor(((e.clientX - box.left) / box.width) * count);
    return Math.max(0, Math.min(count - 1, index));
  };
  return (
    <div
      className="sc-scrub"
      style={{ left: left + "%", width: width + "%" }}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        onPick(at(e));
        range.current?.focus({ preventScroll: true });
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) onPick(at(e));
        if (e.pointerType === "mouse") onHover(at(e));
      }}
      onPointerLeave={() => onHover(undefined)}
    >
      <input
        ref={range}
        type="range"
        min={0}
        max={count - 1}
        value={value ?? start}
        aria-label={label}
        aria-valuetext={text}
        onChange={(e) => {
          onHover(undefined);
          onPick(Number(e.currentTarget.value));
        }}
        onFocus={(e) => {
          if (value == null && e.currentTarget.matches(":focus-visible")) onPick(start);
        }}
      />
    </div>
  );
}
