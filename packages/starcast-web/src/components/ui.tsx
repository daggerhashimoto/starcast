import { type CSSProperties, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, CircleAlert, Copy, LoaderCircle, LockKeyhole, LockKeyholeOpen, RefreshCw, X } from "lucide-react";
import { percent, shorten } from "./format.js";

/** Ends a headline. */
export const Kite = () => <span className="kite" aria-hidden="true" />;

export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 40 40" fill="currentColor" aria-hidden="true">
      <path d="M20 0 24.7 15.3 40 20 24.7 24.7 20 40 15.3 24.7 0 20 15.3 15.3Z" />
      <path d="m6.2 6.2 9.4 5.2-.9 3.3-3.3.9ZM33.8 6.2l-5.2 9.4-3.3-.9-.9-3.3Zm0 27.6-9.4-5.2.9-3.3 3.3-.9ZM6.2 33.8l5.2-9.4 3.3.9.9 3.3Z" />
    </svg>
  );
}

export function Spinner() {
  return <LoaderCircle className="spin" size={16} aria-hidden="true" />;
}

export function CopyButton({ value, label, text = false }: { value: string; label: string; text?: boolean }) {
  const [state, setState] = useState<"Copy" | "Copied" | "Copy failed">("Copy");
  useEffect(() => { setState("Copy"); }, [value]);
  useEffect(() => {
    if (state !== "Copied") return;
    const reset = window.setTimeout(() => setState("Copy"), 2000);
    return () => window.clearTimeout(reset);
  }, [state]);
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setState("Copied");
    } catch {
      setState("Copy failed");
    }
  }
  const Icon = state === "Copied" ? Check : Copy;
  return (
    <>
      <button type="button" className={`copy-btn ${state === "Copied" ? "positive" : ""}`} onClick={copy}
        aria-label={`Copy ${label}`} title={state === "Copied" ? state : `Copy ${label}`}>
        <Icon size={14} />
        <span aria-live="polite" className={text ? "" : "sr-only"}>{state}</span>
      </button>
      {state === "Copy failed" && createPortal(
        <ManualCopy label={label} value={value} onClose={() => setState("Copy")} />, document.body,
      )}
    </>
  );
}

export function useModal() {
  const ref = useRef<HTMLDialogElement>(null);
  // Close while still in the document so the browser can restore focus to the opener.
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return ref;
}

function ManualCopy({ value, label, onClose }: { value: string; label: string; onClose: () => void }) {
  const ref = useModal();
  return (
    <dialog className="manual-copy" ref={ref} aria-label={`Copy ${label} manually`}
      onCancel={event => { event.stopPropagation(); onClose(); }}>
      <h3>Copy {label}</h3>
      <p>Clipboard access is blocked. Use your device’s copy command on the selected text.</p>
      <textarea className="mono" aria-label={label} readOnly value={value} onFocus={event => event.currentTarget.select()} />
      <button type="button" className="btn secondary" onClick={onClose}>Done</button>
    </dialog>
  );
}

export function CopyValue({ value, label, full = false }: { value: string; label: string; full?: boolean }) {
  return (
    <span className="copy-value">
      <span className="mono" title={value}>{full ? value : shorten(value)}</span>
      <CopyButton key={value} value={value} label={label} />
    </span>
  );
}

export function Encryption({ active }: { active: boolean }) {
  return active ? (
    <span className="badge secure" title="End-to-end encrypted"><LockKeyhole size={12} />E2EE</span>
  ) : (
    <span className="badge warning"><LockKeyholeOpen size={12} />Plaintext</span>
  );
}

export function Toggle({ checked, label, onChange }: { checked: boolean; label: string; onChange: (value: boolean) => void }) {
  return (
    <button type="button" role="switch" className="toggle" aria-label={label} aria-checked={checked}
      onClick={() => onChange(!checked)}>
      <span aria-hidden="true" />
    </button>
  );
}

export function Refresh({ loading, refresh, label = "Refresh" }: {
  loading: boolean; refresh: () => Promise<void>; label?: string;
}) {
  return (
    <button type="button" className="btn secondary compact" disabled={loading} onClick={() => void refresh()}>
      <RefreshCw size={14} className={loading ? "spin" : ""} />{label}
    </button>
  );
}

export function Notice({ children, tone = "error" }: { children: ReactNode; tone?: "error" | "info" | "warning" }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`notice ${tone}`}>
      <CircleAlert size={16} /><div>{children}</div>
    </div>
  );
}

/** `share` is 0 to 1. The number stands next to it in words, so this is only for the eye. */
export function Bar({ share, tone = "" }: { share: number; tone?: "" | "amber" | "hatched" }) {
  return (
    <span className={`bar ${tone}`} aria-hidden="true">
      <span style={{ width: `${Math.min(100, Math.max(0, share * 100))}%` }} />
    </span>
  );
}

const gaugeTicks = Array.from({ length: 41 }, (_, i) => {
  const angle = ((135 + i * 6.75) * Math.PI) / 180;
  const [x, y] = [Math.cos(angle), Math.sin(angle)];
  const inner = i % 10 ? 43.5 : 41;
  return `M${(x * inner).toFixed(2)} ${(y * inner).toFixed(2)}L${(x * 46).toFixed(2)} ${(y * 46).toFixed(2)}`;
}).join("");

/** A dial over three quarters of a circle, from 0 to 1. */
export function Gauge({ value, label, size = 104 }: { value: number | null | undefined; label: string; size?: number }) {
  const circle = { r: 35, fill: "none", strokeWidth: 4, pathLength: 100, transform: "rotate(135)" };
  const share = Math.min(1, Math.max(0, value ?? 0));
  return (
    <svg className="gauge" width={size} height={size} viewBox="-50 -50 100 100" role="img" data-low={value != null && value < 0.8}
      aria-label={`${label}: ${value == null ? "not measured" : percent(value)}`}>
      <path className="ticks" d={gaugeTicks} strokeWidth=".8" />
      <circle className="track" {...circle} strokeDasharray="75 100" />
      <circle className="value" {...circle} strokeDasharray="75 100" strokeDashoffset={75 * (1 - share)}
        opacity={value == null ? 0 : 1} />
      <text y="9" fontSize="27">{value == null ? "—" : Math.round(value * 100)}</text>
    </svg>
  );
}

export function Slider({ label, value, max, display, onChange, step = 1 }: {
  label: string; value: number; max: number; display: string; step?: number; onChange: (value: number) => void;
}) {
  return (
    <label className="slider">
      <span className="between"><span>{label}</span><output className="mono">{display}</output></span>
      <input type="range" min={0} max={max} step={step} value={value} aria-label={label} aria-valuetext={display}
        style={{ "--fill": `${(value / max) * 100}%` } as CSSProperties}
        onChange={event => onChange(Number(event.target.value))} />
    </label>
  );
}

export function Drawer({ title, onClose, children, side = "right" }: {
  title: string; onClose: () => void; children: ReactNode; side?: "left" | "right";
}) {
  const ref = useModal();
  const titleId = useId();
  return (
    <dialog ref={ref} className={`drawer from-${side}`} aria-labelledby={titleId}
      onCancel={onClose} onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="drawer-body">
        <header className="drawer-head">
          <h2 id={titleId}>{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close drawer" onClick={onClose}><X size={19} /></button>
        </header>
        <div className="drawer-scroll">{children}</div>
      </div>
    </dialog>
  );
}
