import { useState } from "react";
import type { DirectoryHook, DirectoryOffering, FreeRelayHook, RelayModel, V2ChatHook } from "../hooks/index.js";
import { isTee, scoreOf, type Telemetry } from "./fleet.js";
import { compact, gpuName, hardware, number, percent, rate, shorten } from "./format.js";
import { Popup } from "./Popup.js";
import { Icon } from "./StarcastIcon.js";
import { RelayAbilities } from "./RelayModels.js";
import { daily, RELAY_LABEL, replyLimit } from "./relayWords.js";
import { Refresh, Spinner, Toggle } from "./ui.js";

export function matches(item: DirectoryOffering, search: string) {
  const { offering, sellerAddress, sellerPk } = item;
  const text = [offering.service_id, ...offering.aliases, sellerAddress, sellerPk, hardware(item)].join(" ");
  return text.toLowerCase().includes(search.trim().toLowerCase());
}

export const relayMatches = (model: RelayModel, search: string) =>
  `${model.name} ${model.model} free relay`.toLowerCase().includes(search.trim().toLowerCase());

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

/** What a chat with encrypted messages says before it goes on with a seller that has no key. */
export const PLAINTEXT_HANDOFF = "This seller is not encrypted. Earlier encrypted messages stay out.";
export const hasEncrypted = ({ messages }: V2ChatHook) => messages.some(({ encrypted }) => encrypted);

const groups: { label: string; note: string; has: (item: DirectoryOffering) => boolean }[] = [
  { label: "TEE + E2EE", note: "Attested hardware", has: item => item.supportsE2ee && isTee(item) },
  { label: "Paid · E2EE", note: "Only the GPU reads it", has: item => item.supportsE2ee && !isTee(item) },
  { label: "Paid · Plaintext", note: "Readable on the way", has: item => !item.supportsE2ee },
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
  relay: FreeRelayHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
}

export function ModelPicker({ chat, relay, directory, telemetry }: ModelPickerProps) {
  const { selectedOffering: model, relayModel } = chat;
  const isLoading = chat.usesRelay ? relay.loading : directory.loading;
  return (
    <Popup label="Choose model" className="sc-model-menu" buttonClass="model-toggle" title="Choose model" rows=".sc-pick:enabled" button={<>
      <Icon name={relayModel ? "relay" : "model"} size={16} className={relayModel ? "warning" : "model-icon"} />
      <span className="truncate">{relayModel?.name ?? model?.offering.service_id ?? (isLoading ? "Checking models…" : "Choose model")}</span>
      {relayModel ? <span className="toggle-hardware">Free</span> : model && <span className="toggle-hardware">{gpuName(model)}</span>}
      {model && !model.isReachable && <span className="badge warning">Unreachable</span>}
      <Icon name="down" size={12} className="caret" />
    </>}>
      {close => <ModelMenu chat={chat} relay={relay} directory={directory} telemetry={telemetry} close={close} />}
    </Popup>
  );
}

function ModelMenu({ chat, relay, directory, telemetry, close }: ModelPickerProps & { close: () => void }) {
  const [query, setQuery] = useState("");
  const [order, setOrder] = useState<Order>("Price");
  const { offerings } = directory;
  const rank = ranks[order];
  const free = relay.models.filter(item => relayMatches(item, query));
  const found = offerings.filter(item => matches(item, query)).sort((a, b) => rank(a, telemetry) - rank(b, telemetry));

  return (
    <>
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
        <Refresh loading={directory.loading || relay.loading} refresh={async () => { await Promise.all([directory.refresh(), relay.refresh()]); }} />
      </div>
      {chat.messages.length > 0 && <p className="menu-handoff">
        The next seller will receive this chat’s earlier messages. Encrypted ones stay out of
        plaintext sellers{relay.models.length > 0 && " and the relay"}.
      </p>}
      <div className="menu-list">
        {groups.map(({ label, note, has }) => {
          const items = found.filter(has);
          return items.length > 0 && (
            <div className="pick-group" role="group" aria-label={label} key={label}>
              <div className="pick-label">
                <strong>{label}</strong><small>{note}</small><small className="pick-unit">per 1M tokens</small>
              </div>
              {items.map(item => (
                <Pick key={item.id} item={item} score={scoreOf(item, telemetry.get(item.id))} chosen={chat.selectedOffering?.id === item.id}
                  blocked={chat.requireE2ee && !item.supportsE2ee} choose={() => { chat.selectModel(item.id); close(); }} />
              ))}
            </div>
          );
        })}
        {free.length > 0 && (
          <div className="pick-group relay-group" role="group" aria-label={RELAY_LABEL}>
            <div className="pick-label">
              <strong className="warning">{RELAY_LABEL}</strong><small>The relay can read it</small>
            </div>
            {free.map(item => (
              <FreePick key={item.id} item={item} relay={relay} chosen={chat.relayModel?.id === item.id}
                choose={() => { chat.selectModel(item.id); close(); }} />
            ))}
            {relay.canCountByWallet && (
              <div className="wallet-count">
                <span><strong>Use my wallet’s free replies</strong><small>More a day. The relay then learns this wallet’s public key.</small></span>
                <Toggle checked={relay.countsByWallet} label="Use my wallet’s free replies" onChange={relay.setCountsByWallet} />
              </div>
            )}
          </div>
        )}
        {found.length + free.length === 0 && (
          <p className="menu-note">{directory.loading ? <><Spinner />Checking signed listings…</> :
            query ? "No matches. Try another model or seller." : directory.error ?? "No verified models listed right now."}</p>
        )}
      </div>
      <a className="menu-compare" href="#models" onClick={close}>
        Compare all models
      </a>
    </>
  );
}

function FreePick({ item, relay, chosen, choose }: { item: RelayModel; relay: FreeRelayHook; chosen: boolean; choose: () => void }) {
  const allowance = relay.allowance(item);
  return (
    <button type="button" className="sc-pick free" onClick={choose} aria-pressed={chosen}>
      <span className="pick-mark">{chosen && <Icon name="check" size={15} />}</span>
      <strong className="pick-name">{item.name}</strong>
      <span className="pick-price">Free</span>
      <span className="pick-facts">
        <span>{daily(allowance)}</span>
        {allowance && <span>{replyLimit(allowance)}</span>}
        <span>{compact(item.contextTokens)} context</span>
      </span>
      <span className="pick-badges"><RelayAbilities model={item} /></span>
    </button>
  );
}

function Pick({ item, score, chosen, blocked, choose }: {
  item: DirectoryOffering; score: number | null; chosen: boolean; blocked: boolean; choose: () => void;
}) {
  const { offering, isReachable } = item;
  const pricing = offering.pricing_nusd;
  return (
    <button type="button" className="sc-pick" onClick={choose} aria-pressed={chosen} disabled={!isReachable}>
      <span className="pick-mark">{chosen && <Icon name="check" size={15} />}</span>
      <strong className="pick-name">{offering.service_id}</strong>
      <span className="pick-price">{rate(pricing.output)} out</span>
      <span className="pick-facts">
        <span>{offering.hardware_hint ? gpuName(item) : `Seller ${shorten(item.sellerAddress)}`}</span>
        <span>{number(item.tokensPerSec)} tok/s</span>
        <span title="Share of the directory’s test requests that it passed">{percent(score)} score</span>
        <span className="pick-context">{compact(offering.context_length)} context</span>
      </span>
      <span className="pick-input">{rate(pricing.input)} in</span>
      {(!isReachable || blocked) && (
        <span className="pick-badges">
          {!isReachable && <span className="badge warning">Unreachable: this browser can’t call the seller directly</span>}
          {blocked && <span className="badge warning">Blocked while encryption is required</span>}
        </span>
      )}
    </button>
  );
}
