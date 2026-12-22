import { amount, DEFAULT_OPML_WORKER_URL, formatUsdcUnits } from "../../config/contracts";
import { findCatalogModel, isUnverifiedRelay } from "../../config/models";
import { chargeOffer } from "../../lib/finalCharge";
import type { ChatController, ModelOption } from "../../lib/useChats";
import { Icon } from "../Icon";
import type { Navigation } from "./navigation";

// Rates are in USDC units (1e-7 USDC per token), so a price per 1M tokens needs no conversion.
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
  // A channel opened in another token has no USDC price for the next chat.
  const price = !option.money.isPayment ? null : selected ? chat.price : option.priceStroops;
  const quoted = !loading && matched && price && price > 0n ? price : null;
  // Only the built-in provider has a known list price. It is for display only.
  const listed =
    option.workerUrl === DEFAULT_OPML_WORKER_URL && catalog && !matched
      ? BigInt(catalog.listPriceStroops)
      : null;
  const rate = quoted ?? listed;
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
    usageRates:
      relay && quoted
        ? chargeOffer(liveInfo?.final_charge, relayModel?.usage_rates, quoted).rates
        : undefined,
  };
}

type Card = ReturnType<typeof rateCard>;

function Rates({ card, budget }: { card: Card; budget: bigint }) {
  if (!card.rate) {
    return (
      <span className="sc-rate-missing">
        {card.loading ? "Checking provider rate…" : "No provider quote"}
      </span>
    );
  }
  // Input is free unless a relay publishes rates for it. Never treat a missing
  // cache capability as a discounted or free cache offer.
  const { usageRates } = card;
  const input = usageRates ? usageRates.input_stroops_per_1m / 1e7 : 0;
  const cached = usageRates ? usageRates.cache_read_stroops_per_1m / 1e7 : 0;
  const perMillion = formatUsdcUnits(card.rate * million);
  const output = Number(perMillion);
  const tokens = budget / card.rate;
  return (
    <>
      <span className="sc-rates">
        <span>
          Input<b>{usd.format(input)}</b>
        </span>
        <span>
          Output<b>{usd.format(output)}</b>
        </span>
        <span>
          Cached input
          <b>
            {card.cache ? (
              usd.format(cached)
            ) : (
              <>
                <span aria-hidden="true">—</span>
                <span className="sr-only">Unavailable</span>
              </>
            )}
          </b>
        </span>
      </span>
      <span className="sc-rate-details">
        <span>{perMillion} USDC / 1M</span>
        <span>
          {tokens.toLocaleString("en-US")} {tokens === 1n ? "output token" : "output tokens"}
        </span>
      </span>
    </>
  );
}

interface Props {
  chat: ChatController;
  nav: Navigation;
  onUse: () => void;
}

export function ModelsAndPricing({ chat, nav, onUse }: Props) {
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
  const priced = cards.some((card) => card.rate);
  const budgetLabel = chat.fromVault
    ? chat.vault.ready
      ? "Vault balance"
      : "Vault deposit"
    : "Chat budget";
  return (
    <>
      <h1>
        Pick a model
        <span className="sc-kite" />
      </h1>
      <div className="sc-rate-unit">
        <span>USDC per 1M tokens</span>
        {priced && (
          <button
            className="sc-text-action sc-mint"
            onClick={() => nav.show(chat.fromVault ? "vault" : "channel")}
          >
            {budgetLabel} · {amount(chat.nextDeposit)} USDC
            <Icon name="down" size={14} />
          </button>
        )}
      </div>
      <div
        className="sc-model-choices"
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
            title={card.model.modelId}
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
              <small>{card.model.summary}</small>
            </span>
            <span className="sc-model-tick">
              <Icon name="check" size={12} />
            </span>
            <Rates card={card} budget={chat.nextDeposit} />
          </button>
        ))}
      </div>
      <div className="sc-home-actions sc-rate-footer">
        <button
          className="sc-primary"
          onClick={ready ? onUse : () => nav.show("model")}
          disabled={chat.busy}
        >
          {ready ? `Use ${active.model.shortName}` : "Choose provider"}
          <Icon name="send" size={16} />
        </button>
      </div>
    </>
  );
}
