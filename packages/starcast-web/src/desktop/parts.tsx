/** The small parts that several screens share: tools, popovers, sheets and their keys. */

import {
  type KeyboardEvent, type ReactNode, type RefObject, useEffect, useId, useLayoutEffect, useRef, useState,
} from "react";
import { createPortal } from "react-dom";
import { type Drawing, Ic } from "./icons.js";

export function Tool({ icon, label, hint = "", pressed, onClick }: {
  icon: Drawing; label: string; hint?: string; pressed?: boolean; onClick: () => void;
}) {
  return (
    <button type="button" className="tool" aria-label={label} title={label + hint} aria-pressed={pressed} onClick={onClick}>
      <Ic name={icon} size={17} />
    </button>
  );
}

export function Switch({ label, checked, disabled, onChange }: {
  label: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <button type="button" className="sw" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
      onClick={() => onChange(!checked)} />
  );
}

export function Facts({ rows }: { rows: readonly (readonly [name: string, value: ReactNode] | null | false)[] }) {
  return (
    <dl className="facts">
      {rows.map((row) => row && <div key={row[0]}><dt>{row[0]}</dt><dd className="num">{row[1]}</dd></div>)}
    </dl>
  );
}

/** Up, down, Home and End go through what `rows` finds inside of the element that has this handler. */
export function arrowsThrough(rows: string) {
  return (event: KeyboardEvent<HTMLElement>) => {
    const steps: Record<string, (at: number, last: number) => number> = {
      ArrowDown: (at, last) => (at === last ? 0 : at + 1),
      ArrowUp: (at, last) => (at <= 0 ? last : at - 1),
      Home: () => 0,
      End: (_at, last) => last,
    };
    const step = steps[event.key];
    const isTyping = (event.target as HTMLElement).matches("input, textarea");
    if (!step || event.nativeEvent.isComposing || (isTyping && ["Home", "End"].includes(event.key))) return;
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>(rows)];
    if (all.length === 0) return;
    event.preventDefault();
    all[step(all.indexOf(document.activeElement as HTMLElement), all.length - 1)]!.focus();
  };
}

interface PopoverProps {
  anchor: RefObject<HTMLElement | null>;
  label: string;
  className?: string;
  /** What the arrow keys go through. */
  rows?: string;
  onClose: () => void;
  children: ReactNode;
}

/** Opens above or below its button, takes the focus, and gives it back. A click elsewhere or Escape closes it. */
export function Popover({ anchor, label, className = "", rows = "button:enabled, a", onClose, children }: PopoverProps) {
  const box = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number } | null>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useLayoutEffect(() => {
    const place = () => {
      const opener = anchor.current?.getBoundingClientRect();
      const own = box.current!.getBoundingClientRect();
      if (!opener) return;
      const above = opener.top - own.height - 6;
      setAt({
        left: Math.max(8, Math.min(opener.left, innerWidth - own.width - 8)),
        top: Math.max(8, above > 8 ? above : Math.min(opener.bottom + 4, innerHeight - own.height - 8)),
      });
    };
    place();
    // Its content may come or change later, such as the results of a search.
    const sizes = new ResizeObserver(place);
    sizes.observe(box.current!);
    window.addEventListener("resize", place);
    return () => {
      sizes.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [anchor]);

  useEffect(() => {
    const opener = anchor.current;
    const inside = box.current!;
    (inside.querySelector<HTMLElement>("input, [aria-checked=true]") ?? inside.querySelector<HTMLElement>(rows) ?? inside).focus();
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      // Its own button closes it with the click that follows.
      if (!inside.contains(target) && !opener?.contains(target)) close.current();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      if (inside.contains(document.activeElement) || document.activeElement === document.body) opener?.focus();
    };
    // Only when it opens: `rows` is a constant of each popover.
  }, [anchor]);

  const onKeys = arrowsThrough(rows);
  return createPortal(
    <div ref={box} className={`pop ${className}`} role="dialog" aria-label={label} tabIndex={-1}
      // Not `visibility`: something hidden takes no focus.
      style={at ? { left: at.left, top: at.top } : { opacity: 0 }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          onClose();
        } else if (event.key === "Tab") {
          // A popover is short: Tab goes round in it, like the arrows.
          const all = [...box.current!.querySelectorAll<HTMLElement>("input, button:enabled, a")];
          const next = all.indexOf(document.activeElement as HTMLElement) + (event.shiftKey ? -1 : 1);
          event.preventDefault();
          all.at(next % all.length)?.focus();
        } else onKeys(event);
      }}>
      {children}
    </div>,
    document.body,
  );
}

interface SheetProps {
  label: string;
  className?: string;
  /** Escape. Leave it out while the sheet must stay. */
  onClose?: () => void;
  children: ReactNode;
}

/** A sheet over the window. The rest of the window waits until it is closed. */
export function Sheet({ label, className = "", onClose, children }: SheetProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const element = dialog.current!;
    element.showModal();
    // While it is still in the page, so that the focus goes back to where it was.
    return () => element.close();
  }, []);
  return (
    <dialog ref={dialog} className={`sheet ${className}`} aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose?.();
      }}
      onClose={() => {
        // The browser may close it on Escape without asking first.
        if (!dialog.current || dialog.current.open) return;
        if (onClose) onClose();
        else dialog.current.showModal();
      }}>
      {children}
    </dialog>
  );
}

/** A question with one thing to confirm. Return cancels if what it asks about cannot be undone. */
export function Question({ title, text, confirm, isBusy = false, onConfirm, onClose }: {
  title: string; text: string; confirm: string; isBusy?: boolean; onConfirm: () => void; onClose: () => void;
}) {
  const id = useId();
  return (
    <Sheet label={title} className="question" {...(isBusy ? {} : { onClose })}>
      <h2>{title}</h2>
      <p id={id}>{text}</p>
      <div className="answers">
        <button type="button" className="btn big" autoFocus disabled={isBusy} onClick={onClose}>Cancel</button>
        <button type="button" className="btn big red" disabled={isBusy} aria-describedby={id} onClick={onConfirm}>{confirm}</button>
      </div>
    </Sheet>
  );
}

/** A choice that outlives the window. Nothing about chats or money. */
export function usePreference<T extends string>(name: string, options: readonly [T, ...T[]]): [T, (value: T) => void] {
  const key = `starcast.desktop.${name}`;
  const [value, setValue] = useState<T>(() => {
    try {
      const stored = localStorage.getItem(key);
      return options.find((option) => option === stored) ?? options[0];
    } catch {
      return options[0];
    }
  });
  return [value, (next) => {
    setValue(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      // It still holds until the window is closed.
    }
  }];
}
