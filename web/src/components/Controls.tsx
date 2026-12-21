import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { stellarExpertTxUrl, truncateId } from "../config/contracts";
import { Icon, Star, type IconName } from "./Icon";
import { useBackLayer } from "./chat/useBackLayer";

// In a wide conversation the inspector shares the viewport with the chat.
// Payment confirmations always use a native modal, including on desktop.
export const InlinePanels = createContext(false);

const CloseSheet = createContext<() => void>(() => {});

export function DismissButton({ onClick, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) {
  const close = useContext(CloseSheet);
  return (
    <button
      type="button"
      {...props}
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) close();
      }}
    />
  );
}

// React removes the old dialog and shows the next one during the same commit.
// Remember only its placement and dimensions, never the actual form contents.
interface SheetFrame {
  id: string;
  layout: "bottom" | "center" | "side" | "inline" | "drawer";
  width: number;
  height: number;
}
let outgoing: SheetFrame | undefined;

function rememberSheet(el: HTMLDialogElement, id: string, layout: SheetFrame["layout"]) {
  if (!el.open || el.classList.contains("is-closing")) return;
  const { width, height } = el.getBoundingClientRect();
  const frame = { id, layout, width, height };
  outgoing = frame;
  queueMicrotask(() => {
    if (frame === outgoing) outgoing = undefined;
  });
}

export function Sheet({
  title,
  children,
  onClose,
  icon,
  compact = false,
  drawer = false,
  className = "",
  backLabel,
  retiring = false,
  nested = false,
}: {
  title: string;
  children: ReactNode;
  onClose: () => void;
  icon?: IconName;
  compact?: boolean;
  drawer?: boolean;
  className?: string;
  backLabel?: string;
  retiring?: boolean;
  nested?: boolean;
}) {
  const inline = useContext(InlinePanels) && !compact && !drawer;
  const id = useId();
  const ref = useRef<HTMLDialogElement>(null);
  const dragStart = useRef<number | null>(null);
  const dragVelocity = useRef({ y: 0, time: 0, speed: 0 });
  const rebound = useRef<Animation | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const sidePanel = !compact && el.closest(".is-chat");
    const bottom = matchMedia(sidePanel ? "(width < 700px)" : "(max-width: 900px)").matches;
    const layout = drawer
      ? "drawer"
      : inline
        ? "inline"
        : bottom
          ? "bottom"
          : compact
            ? "center"
            : "side";
    const from = outgoing?.id !== id ? outgoing : undefined;
    const replace = from && !inline && from.layout === layout;
    if (from && !inline) el.classList.add("is-replacing");
    if (replace) el.classList.add("is-reshaping");
    if (inline) el.show();
    else el.showModal();
    if (
      replace &&
      layout !== "side" &&
      el.animate &&
      !matchMedia("(prefers-reduced-motion: reduce)").matches
    ) {
      const { width, height } = el.getBoundingClientRect();
      el.animate(
        [
          { height: from.height + "px", width: from.width + "px" },
          { height: height + "px", width: width + "px" },
        ],
        { duration: 280, easing: "cubic-bezier(.2,.78,.2,1)" },
      );
    }
    const search = matchMedia("(pointer:fine)").matches
      ? el.querySelector<HTMLInputElement>("input[type=search]")
      : null;
    (search ?? el.querySelector("h2"))?.focus({ preventScroll: true });
    return () => {
      rememberSheet(el, id, layout);
      dragStart.current = null;
      rebound.current?.cancel();
      el.style.removeProperty("transform");
      el.close();
      el.inert = false;
      el.classList.remove("is-closing");
    };
  }, [inline, compact, drawer, id]);

  function dismiss() {
    const el = ref.current;
    if (!el || el.classList.contains("is-closing")) return;
    if (nested) {
      onClose();
      return;
    }
    el.inert = true;
    el.classList.add("is-closing");
    const end = () => {
      if (el.open && el.classList.contains("is-closing")) onClose();
    };
    const motion = el.getAnimations?.() ?? [];
    if (!motion.length) end();
    else void Promise.allSettled(motion.map((a) => a.finished)).then(end);
  }
  useBackLayer(!retiring, dismiss, compact ? 4 : 3);

  function finishDrag(distance = 0) {
    const el = ref.current;
    if (!el || dragStart.current === null) return;
    dragStart.current = null;
    const swipe = dragVelocity.current;
    if (
      distance > 48 ||
      (distance > 28 && performance.now() - swipe.time < 90 && swipe.speed > 0.9)
    ) {
      dismiss();
      return;
    }
    const transform = el.style.transform;
    el.style.removeProperty("transform");
    if (transform && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      rebound.current = el.animate([{ transform }, { transform: "none" }], {
        duration: 315,
        easing: "cubic-bezier(.18,1.25,.25,1)",
      });
    }
  }

  useLayoutEffect(() => {
    if (retiring) dismiss();
  }, [retiring]);

  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;

  // A non-modal dialog doesn't get a native cancel event. Let the rest of
  // the transcript stay keyboard-accessible while its details are open.
  useEffect(() => {
    if (!inline) return;
    function onKey(event: KeyboardEvent) {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector("dialog:modal")
      ) {
        event.preventDefault();
        dismissRef.current();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inline]);

  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      data-retiring={retiring || undefined}
      inert={retiring}
      className={`sc-sheet ${drawer ? "sc-drawer" : compact ? "sc-modal" : inline ? "is-inline" : ""} ${className}`}
      onCancel={(e) => {
        e.preventDefault();
        dismiss();
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) dismiss();
      }}
    >
      <div className="sc-sheet-inner">
        <div
          className="sc-handle"
          aria-hidden="true"
          onPointerDown={(e) => {
            if (!e.isPrimary || e.button !== 0) return;
            rebound.current?.cancel();
            dragStart.current = e.clientY;
            dragVelocity.current = { y: e.clientY, time: performance.now(), speed: 0 };
            e.currentTarget.setPointerCapture(e.pointerId);
          }}
          onPointerMove={(e) => {
            if (!e.isPrimary || dragStart.current === null || !ref.current) return;
            const distance = Math.max(0, e.clientY - dragStart.current);
            const last = dragVelocity.current;
            const time = performance.now();
            dragVelocity.current = {
              y: e.clientY,
              time,
              speed: (e.clientY - last.y) / Math.max(1, time - last.time),
            };
            ref.current.style.transform = `translateY(${distance}px)`;
          }}
          onLostPointerCapture={(e) => {
            if (e.isPrimary) finishDrag();
          }}
          onPointerUp={(e) => {
            if (e.isPrimary && dragStart.current !== null)
              finishDrag(e.clientY - dragStart.current);
          }}
        />
        <header>
          <h2 id={id} tabIndex={-1}>
            {drawer && <Star size={24} />}
            {icon && <Icon name={icon} size={21} />}
            {title}
          </h2>
          {backLabel && (
            <button type="button" className="sc-text-action sc-desktop-only" onClick={dismiss}>
              <Icon name="send" className="sc-back" size={15} />
              {backLabel}
            </button>
          )}
          <button
            type="button"
            className={`sc-icon-button${backLabel ? " sc-phone-only" : ""}`}
            aria-label="Close panel"
            onClick={dismiss}
          >
            <Icon name={drawer ? "sidebar" : "close"} />
          </button>
        </header>
        <CloseSheet.Provider value={dismiss}>
          <div className="sc-sheet-body">{children}</div>
        </CloseSheet.Provider>
      </div>
    </dialog>
  );
}

export function PanelLink({
  icon,
  children,
  onClick,
  detail,
  expanded,
}: {
  icon: IconName;
  children: ReactNode;
  onClick: () => void;
  detail?: ReactNode;
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      className="sc-panel-link"
      aria-expanded={expanded}
      aria-haspopup={expanded === undefined ? undefined : "dialog"}
      onClick={onClick}
    >
      <Icon name={icon} size={17} />
      {children}
      <span>{detail}</span>
      <Icon name="down" size={13} className="sc-next" />
    </button>
  );
}

export function CopyButton({
  value,
  label = "Copy",
  showLabel = false,
}: {
  value: string;
  label?: string;
  showLabel?: boolean;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = setTimeout(() => setState("idle"), 2100);
    return () => clearTimeout(timer);
  }, [state]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
    } catch {
      setState("failed");
    }
  }
  const text = state === "idle" ? label : state === "copied" ? "Copied" : "Copy failed";
  return (
    <button
      className={showLabel ? "sc-text-action" : "sc-icon-button"}
      type="button"
      aria-label={text}
      title={text}
      onClick={copy}
    >
      <Icon
        size={16}
        name={state === "copied" ? "check" : state === "failed" ? "attention" : "copy"}
      />
      <span role="status" className={showLabel ? "" : "sr-only"}>
        {text}
      </span>
    </button>
  );
}

export function TxLink({ hash, label }: { hash: string | null; label?: string }) {
  if (!hash) return null;
  return (
    <a
      className="sc-link"
      href={stellarExpertTxUrl(hash)}
      target="_blank"
      rel="noreferrer"
      title={hash}
    >
      {label ?? truncateId(hash, 8, 7)}
      <Icon name="launch" size={14} />
    </a>
  );
}

export function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="sc-fact">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

export function Notice({ children, warning = false }: { children: ReactNode; warning?: boolean }) {
  return (
    <div className={warning ? "sc-note sc-warning" : "sc-note"}>
      <Icon name={warning ? "attention" : "info"} size={17} />
      <div>{children}</div>
    </div>
  );
}
