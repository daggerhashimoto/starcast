import { useState } from "react";
import { exclusion, restrictions } from "../lib/market.js";
import { MAINNET_ONLY_MODELS, mainnetMatches } from "../lib/mainnet_catalog.js";
import type { DirectoryHook, DirectoryOffering, FreeRelayHook, RelayModel, V2ChatHook } from "../hooks/index.js";
import { hasTeeLink, scoreOf, type Telemetry } from "./fleet.js";
import { compact, gpuName, hardware, number, percent, providerSource, rate, shorten } from "./format.js";
import { useOfferTime } from "./clock.js";
import { Popup } from "./Popup.js";
import { Icon } from "./StarcastIcon.js";
import { isUncensoredOffering, RelayAbilities, UncensoredBadge } from "./RelayModels.js";
import { daily, freeChoices, RELAY_LABEL, replyLimit } from "./relayWords.js";
import { Refresh, SearchField, Spinner, Toggle } from "./ui.js";

export function matches(item: DirectoryOffering, search: string) {
  const { offering, sellerAddress, sellerPk } = item;
  const text = [
    offering.service_id, ...offering.aliases, sellerAddress, sellerPk, hardware(item),
    isUncensoredOffering(offering) ? "uncensored abliterated" : "",
  ].join(" ");
  return text.toLowerCase().includes(search.trim().toLowerCase());
}

export const relayMatches = (model: RelayModel, search: string) =>
  `${model.name} ${model.model} free relay ${model.isUncensored ? "uncensored abliterated" : ""}`.toLowerCase().includes(search.trim().toLowerCase());

/** What the signed listing says it can do. Encryption has a badge of its own. */
export function Capabilities({ item }: { item: DirectoryOffering }) {
  const { offering } = item;
  return (
    <>
      {hasTeeLink(item) && <span className="badge" title="The seller supplied this hardware report. Starcast hasn’t verified it.">Hardware report</span>}
      {offering.supports_reasoning && <span className="badge">Reasoning</span>}
      {offering.supports_tools === true && !["failed", "unsupported"].includes(item.evidence?.tools ?? "") && <span className="badge">Tools</span>}
      {isUncensoredOffering(offering) && <UncensoredBadge />}
    </>
  );
}

const groups: { label: string; has: (item: DirectoryOffering) => boolean }[] = [
  { label: "Paid · Encrypted", has: item => item.supportsE2ee },
  { label: "Paid", has: item => !item.supportsE2ee },
];

const ORDERS = ["Price", "Speed", "Test score"] as const;
type Order = typeof ORDERS[number];

/** Compare signed base rates. Market can price a specific workload. */
function choices(offerings: DirectoryOffering[], encrypted: boolean, order: Order, telemetry: Telemetry, now: number) {
  return offerings.map(item => {
    const [reason] = restrictions(item, { encrypted }, now);
    const score = scoreOf(item, telemetry.get(item.id));
    return { item, score, blocked: reason ? exclusion[reason] : null };
  }).sort((a, b) => {
    if (!!a.blocked !== !!b.blocked) return a.blocked ? 1 : -1;
    if (order === "Speed") return (b.item.tokensPerSec ?? 0) - (a.item.tokensPerSec ?? 0);
    if (order === "Test score") return (b.score ?? 0) - (a.score ?? 0);
    const left = a.item.offering.pricing_nusd, right = b.item.offering.pricing_nusd;
    return left.output - right.output || left.input - right.input;
  });
}

interface ModelPickerProps {
  chat: V2ChatHook;
  relay: FreeRelayHook;
  directory: DirectoryHook;
  telemetry: Telemetry;
}

export function ModelPicker({ chat, relay, directory, telemetry }: ModelPickerProps) {
  const { selectedOffering: model, relayModel } = chat;
  const id = model?.offering.service_id;
  const split = id ? id.lastIndexOf("/") + 1 : 0;
  const isLoading = chat.usesRelay ? relay.loading : directory.loading;
  return (
    <Popup label="Choose model" className="sc-model-menu" buttonClass="model-toggle" title="Choose model" minimumRoom={350} rows=".sc-pick:enabled" button={<>
      <Icon name={relayModel ? "relay" : "model"} size={16} className="model-icon" />
      <span className="truncate" title={relayModel?.name ?? id}>
        {relayModel?.name ?? (id ? <><span className="model-namespace">{id.slice(0, split)}</span>{id.slice(split)}</> :
          isLoading ? "Checking models…" : "Choose model")}
      </span>
      {relayModel ? <span className="toggle-hardware">Free</span> : model?.offering.hardware_hint &&
        <span className="toggle-hardware">{gpuName(model)}</span>}
      {(relayModel?.isUncensored || (model && isUncensoredOffering(model.offering))) && <UncensoredBadge />}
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
  const free = freeChoices(relay).filter(item => relayMatches(item, query));
  const now = useOfferTime(offerings);
  const found = choices(offerings.filter(item => matches(item, query)), chat.requireE2ee, order, telemetry, now);
  const mainnet = (offerings.length > 0 || free.length > 0)
    ? MAINNET_ONLY_MODELS.filter(item => mainnetMatches(item, query))
    : [];

  return (
    <>
      <div className="menu-tools">
        <SearchField label="Search models" placeholder="Search models or sellers" value={query} onChange={setQuery} />
        <div className="segmented" role="group" aria-label="Sort by">
          {ORDERS.map(name => (
            <button type="button" key={name} title={name === "Price" ? "Sort by output rate, then input rate" : undefined}
              aria-pressed={order === name} onClick={() => setOrder(name)}>{name}</button>
          ))}
        </div>
        <Refresh loading={directory.loading || relay.loading} refresh={async () => { await Promise.all([directory.refresh(), relay.refresh()]); }} />
      </div>
      {chat.messages.length > 0 && <p className="menu-handoff">
        Switching models or sellers starts a new chat. Your messages and files stay here.
      </p>}
      <div className="menu-list">
        {groups.map(({ label, has }) => {
          const items = found.filter(row => has(row.item));
          return items.length > 0 && (
            <div className="pick-group" role="group" aria-label={label} key={label}>
              <div className="pick-label">
                <strong>{label}</strong>
                <small className="pick-unit">{order === "Price" ? "Base rates per 1M tokens" : order}</small>
              </div>
              {items.map(({ item, score, blocked }) => (
                <Pick key={item.id} item={item} order={order} score={score} chosen={chat.selectedOffering?.id === item.id}
                  blocked={directory.error ? "Refresh to check this price" : blocked} choose={() => {
                    if (restrictions(item, { encrypted: chat.requireE2ee }, Date.now()).length) {
                      void directory.refresh();
                      return;
                    }
                    if (chat.selectedOffering?.id !== item.id) chat.selectModel(item.id);
                    close();
                  }} />
              ))}
            </div>
          );
        })}
        {free.length > 0 && (
          <div className="pick-group" role="group" aria-label={RELAY_LABEL}>
            <div className="pick-label">
              <strong>{RELAY_LABEL}</strong>
            </div>
            {free.map(item => (
              <FreePick key={item.id} item={item} relay={relay} chosen={chat.relayModel?.id === item.id}
                choose={() => { chat.selectModel(item.id); close(); }} />
            ))}
            {relay.canCountByWallet && (
              <div className="wallet-count">
                <span><strong>Use my wallet’s free replies</strong><small>Use your public wallet address for a higher daily limit.</small></span>
                <Toggle checked={relay.countsByWallet} label="Use my wallet’s free replies" onChange={relay.setCountsByWallet} />
              </div>
            )}
          </div>
        )}
        {mainnet.length > 0 && (
          <div className="mainnet-group" role="group" aria-label="Paid · Mainnet only">
            <div className="pick-label">
              <strong>Paid · Mainnet only</strong>
              <small className="pick-unit">USDC per 1M tokens</small>
            </div>
            {mainnet.map(item => (
              <button type="button" key={item.service_id} className="mainnet-pick" disabled>
                <span className="pick-mark" />
                <strong className="pick-name">{item.service_id}</strong>
                <span className="pick-price">{rate(item.pricing_nusd.output)} out</span>
                <span className="pick-facts">
                  <span>Mainnet only</span>
                  <span className="pick-context">{compact(item.context_length)} context</span>
                </span>
                <span className="pick-secondary">{rate(item.pricing_nusd.input)} in</span>
                <span className="pick-badges">
                  <span className="badge">Mainnet only</span>
                  {item.is_uncensored && <UncensoredBadge />}
                </span>
              </button>
            ))}
          </div>
        )}
        {found.length + free.length === 0 && (
          <p className="menu-note">{directory.loading ? <><Spinner />Checking sellers’ offers…</> :
            query ? "No matches. Try another model or seller." : directory.error ?? "No models are available right now."}</p>
        )}
      </div>
      <div className="between model-menu-foot">
        <a className="menu-compare" href="#market" onClick={close}>
          Compare all models<Icon name="send" size={14} />
        </a>
        <button className="text-link" type="button" aria-label="Close model picker" onClick={close}>Close</button>
      </div>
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

function Pick({ item, order, score, chosen, blocked, choose }: {
  item: DirectoryOffering; score: number | null; chosen: boolean; blocked: string | null; choose: () => void;
  order: Order;
}) {
  const { offering, isReachable } = item;
  const speed = item.tokensPerSec == null ? "No speed data" : `${number(item.tokensPerSec)} tok/s`;
  const success = score == null ? "No score yet" : percent(score);
  const prices = offering.pricing_nusd;
  return (
    <button type="button" className="sc-pick" onClick={choose} aria-pressed={chosen} disabled={!isReachable || !!blocked}>
      <span className="pick-mark">{chosen && <Icon name="check" size={15} />}</span>
      <strong className="pick-name">{offering.service_id}</strong>
      <span className="pick-price">{!blocked && (order === "Price" ? `${rate(prices.output)} out` : order === "Speed" ? speed : success)}</span>
      <span className="pick-facts">
        <span title={item.sellerAddress}><span className="pick-prefix">Seller </span>{shorten(item.sellerAddress)}</span>
        {(providerSource(item) || offering.hardware_hint) && <span>{providerSource(item) ?? gpuName(item)}</span>}
        <span className="pick-context">{compact(offering.context_length)} context</span>
      </span>
      {!blocked && <span className="pick-secondary">{order === "Price" ? `${rate(prices.input)} in` : order === "Speed" ? success : speed}</span>}
      {(!isReachable || blocked || isUncensoredOffering(offering)) && (
        <span className="pick-badges">
          {isUncensoredOffering(offering) && <UncensoredBadge />}
          {!isReachable && <span className="badge warning">This browser can’t reach the seller</span>}
          {blocked && isReachable && <span className="badge warning">{blocked}</span>}
        </span>
      )}
    </button>
  );
}
