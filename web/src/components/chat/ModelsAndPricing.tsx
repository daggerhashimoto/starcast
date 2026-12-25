import { memo, useCallback, useId, useRef, type CSSProperties } from "react";
import { amount, formatUsdcUnits } from "../../config/contracts";
import { perMillion, publishedRate } from "../../config/labels";
import type { ChatController } from "../../lib/useChats";
import { Icon } from "../Icon";
import {
  choicePrice,
  pickModel,
  useModelChoices,
  type ModelChoice,
  type PriceScale,
} from "./modelChoices";
import {
  choiceFacts,
  GroupLabel,
  listKeys,
  ModelGroups,
  ModelSearch,
  PriceAxis,
  PriceRibbon,
  tickMarks,
  useModelFilter,
  useReveal,
} from "./ModelList";
import type { Navigation } from "./navigation";

// Rates are in USDC units (1e-7 USDC per token), so a price per 1M tokens needs no conversion.
const MILLION = 1_000_000n;

/** The most output a budget can pay for, before any input that a relay charges for. */
function outputTokens(budget: bigint, rate: bigint) {
  const tokens = budget / rate;
  return `${tokens.toLocaleString("en-US")} ${tokens === 1n ? "output token" : "output tokens"}`;
}

interface CardProps {
  choice: ModelChoice;
  scale: PriceScale;
  budget: bigint;
  disabled: boolean;
  onPick: (choice: ModelChoice) => void;
}

/** One of a few models, with everything there is to know about its price. */
const RateCard = memo(function RateCard({ choice, scale, budget, disabled, onPick }: CardProps) {
  const { model, selected, status, usageRates } = choice;
  // Another token has no USDC price for the next chat.
  const rate = choice.money.isPayment ? (choice.price ?? choice.listPrice) : null;
  return (
    <button
      type="button"
      className="sc-rate-card"
      aria-pressed={selected}
      onClick={() => onPick(choice)}
      disabled={disabled}
      title={model.modelId}
    >
      <span className="sc-rate-name">
        <strong>{model.shortName}</strong>{" "}
        <span className={`sc-availability${choice.price ? " is-ready" : ""}`}>
          {status}
          {rate && !choice.price && " · List price"}
        </span>
      </span>{" "}
      <small>{choiceFacts(choice)}</small>{" "}
      {rate ? (
        <>
          <span className="sc-rates">
            <span>
              Input <b>{publishedRate(usageRates?.input_stroops_per_1m ?? 0)}</b>
            </span>{" "}
            <span>
              Output <b>{perMillion(rate)}</b>
            </span>{" "}
            <span>
              Cached input{" "}
              {/* Never treat a missing cache capability as a free or discounted one. */}
              <b>
                {choice.cached ? (
                  publishedRate(usageRates?.cache_read_stroops_per_1m ?? 0)
                ) : (
                  <>
                    <span aria-hidden="true">None</span>
                    <span className="sr-only">Unavailable</span>
                  </>
                )}
              </b>
            </span>
          </span>
          <PriceRibbon choice={choice} scale={scale} />
          <span className="sc-rate-details">
            <span>{formatUsdcUnits(rate * MILLION)} USDC / 1M</span>{" "}
            <span>
              {amount(budget)} USDC buys {usageRates && "up to "}
              <b>{outputTokens(budget, rate)}</b>
            </span>
          </span>
        </>
      ) : (
        <span className="sc-rate-missing">
          {status === "Checking…" ? "Checking provider rate…" : "No provider quote"}
        </span>
      )}
    </button>
  );
});

interface Props {
  chat: ChatController;
  nav: Navigation;
  onUse: () => void;
}

export function ModelsAndPricing({ chat, nav, onUse }: Props) {
  const choices = useModelChoices(chat);
  const filter = useModelFilter(choices);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const id = useId();
  const latest = useRef(chat);
  latest.current = chat;
  const pick = useCallback((choice: ModelChoice) => {
    if (!latest.current.busy) pickModel(latest.current, choice);
  }, []);
  const active = choices.find((choice) => choice.selected);
  // Up to three models have room for a card each. More than that become one list to compare.
  const listed = choices.length > 3;

  useReveal(list, filter, active?.key);

  if (!active) return null;
  const ready = !!active.price;
  const budget = chat.nextDeposit;
  const budgetLabel = chat.fromVault
    ? chat.vault.ready
      ? "Vault balance"
      : "Vault deposit"
    : "Chat budget";
  const use = (
    <button
      className="sc-primary"
      onClick={ready ? onUse : () => nav.show("model")}
      disabled={chat.busy}
    >
      {ready ? `Use ${active.model.shortName}` : "Choose provider"}
      <Icon name="send" size={16} />
    </button>
  );
  return (
    <>
      <h1>
        Pick a model
        <span className="sc-kite" />
      </h1>
      <div className="sc-rate-unit">
        <span>USDC per 1M tokens</span>
        {choices.some((choice) => choice.price ?? choice.listPrice) && (
          <button
            className="sc-text-action sc-mint"
            onClick={() => nav.show(chat.fromVault ? "vault" : "channel")}
          >
            {budgetLabel} · {amount(budget)} USDC
            <Icon name="down" size={14} />
          </button>
        )}
      </div>
      {!listed ? (
        <>
          <div
            className="sc-model-choices sc-rate-cards"
            role="group"
            aria-label="Model for your next chat"
            aria-live="polite"
          >
            {filter.groups.map((group) => (
              <div
                key={group.id}
                role="group"
                aria-labelledby={`${id}-${group.id}`}
                className={`sc-pick-group is-${group.id}`}
              >
                <GroupLabel id={`${id}-${group.id}`} group={group.id} />
                {group.rows.map((choice) => (
                  <RateCard
                    key={choice.key}
                    choice={choice}
                    scale={filter.scale}
                    budget={budget}
                    disabled={chat.busy}
                    onPick={pick}
                  />
                ))}
              </div>
            ))}
          </div>
          <div className="sc-home-actions sc-rate-footer">{use}</div>
        </>
      ) : (
        <div
          className="sc-rate-list"
          onKeyDown={(e) => listKeys(e, list.current, filter.searchable ? search.current : null)}
        >
          {filter.searchable && <ModelSearch filter={filter} input={search} onEnter={pick} />}
          <div
            ref={list}
            className="sc-rate-rows"
            role="group"
            aria-label="Model for your next chat"
            style={{ "--ticks": tickMarks(filter.scale) } as CSSProperties}
          >
            <PriceAxis choices={choices} scale={filter.scale} />
            <ModelGroups
              filter={filter}
              role="button"
              dense
              disabled={chat.busy}
              onPick={pick}
            />
          </div>
          <div className="sc-rate-chosen">
            <p>
              {active.price && active.money.isPayment ? (
                <>
                  {amount(budget)} USDC buys up to{" "}
                  <strong>{outputTokens(budget, active.price)}</strong>
                  <small>
                    Output {choicePrice(active)} · Input{" "}
                    {publishedRate(active.usageRates?.input_stroops_per_1m ?? 0)}
                    {active.freeReplies && ` · ${active.freeReplies} free replies a day`}
                  </small>
                </>
              ) : (
                <>
                  {active.model.name}
                  <strong>
                    {active.status === "Checking…" ? "Checking provider rate…" : "No provider quote"}
                  </strong>
                </>
              )}
            </p>
            {use}
          </div>
        </div>
      )}
    </>
  );
}
