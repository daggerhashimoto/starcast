import { type KeyboardEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { DirectoryHook, DirectoryOffering, V2ChatHook } from "../hooks/index.js";
import { isTee, scoreOf, type Telemetry } from "./fleet.js";
import { compact, gpuName, gpuSpecs, hardware, number, percent, rate, shorten } from "./format.js";
import { ModelOptic } from "./ModelOptic.js";
import { PriceRibbon } from "./PriceRibbon.js";
import { priceScale } from "./prices.js";
import { Icon, type IconName } from "./StarcastIcon.js";
import { Encryption, Refresh, Spinner } from "./ui.js";

export function matches(item: DirectoryOffering, search: string) {
  const { offering, sellerAddress, sellerPk } = item;
  const text = [offering.service_id, ...offering.aliases, sellerAddress, sellerPk, hardware(item)].join(" ");
  return text.toLowerCase().includes(search.trim().toLowerCase());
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

const groups: { label: string; note: string; icon: IconName; has: (item: DirectoryOffering) => boolean }[] = [
  { label: "TEE + E2EE", note: "Attested hardware", icon: "gem", has: item => item.supportsE2ee && isTee(item) },
  { label: "Verified E2EE", note: "Only the GPU reads it", icon: "guard", has: item => item.supportsE2ee && !isTee(item) },
  { label: "Plaintext", note: "Readable on the way", icon: "exposed", has: item => !item.supportsE2ee },
];

type Order = "Price" | "Speed" | "Score";
/** Lowest first. */
const ranks: Record<Order, (item: DirectoryOffering, telemetry: Telemetry) => number> = {
  Price: item => item.offering.pricing_nusd.output,
  Speed: item => -(item.tokensPerSec ?? 0),
  Score: (item, telemetry) => -(scoreOf(item, telemetry.get(item.id)) ?? 0),
};

interface ModelPickerProps {
  chat: V2ChatHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
}

export function ModelPicker({ chat, directory, telemetry }: ModelPickerProps) {
  const model = chat.selectedOffering;
  const [open, setOpen] = useState(false);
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
  return (
    <div ref={picker} className="model-picker" onKeyDown={e => { if (open && e.key === "Escape") close(); }}>
      <button type="button" className="model-toggle" ref={trigger} aria-expanded={open} aria-haspopup="dialog"
        title="Choose model" onClick={() => setOpen(!open)}>
        <Icon name="model" size={19} />
        <span className="truncate">{model?.offering.service_id ?? (directory.loading ? "Checking models…" : "Choose model")}</span>
        {model && <span className="toggle-hardware">{gpuName(model)}</span>}
        {model && (model.isReachable ? <span className="dot live" /> : <span className="badge warning">Unreachable</span>)}
        <Icon name="down" size={14} className="caret" />
      </button>
      {open && <ModelMenu chat={chat} directory={directory} telemetry={telemetry} close={close} />}
    </div>
  );
}

function ModelMenu({ chat, directory, telemetry, close }: ModelPickerProps & { close: () => void }) {
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState<Order>("Price");
  const list = useRef<HTMLDivElement>(null);
  const { offerings } = directory;
  const scale = useMemo(() => priceScale(offerings.map(({ offering }) => offering.pricing_nusd.output)), [offerings]);
  const rank = ranks[order];
  const found = offerings.filter(item => matches(item, query)).sort((a, b) => rank(a, telemetry) - rank(b, telemetry));

  const rows = () => [...list.current!.querySelectorAll<HTMLButtonElement>(".sc-pick:enabled")];
  useEffect(() => {
    // From here the arrow keys move right away. The search field would open the keyboard on a phone.
    const choices = rows();
    (choices.find(row => row.getAttribute("aria-pressed") === "true") ?? choices[0])?.focus({ preventScroll: true });
  }, []);
  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const typing = event.target instanceof HTMLInputElement;
    if (typing && (event.key === "Home" || event.key === "End" || event.nativeEvent.isComposing)) return;
    const choices = rows();
    const at = choices.indexOf(document.activeElement as HTMLButtonElement);
    const next = {
      ArrowDown: at === choices.length - 1 ? 0 : at + 1,
      ArrowUp: at <= 0 ? choices.length - 1 : at - 1,
      Home: 0,
      End: choices.length - 1,
      ...(typing && { Enter: 0 }),
    }[event.key];
    if (next === undefined || !choices[next]) return;
    event.preventDefault();
    if (event.key === "Enter") choices[next].click();
    else choices[next].focus();
  }

  return (
    <div className="sc-model-menu" role="dialog" aria-label="Choose model" onKeyDown={onKeyDown}>
      <ModelOptic />
      <div className="menu-head">
        <h2>Choose a model</h2>
        <Refresh loading={directory.loading} refresh={directory.refresh} />
      </div>
      <div className="menu-tools">
        <label className="input-shell">
          <Icon name="search" size={16} />
          <input type="search" value={query} placeholder="Search models or sellers" aria-label="Search models"
            onChange={e => setQuery(e.target.value)} />
        </label>
        <div className="segmented" role="group" aria-label="Sort by">
          {(Object.keys(ranks) as Order[]).map(name => (
            <button type="button" key={name} aria-pressed={order === name} onClick={() => setOrder(name)}>{name}</button>
          ))}
        </div>
      </div>
      {chat.messages.length > 0 && <p className="menu-handoff">The next seller will receive this chat’s earlier messages.</p>}
      <div className="menu-list" ref={list}>
        {groups.map(({ label, note, icon, has }) => {
          const items = found.filter(has);
          return items.length > 0 && (
            <div className="pick-group" role="group" aria-label={label} key={label}>
              <div className="pick-label">
                <span><Icon name={icon} size={15} />{label}</span><small>{note}</small><small className="pick-unit">per 1M tokens</small>
              </div>
              {items.map(item => (
                <Pick key={item.id} item={item} score={scoreOf(item, telemetry.get(item.id))} chosen={chat.selectedOffering?.id === item.id}
                  blocked={chat.requireE2ee && !item.supportsE2ee} choose={() => { chat.selectModel(item.id); close(); }}
                  ribbon={<PriceRibbon nusd={item.offering.pricing_nusd.output} scale={scale} />} />
              ))}
            </div>
          );
        })}
        {found.length === 0 && (
          <p className="menu-note">{directory.loading ? <><Spinner />Checking signed listings…</> :
            query ? "No matches. Try another model or seller." : directory.error ?? "No verified models listed right now."}</p>
        )}
      </div>
      <a className="menu-compare" href="#models" onClick={close}>
        <Icon name="tune" size={16} />Compare all models<Icon name="launch" size={14} />
      </a>
    </div>
  );
}

function Pick({ item, score, chosen, blocked, choose, ribbon }: {
  item: DirectoryOffering; score: number | null; chosen: boolean; blocked: boolean; choose: () => void; ribbon: ReactNode;
}) {
  const { offering, isReachable } = item;
  const pricing = offering.pricing_nusd;
  return (
    <button type="button" className="sc-pick" onClick={choose} aria-pressed={chosen} disabled={!isReachable}>
      <span className="pick-mark">{chosen && <Icon name="check" size={15} />}</span>
      <strong className="pick-name">{offering.service_id}</strong>
      <span className="pick-price">{rate(pricing.output)}<small> out</small></span>
      <span className="pick-facts">
        <span className="pick-gpu">{gpuName(item)}</span><span>{gpuSpecs(item)}</span>
      </span>
      <span className="pick-input">{rate(pricing.input)}<small> in</small></span>
      <span className="pick-facts">
        <span title="Secret Shopper score"><Icon name="proof" size={13} /><b>{percent(score)}</b></span>
        <span><b>{number(item.tokensPerSec)}</b> tok/s</span>
        <span><b>{compact(offering.context_length)}</b> context</span>
      </span>
      <span className="pick-seller mono"><span className={`dot ${isReachable ? "live" : "off"}`} />
        <span>{shorten(item.sellerAddress, 5, 4)}</span></span>
      <span className="pick-badges">
        <Encryption active={item.supportsE2ee} /><Capabilities item={item} />
        {!isReachable && <span className="badge warning">Unreachable: this browser can’t call the seller directly</span>}
        {blocked && <span className="badge warning">Blocked while encryption is required</span>}
      </span>
      {ribbon}
    </button>
  );
}
