import { useId, useState } from "react";
import { amount, DEFAULT_OPML_WORKER_URL } from "../../config/contracts";
import { findCatalogModel, isUnverifiedRelay } from "../../config/models";
import type { ChatController, ModelOption } from "../../lib/useChats";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";

// Default from ml/bedrock_catalog.py. Testnet credits have no cash value.
const referenceUsdPerXlm = 0.25;
const million = 1_000_000n;
const usd = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 5,
});

function rateCard(chat: ChatController, option: ModelOption) {
  const { slot, selected, liveInfo, loading } = option;
  const model = selected ? chat.activeModel : option.descriptor;
  const preset = findCatalogModel(slot);
  const catalog =
    preset?.modelId.toLowerCase() === model.modelId.toLowerCase() ? preset : undefined;
  const relay = isUnverifiedRelay(liveInfo);
  const relayModels = selected ? chat.relayModels : liveInfo?.models;
  const relayModel =
    relay && Array.isArray(relayModels)
      ? relayModels.find((item) => item.id === model.modelId || item.alias === model.modelId)
      : undefined;
  // A single gateway may be shared by several slots. Never reuse its quote for
  // another model. The selected relay can also have a model-specific price.
  const matched = liveInfo && (relay || liveInfo.model_slot === slot);
  const price = selected ? chat.price : option.priceStroops;
  const quoted = !loading && matched && price && price > 0n ? price : null;
  // Only the built-in provider has a known list price. It is for display only.
  const listed =
    option.workerUrl === DEFAULT_OPML_WORKER_URL && catalog && !matched
      ? BigInt(catalog.listPriceStroops)
      : null;
  const rate = quoted ?? listed;
  const fx = matched ? liveInfo.xlm_usd_rate : undefined;
  const usdPerXlm =
    typeof fx === "number" && fx > 0 && Number.isFinite(fx * Number(rate))
      ? fx
      : referenceUsdPerXlm;
  const cache = matched
    ? liveInfo.prompt_caching_enabled !== false &&
      (relayModel?.supports_prompt_caching ??
        liveInfo.supports_prompt_caching ??
        catalog?.supportsPromptCaching) === true
    : catalog?.supportsPromptCaching;
  const status = loading
    ? "Checking…"
    : quoted
      ? "Ready"
      : option.status === "mismatch"
        ? "Needs provider"
        : liveInfo
          ? "No quote"
          : "Offline";
  return {
    slot,
    selected,
    model,
    status,
    loading,
    rate,
    quoted,
    cache,
    usdPerXlm,
    description: catalog?.description ?? model.summary,
  };
}

type Card = ReturnType<typeof rateCard>;

function Rates({ card, budget }: { card: Card; budget?: bigint }) {
  if (!card.rate) {
    return (
      <span className="sc-rate-missing">
        {card.loading ? "Checking provider rate…" : "No provider quote"}
      </span>
    );
  }
  // The channel and vault meter generated tokens only. Never treat a missing
  // cache capability as a discounted or free cache offer.
  const xlm = amount(card.rate * million);
  const output = Number(xlm) * card.usdPerXlm;
  const tokens = budget === undefined ? null : budget / card.rate;
  return (
    <>
      <span className="sc-rates">
        <span>
          Input<b>{usd.format(0)}</b>
        </span>
        <span>
          Output<b>{output < 0.00001 ? "<$0.00001" : usd.format(output)}</b>
        </span>
        <span>
          Cached input
          <b>
            {card.cache ? (
              usd.format(0)
            ) : (
              <>
                <span aria-hidden="true">—</span>
                <span className="sr-only">Unavailable</span>
              </>
            )}
          </b>
        </span>
      </span>
      {tokens !== null && (
        <span className="sc-rate-details">
          <span>{xlm} XLM / 1M</span>
          <span>
            {tokens.toLocaleString("en-US")} {tokens === 1n ? "output token" : "output tokens"}
          </span>
        </span>
      )}
    </>
  );
}

interface Props {
  chat: ChatController;
  nav: Navigation;
  onUse: () => void;
}

export function ModelsAndPricing({ chat, nav, onUse }: Props) {
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  const cards = chat.modelOptions
    .filter(
      (item) =>
        item.selected ||
        !isUnverifiedRelay(item.endpointInfo) ||
        item.workerUrl !== chat.activeWorkerUrl,
    )
    .map((item) => rateCard(chat, item));
  const active = cards.find((card) => card.selected);
  if (!active) return null;
  const ready = !!active.quoted;
  const reference = cards.find((card) => card.rate)?.usdPerXlm;
  const sameFx = cards.every((card) => !card.rate || card.usdPerXlm === reference);
  const budgetLabel = chat.fromVault
    ? chat.vault.ready
      ? "Vault balance"
      : "Vault deposit"
    : "Chat budget";
  return (
    <>
      <h2>
        Pick a model
        <span className="sc-kite" />
      </h2>
      <div className="sc-rate-unit">
        <span>USD per 1M tokens</span>
        {expanded && reference && (
          <button
            className="sc-text-action sc-mint"
            onClick={() => nav.show(chat.fromVault ? "vault" : "channel")}
          >
            {budgetLabel} · {amount(chat.deposit)} XLM
            <Icon name="down" size={14} />
          </button>
        )}
      </div>
      <div
        className="sc-model-choices"
        id={id}
        role="group"
        aria-label="Model for your next chat"
        aria-live="polite"
      >
        {cards.map((card) => (
          <button
            key={card.slot}
            aria-pressed={card.selected}
            onClick={() => chat.selectModel(card.slot)}
            disabled={chat.busy}
            title={expanded ? card.model.modelId : card.model.name}
          >
            <Icon name={card.slot === 4 ? "gem" : "model"} size={36} />
            <span>
              <strong>
                {card.model.shortName}
                <span className={`sc-availability${card.quoted ? " is-ready" : ""}`}>
                  {card.status}
                  {card.rate && !card.quoted && " · List price"}
                </span>
              </strong>
              <small>{expanded ? card.model.summary : card.description}</small>
            </span>
            <span className="sc-model-tick">
              <Icon name="check" size={12} />
            </span>
            <Rates card={card} budget={expanded ? chat.deposit : undefined} />
          </button>
        ))}
      </div>
      {reference && (
        <p className="sc-price-note">
          {sameFx
            ? `Estimates use ${usd.format(reference)} per XLM.`
            : "USD estimates vary by provider."}{" "}
          Testnet credits are free.
        </p>
      )}
      <div className="sc-home-actions">
        <button
          className="sc-primary"
          onClick={ready ? onUse : () => nav.show("model")}
          disabled={chat.busy}
        >
          {ready ? `Use ${active.model.shortName}` : "Choose provider"}
          <Icon name="send" size={16} />
        </button>
        <button
          className="sc-text-action sc-details-toggle"
          aria-controls={id}
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          Model details <Icon name="plus" size={15} />
        </button>
      </div>
    </>
  );
}
