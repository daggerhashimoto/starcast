import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatController } from "../../lib/useChats";
import type { ReasoningEffort } from "../../types/soroban";
import { Icon } from "../Icon";
import { listKeys } from "./ModelList";

interface EffortOption {
  value: ReasoningEffort;
  label: string;
  shortLabel: string;
  meta: string;
  /** How far the ribbon reaches. Auto has none, because the model decides. */
  depth?: number;
}

// More thinking takes longer and can add tokens to the bill. How much depends on the model.
const EFFORT_OPTIONS: readonly EffortOption[] = [
  { value: "auto", label: "Auto", shortLabel: "Auto", meta: "The model’s own setting" },
  { value: "low", label: "Low", shortLabel: "Low", meta: "Thinks least, usually fastest", depth: 0.25 },
  { value: "medium", label: "Medium", shortLabel: "Med", meta: "Some thinking first", depth: 0.5 },
  { value: "high", label: "High", shortLabel: "High", meta: "Slower, and can cost more", depth: 0.75 },
  { value: "max", label: "Max", shortLabel: "Max", meta: "Slowest, and can cost the most", depth: 1 },
];

interface Placement {
  left: number;
  width: number;
  openUp: boolean;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

export function EffortDropdown({ chat }: { chat: ChatController }) {
  const [open, setOpen] = useState(false);
  const [placement, setPlacement] = useState<Placement | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  const current: ReasoningEffort = chat.current.settings.reasoningEffort ?? "auto";
  const activeOption = EFFORT_OPTIONS.find((o) => o.value === current) ?? EFFORT_OPTIONS[0];

  const close = useCallback((returnFocus = false) => {
    setOpen(false);
    if (returnFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const updatePlacement = useCallback(() => {
    const el = triggerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const gap = 8;
    const width = Math.min(312, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const spaceAbove = rect.top - gap - 12;
    const spaceBelow = window.innerHeight - rect.bottom - gap - 12;
    const openUp = spaceAbove >= 336 || spaceAbove >= spaceBelow;
    const maxHeight = openUp ? spaceAbove : spaceBelow;
    setPlacement(
      openUp
        ? {
            left,
            width,
            openUp,
            maxHeight,
            bottom: Math.max(12, window.innerHeight - rect.top + gap),
          }
        : { left, width, openUp, maxHeight, top: rect.bottom + gap },
    );
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    updatePlacement();
    window.addEventListener("resize", updatePlacement);
    window.addEventListener("scroll", updatePlacement, true);
    return () => {
      window.removeEventListener("resize", updatePlacement);
      window.removeEventListener("scroll", updatePlacement, true);
    };
  }, [open, updatePlacement]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      close(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close(true);
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    const frame = requestAnimationFrame(() =>
      menuRef.current
        ?.querySelector<HTMLButtonElement>('[aria-checked="true"]')
        ?.focus({ preventScroll: true }),
    );
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, close]);

  if (!chat.supportsEffort) return null;

  const editable = !chat.busy && !chat.current.settlement && !chat.current.expiredRefund;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`sc-effort-trigger${open ? " is-open" : ""}${current !== "auto" ? " is-active" : ""}`}
        aria-label={`Reasoning effort: ${activeOption.label}`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        title={`Reasoning effort: ${activeOption.label}`}
        disabled={!editable}
        onClick={() => setOpen((prev) => !prev)}
      >
        <Icon name="spark" size={15} />
        <span className="sc-desktop-only">
          {current === "auto" ? "Effort" : activeOption.label}
        </span>
        <span className="sc-phone-only">{activeOption.shortLabel}</span>
        <Icon name="down" size={12} className="sc-model-caret" />
      </button>

      {open &&
        placement &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label="Reasoning effort"
            className={`sc-model-dropdown sc-model-menu sc-effort-menu${placement.openUp ? " is-up" : " is-down"}`}
            style={{
              left: placement.left + "px",
              width: placement.width + "px",
              maxHeight: placement.maxHeight + "px",
              ...(placement.openUp
                ? { bottom: placement.bottom + "px" }
                : { top: placement.top + "px" }),
            }}
            onKeyDown={(e) => listKeys(e, menuRef.current, null)}
          >
            <p className="sc-pick-label" role="presentation">
              How long it thinks before it answers
            </p>
            {EFFORT_OPTIONS.map((opt) => {
              const selected = opt.value === current;
              return (
                <button
                  key={opt.value}
                  type="button"
                  role="menuitemradio"
                  className="sc-pick"
                  aria-checked={selected}
                  tabIndex={selected ? 0 : -1}
                  onClick={() => {
                    chat.change({ reasoningEffort: opt.value });
                    close(true);
                  }}
                >
                  <span className="sc-pick-mark" aria-hidden="true">
                    {selected && <Icon name="check" size={14} />}
                  </span>
                  <span className="sc-pick-name">
                    <strong>{opt.label}</strong> <small>{opt.meta}</small>
                  </span>
                  <span className="sc-pick-ribbon" aria-hidden="true">
                    {opt.depth && <i style={{ width: `${opt.depth * 100}%` }} />}
                  </span>
                </button>
              );
            })}
          </div>,
          triggerRef.current?.closest(".sc-main") ??
            triggerRef.current?.closest(".sc-app") ??
            document.body,
        )}
    </>
  );
}
