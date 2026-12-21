import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ChatController } from "../../lib/useChats";
import type { ReasoningEffort } from "../../types/soroban";
import { Icon } from "../Icon";

interface EffortOption {
  value: ReasoningEffort;
  label: string;
  shortLabel: string;
  meta: string;
}

const EFFORT_OPTIONS: readonly EffortOption[] = [
  { value: "auto", label: "Auto", shortLabel: "Auto", meta: "Model default reasoning depth" },
  { value: "low", label: "Low", shortLabel: "Low", meta: "Fastest · lowest token cost" },
  { value: "medium", label: "Medium", shortLabel: "Med", meta: "Balanced speed and depth" },
  { value: "high", label: "High", shortLabel: "High", meta: "Thorough multi-step reasoning" },
  { value: "max", label: "Max", shortLabel: "Max", meta: "Deepest reasoning · highest cost" },
];

interface Placement {
  left: number;
  width: number;
  openUp: boolean;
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
    const width = Math.min(256, Math.max(224, window.innerWidth - 24));
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const spaceAbove = rect.top - gap - 12;
    const spaceBelow = window.innerHeight - rect.bottom - gap - 12;
    const openUp = spaceAbove >= 260 || spaceAbove >= spaceBelow;
    setPlacement(
      openUp
        ? { left, width, openUp: true, bottom: Math.max(12, window.innerHeight - rect.top + gap) }
        : { left, width, openUp: false, top: rect.bottom + gap },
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
    return () => {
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
            className={`sc-model-dropdown${placement.openUp ? " is-up" : " is-down"}`}
            style={{
              left: placement.left + "px",
              width: placement.width + "px",
              ...(placement.openUp
                ? { bottom: placement.bottom + "px" }
                : { top: placement.top + "px" }),
            }}
          >
            <div className="sc-dropdown-models">
              {EFFORT_OPTIONS.map((opt) => {
                const selected = opt.value === current;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    role="menuitemradio"
                    className="sc-dropdown-item"
                    aria-checked={selected}
                    onClick={() => {
                      chat.change({ reasoningEffort: opt.value });
                      close(true);
                    }}
                  >
                    <span className="sc-dropdown-check" aria-hidden="true">
                      {selected && <Icon name="check" size={14} />}
                    </span>
                    <span className="sc-dropdown-main">
                      <span className="sc-dropdown-title">
                        <strong>{opt.label}</strong>
                      </span>
                      <span className="sc-dropdown-meta">{opt.meta}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>,
          triggerRef.current?.closest(".sc-main") ??
            triggerRef.current?.closest(".sc-app") ??
            document.body,
        )}
    </>
  );
}
