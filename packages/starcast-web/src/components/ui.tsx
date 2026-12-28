import { type CSSProperties, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { shorten } from "./format.js";
import { RELAY_LABEL } from "./relayWords.js";
import { Icon } from "./StarcastIcon.js";

export function Spinner() {
  return <Icon name="loading" className="spin" size={16} />;
}

export function SearchField({ label, placeholder, value, onChange, className = "" }: {
  label: string; placeholder?: string; value: string; onChange: (value: string) => void; className?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <div className={`input-shell ${className}`}>
      <Icon name="search" size={16} />
      <input type="search" ref={input} aria-label={label} placeholder={placeholder ?? label} value={value}
        onChange={event => onChange(event.target.value)} />
      {value && (
        <button type="button" className="icon-btn clear-search" aria-label="Clear search"
          onClick={() => { onChange(""); input.current?.focus(); }}><Icon name="close" size={14} /></button>
      )}
    </div>
  );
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
  return (
    <>
      <button type="button" className={`copy-btn ${state === "Copied" ? "positive" : ""}`} onClick={copy}
        aria-label={`Copy ${label}`} title={state === "Copied" ? state : `Copy ${label}`}>
        <Icon name={state === "Copied" ? "check" : "copy"} size={14} />
        <span aria-live="polite" className={text ? "" : "sr-only"} data-state={state}>{state}</span>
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
      <button type="button" className="btn" onClick={onClose}>Done</button>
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
    <span className="badge secure" title="End-to-end encrypted"><Icon name="guard" size={12} />E2EE</span>
  ) : (
    <span className="badge warning"><Icon name="exposed" size={12} />Plaintext</span>
  );
}

/** The same on a reply that has arrived: a lock is enough where all is well, and what is not gets its words. */
export function Seal({ encrypted }: { encrypted: boolean }) {
  return encrypted ? <span className="seal" title="End-to-end encrypted"><Icon name="guard" size={13} label="End-to-end encrypted" /></span> :
    <Encryption active={false} />;
}

/** Never a lock: the relay reads what it is sent. */
export function RelayBadge() {
  return (
    <span className="badge relay" title="Not end-to-end encrypted: Starcast’s relay can read these messages">
      <Icon name="relay" size={12} />{RELAY_LABEL}
    </span>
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

export function Refresh({ loading, refresh }: { loading: boolean; refresh: () => Promise<void> }) {
  return (
    <button type="button" className="icon-btn" disabled={loading} aria-label="Refresh" title="Refresh" onClick={() => void refresh()}>
      <Icon name="refresh" size={16} className={loading ? "spin" : ""} />
    </button>
  );
}

export function Notice({ children, tone = "error" }: { children: ReactNode; tone?: "error" | "info" | "warning" }) {
  return (
    <div role={tone === "error" ? "alert" : "status"} className={`notice ${tone}`}>
      <Icon name="attention" size={16} /><div>{children}</div>
    </div>
  );
}

/** Money with quiet leading zeros, so 0.0000126 reads as 126 of something very small. */
export function Money({ value }: { value: string }) {
  const zeros = /^0\.0+/.exec(value)?.[0] ?? "";
  return <>{zeros && <span className="zeros">{zeros}</span>}{value.slice(zeros.length)}</>;
}

/** `share` is 0 to 1. The number stands next to it in words, so this is only for the eye. */
export function Bar({ share, tone = "" }: { share: number; tone?: "" | "neutral" }) {
  return (
    <span className={`bar ${tone}`} aria-hidden="true">
      <span style={{ width: `${Math.min(100, Math.max(0, share * 100))}%` }} />
    </span>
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
          <button type="button" className="icon-btn" aria-label="Close drawer" onClick={onClose}><Icon name="close" size={16} /></button>
        </header>
        <div className="drawer-scroll">{children}</div>
      </div>
    </dialog>
  );
}
