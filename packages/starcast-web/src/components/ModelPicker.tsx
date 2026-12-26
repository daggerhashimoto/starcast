import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import type { DirectoryHook, DirectoryOffering, V2ChatHook } from "../hooks/index.js";
import { isTee, scoreOf, type Telemetry } from "./fleet.js";
import { compact, gpuName, gpuSpecs, hardware, number, percent, rate, shorten } from "./format.js";
import { Bar, Encryption, Refresh, Spinner } from "./ui.js";

export function matches(item: DirectoryOffering, search: string) {
  const { offering, sellerAddress, sellerPk } = item;
  const text = [offering.service_id, ...offering.aliases, sellerAddress, sellerPk, hardware(item)].join(" ");
  return text.toLowerCase().includes(search.trim().toLowerCase());
}

export function ModelIcon() {
  return (
    <svg width="19" height="19" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor"
      strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
      <path d="m12 2 10 5.2-10 5.2L2 7.2Z" />
      <path d="m2 12 10 5.2L22 12M2 16.8 12 22l10-5.2" />
    </svg>
  );
}

/** What the signed listing says it can do. Encryption has a badge of its own. */
export function Capabilities({ item }: { item: DirectoryOffering }) {
  const { offering } = item;
  return (
    <>
      {isTee(item) && <span className="badge secure" title="The listing links to an attestation">TEE</span>}
      {offering.supports_reasoning && <span className="badge">Reasoning</span>}
      {offering.supports_tools !== false && <span className="badge">Tools</span>}
    </>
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
        {model && <span className="toggle-hardware">{gpuName(model)}</span>}
        {model && !model.isReachable && <span className="badge warning">Unreachable</span>}
        <ChevronDown size={15} className="chev" />
      </button>
      {open && (
        <div className="model-menu" role="dialog" aria-label="Choose model">
          <div className="between">
            <h2>Choose a model</h2>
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
              const score = scoreOf(item, telemetry.get(id));
              const pricing = offering.pricing_nusd;
              return (
                <button type="button" key={id} onClick={() => { chat.selectModel(id); close(); }}
                  aria-pressed={model?.id === id} disabled={!isReachable}>
                  <span className="option-title">
                    <strong>{offering.service_id}</strong>
                    {model?.id === id && <Check size={15} className="positive" />}
                    <Encryption active={supportsE2ee} />
                  </span>
                  <span className="option-hardware">
                    <span className="gpu-chip">{gpuName(item)}</span><span>{gpuSpecs(item)}</span>
                    <span className="mono">{shorten(item.sellerAddress, 5, 4)}</span>
                  </span>
                  <span className="option-score">
                    <span>Secret Shopper</span><Bar share={score ?? 0} tone={score !== null && score < 0.8 ? "amber" : ""} />
                    <span className="mono">{percent(score)}</span>
                  </span>
                  <span className="option-facts">
                    <span><b>{number(item.tokensPerSec)}</b> tok/s</span>
                    <span><b>{number(item.ttftMs)}</b> ms TTFT</span>
                    <span><b>{compact(offering.context_length)}</b> context</span>
                  </span>
                  <span className="option-facts">
                    <span><b>{rate(pricing.input)}</b> in</span>
                    <span><b>{rate(pricing.output)}</b> out</span>
                    <span><b>{rate(pricing.cache_read)}</b> cached</span>
                    <span>per 1M tokens</span>
                  </span>
                  <span className="option-badges"><Capabilities item={item} />
                    {!isReachable && <span className="badge warning">Unreachable: this browser can’t call the seller directly</span>}
                    {chat.requireE2ee && !supportsE2ee && <span className="badge warning">Blocked while encryption is required</span>}
                  </span>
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
