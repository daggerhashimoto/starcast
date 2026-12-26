import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Cpu, LockKeyhole, Search, ShieldCheck, Zap } from "lucide-react";
import type { DirectoryHook, DirectoryOffering, OfferingTelemetry, V2ChatHook } from "../hooks/index.js";
import { hardware, number, percent, rate, shorten } from "./format.js";
import { Encryption, Refresh, Spinner } from "./ui.js";

export type Telemetry = ReadonlyMap<string, OfferingTelemetry>;

export function matches(item: DirectoryOffering, search: string) {
  const { offering, sellerAddress, sellerPk } = item;
  const text = [offering.service_id, ...offering.aliases, sellerAddress, sellerPk, hardware(item)].join(" ");
  return text.toLowerCase().includes(search.trim().toLowerCase());
}

export function ModelIcon() {
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="m12 2 10 5.2-10 5.2L2 7.2Z" />
      <path d="m2 12 10 5.2L22 12M2 16.8 12 22l10-5.2" />
    </svg>
  );
}

export function ModelPicker({ chat, directory, telemetry }: {
  chat: V2ChatHook; directory: DirectoryHook; telemetry: Telemetry;
}) {
  const model = chat.selectedOffering;
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const picker = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const prices = model?.offering.pricing_nusd;

  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (!picker.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
    };
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  const offerings = directory.offerings.filter(item => matches(item, query));
  return (
    <div ref={picker} className="model-picker" onKeyDown={e => { if (open && e.key === "Escape") close(); }}>
      <button type="button" className="model-toggle" ref={trigger} aria-expanded={open} aria-haspopup="dialog"
        title="Choose model" onClick={() => { setQuery(""); setOpen(!open); }}>
        <ModelIcon />
        <span className="truncate">{model?.offering.service_id ?? (directory.loading ? "Checking models…" : "Choose model")}</span>
        <ChevronDown size={15} className="chev" />
        {model && (!model.isReachable ? <span className="badge warning">Unreachable</span> :
          <Encryption active={model.supportsE2ee} />)}
      </button>
      {model && prices &&
        <span className="model-rate" title="USD per million tokens">
          {rate(prices.input)} in <span>·</span> {rate(prices.output)} out / 1M
        </span>}
      {open && (
        <div className="model-menu" role="dialog" aria-label="Choose model">
          <div className="between">
            <strong>Choose a model</strong>
            <Refresh loading={directory.loading} refresh={directory.refresh} />
          </div>
          {chat.messages.length > 0 && <p className="menu-note">The next seller will receive this chat’s earlier messages.</p>}
          {(directory.offerings.length > 5 || query) && (
            <label className="input-shell">
              <Search size={16} />
              <input type="search" value={query} placeholder="Search models or sellers" aria-label="Search models"
                onChange={e => setQuery(e.target.value)} />
            </label>
          )}
          <div className="model-options">
            {offerings.map(item => {
              const { id, offering, supportsE2ee, isReachable } = item;
              const probe = telemetry.get(id);
              const pricing = offering.pricing_nusd;
              return (
                <button type="button" key={id} onClick={() => { chat.selectModel(id); close(); }}
                  aria-pressed={model?.id === id} disabled={!isReachable}>
                  <span className="option-title">
                    <strong>{offering.service_id}</strong>
                    {model?.id === id && <Check size={15} className="positive" />}
                    <Encryption active={supportsE2ee} />
                    {!isReachable && <span className="badge warning">Unreachable</span>}
                  </span>
                  <span><Cpu size={14} />{hardware(item)} · {shorten(item.sellerAddress, 5, 4)}</span>
                  <span><Zap size={14} />{number(item.tokensPerSec)} tok/s · {number(item.ttftMs)} ms TTFT</span>
                  <span><ShieldCheck size={14} />Score {percent(item.qualityScore ?? probe?.qualityScore)} · {percent(probe?.passRate)} pass</span>
                  <span className="option-rate">{rate(pricing.input)} in · {rate(pricing.output)} out / 1M tokens</span>
                  {!isReachable && <span className="warning">Direct seller blocked by browser policy</span>}
                  {chat.requireE2ee && !supportsE2ee && <span className="warning"><LockKeyhole size={13} />E2EE is required</span>}
                </button>
              );
            })}
            {offerings.length === 0 && (
              <p className="menu-note">{directory.loading ? <><Spinner />Checking signed listings…</> :
                query ? "No matches. Try another model or seller." : directory.error ?? "No verified models listed right now."}</p>
            )}
          </div>
          <a className="text-link" href="#models" onClick={close}>Compare all models</a>
        </div>
      )}
    </div>
  );
}
