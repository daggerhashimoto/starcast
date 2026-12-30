import { type KeyboardEvent, type ReactNode, useEffect, useLayoutEffect, useRef, useState } from "react";

/** From the window's edges and from the button. */
const MARGIN = 12;
const GAP = 8;

interface PopupProps {
  /** Names the menu. */
  label: string;
  className: string;
  /** What the button shows, and what its tooltip says. */
  button: ReactNode;
  buttonClass: string;
  title: string;
  disabled?: boolean;
  /** Use the full viewport if the controls would leave no room for a choice. */
  minimumRoom?: number;
  /** Selects the choices, which the arrow keys, Home and End move through. */
  rows: string;
  children: (close: () => void) => ReactNode;
}

/** A button with a menu above or below it, wherever there is more room. Nothing can clip it: it is in the top layer. */
export function Popup({ label, className, button, buttonClass, title, disabled, minimumRoom = 0, rows, children }: PopupProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const el = menu.current;
    if (!open || !el) return;
    function place() {
      const button = trigger.current!.getBoundingClientRect();
      el!.style.left = `${Math.max(MARGIN, Math.min(button.left, innerWidth - el!.offsetWidth - MARGIN))}px`;
      const above = button.top;
      const below = innerHeight - button.bottom;
      const space = Math.max(above, below) - GAP - MARGIN;
      const overlay = space < minimumRoom;
      el!.toggleAttribute("data-overlay", overlay);
      el!.style.bottom = !overlay && above >= below ? `${innerHeight - button.top + GAP}px` : "auto";
      el!.style.top = overlay ? `${MARGIN}px` : above >= below ? "auto" : `${button.bottom + GAP}px`;
      el!.style.maxHeight = `${overlay ? innerHeight - 2 * MARGIN : space}px`;
    }
    el.showPopover();
    place();
    // Let a keyboard user type straight away. Avoid bringing up the keyboard on touchscreens.
    const all = choices();
    const selected = all.find(row => row.matches('[aria-pressed="true"],[aria-current="page"]'));
    const search = matchMedia("(pointer: fine)").matches && el.querySelector<HTMLInputElement>('input[type="search"]');
    (search || selected || all[0])?.focus({ preventScroll: true });
    selected?.scrollIntoView({ block: "nearest" });
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [open, minimumRoom]);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  const choices = () => [...menu.current!.querySelectorAll<HTMLElement>(rows)];
  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  function onKeyDown(event: KeyboardEvent) {
    if (!open) return;
    if (event.key === "Escape") return close();
    const typing = event.target instanceof HTMLInputElement ? event.target : null;
    // The menu is part of the message form, which Enter in a field would send.
    if (typing && event.key === "Enter") event.preventDefault();
    if (typing && (event.key === "Home" || event.key === "End" || event.nativeEvent.isComposing)) return;
    const all = choices();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    const next = {
      ArrowDown: at === all.length - 1 ? 0 : at + 1,
      ArrowUp: at <= 0 ? all.length - 1 : at - 1,
      Home: 0,
      End: all.length - 1,
      // Without a query, Enter confirms the current model rather than switching sellers.
      ...(typing && { Enter: typing.value ? 0 : Math.max(0, all.findIndex(row => row.ariaPressed === "true")) }),
    }[event.key];
    if (next === undefined || !all[next]) return;
    event.preventDefault();
    if (event.key === "Enter") all[next].click();
    else all[next].focus();
  }
  return (
    <div ref={root} className="popup-root" onKeyDown={onKeyDown}>
      <button type="button" className={buttonClass} ref={trigger} aria-expanded={open} aria-haspopup="dialog"
        title={title} disabled={disabled} onClick={() => setOpen(!open)}>{button}</button>
      {open && (
        // WebKit can focus the nearest focusable ancestor on press. Keep that focus inside
        // the popup so the outside handler does not remove a choice before its click.
        <div ref={menu} popover="manual" className={`popup ${className}`} role="dialog" aria-label={label} tabIndex={-1}>
          {children(close)}
        </div>
      )}
    </div>
  );
}
