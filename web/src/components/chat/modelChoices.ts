import { useMemo } from "react";
import { DEFAULT_OPML_WORKER_URL, type TokenMoney } from "../../config/contracts";
import { perMillion, priceLabel } from "../../config/labels";
import {
  describeRelayModel,
  findCatalogModel,
  isUnverifiedRelay,
  type ModelDescriptor,
} from "../../config/models";
import { chargeOffer } from "../../lib/finalCharge";
import { freeOffer, type FreeMode } from "../../lib/freeTier";
import { providerRate } from "../../lib/mpp";
import type { ChatController, ModelOption } from "../../lib/useChats";
import type { MppInfoResponse, MppRelayModelInfo, UsageRates } from "../../types/soroban";

export type ChoiceStatus = "Ready" | "Checking…" | "Needs provider" | "No quote" | "Offline";

/** One model that can be picked now, described the same way in the menu, on the page and in the panel. */
export interface ModelChoice {
  key: string;
  slot: number;
  /** Set for a model in a relay's catalog. */
  relayId?: string;
  /** The relay that lists this model is not the one in use, so picking it changes the slot too. */
  elsewhere: boolean;
  model: ModelDescriptor;
  maker: string;
  /** A quiet line for models without catalog facts, such as "Open weights · 14B parameters". */
  summary: string;
  context?: string;
  thinks: boolean;
  cached: boolean;
  disputable: boolean;
  status: ChoiceStatus;
  /** What the provider charges now, per output token. */
  price: bigint | null;
  /** A published price to show while the built-in provider is away. It never enables a chat. */
  listPrice: bigint | null;
  /** What a relay adds at the end of a reply for input and hidden thinking. Input is free without it. */
  usageRates?: UsageRates;
  /** How many replies a day the relay gives away on this model. */
  freeReplies?: number;
  money: TokenMoney;
  selected: boolean;
  /** An open channel is locked to this model. */
  bound: boolean;
  customUrl: boolean;
}

const MAKERS: Record<string, string> = {
  amazon: "Amazon",
  anthropic: "Anthropic",
  cohere: "Cohere",
  deepseek: "DeepSeek",
  gemini: "Google",
  google: "Google",
  meta: "Meta",
  minimax: "MiniMax",
  mistral: "Mistral AI",
  mistralai: "Mistral AI",
  moonshot: "Moonshot AI",
  moonshotai: "Moonshot AI",
  nvidia: "NVIDIA",
  openai: "OpenAI",
  qwen: "Qwen",
  xai: "xAI",
  zai: "Z.AI",
};

/** The maker's own spelling. Relays send ids such as `z.ai`, `moonshot-ai` and `gemini`. */
function makerName(provider: string | undefined): string {
  const raw = provider?.trim();
  if (!raw) return "Other makers";
  return MAKERS[raw.toLowerCase().replace(/[^a-z0-9]/g, "")] ?? raw[0].toUpperCase() + raw.slice(1);
}

/** `1048576` -> `1M`, `262144` -> `262k`. */
export function contextLength(tokens: number | undefined): string | undefined {
  if (!tokens || tokens <= 0) return undefined;
  return tokens >= 1_000_000
    ? `${Math.floor(tokens / 100_000) / 10}M`
    : `${Math.round(tokens / 1000)}k`;
}

function specPrice(spec: MppRelayModelInfo, info: MppInfoResponse): bigint | null {
  const own = spec.price_per_token_stroops;
  if (own && Number.isSafeInteger(own) && own > 0) return BigInt(own);
  return providerRate(info) || null;
}

type Source = Pick<
  ChatController,
  | "modelOptions"
  | "relayModels"
  | "selectedRelayModel"
  | "isRelay"
  | "info"
  | "price"
  | "money"
  | "usageRates"
  | "activeModel"
  | "activeWorkerUrl"
  | "freeMode"
> & { bound: boolean };

function slotChoice(source: Source, option: ModelOption): ModelChoice {
  const { slot, selected, liveInfo, loading, money } = option;
  const model = selected ? source.activeModel : option.descriptor;
  const preset = findCatalogModel(slot);
  const catalog =
    preset?.modelId.toLowerCase() === model.modelId.toLowerCase() ? preset : undefined;
  const relay = isUnverifiedRelay(liveInfo);
  // A single gateway may be shared by several slots. Never reuse its quote for another model.
  const matched = !!liveInfo && (relay || liveInfo.model_slot === slot);
  // Another token has no USDC price for the next chat. An open chat keeps its own.
  const usable = money.isPayment || option.boundToChannel;
  const rate = !usable ? null : selected ? source.price : option.priceStroops;
  const price = !loading && matched && rate && rate > 0n ? rate : null;
  return {
    key: `slot:${slot}`,
    slot,
    elsewhere: true,
    model,
    maker: relay ? makerName(model.provider) : model.family.replace(/\d+$/, ""),
    summary: relay ? makerName(model.provider) : model.summary,
    context: relay ? contextLength(model.maxContextTokens) : undefined,
    thinks: false,
    cached: matched
      ? liveInfo.prompt_caching_enabled !== false &&
        (liveInfo.supports_prompt_caching ?? catalog?.supportsPromptCaching) === true
      : catalog?.supportsPromptCaching === true,
    disputable: model.supportsOpmlDispute,
    status: loading
      ? "Checking…"
      : price
        ? "Ready"
        : option.status === "mismatch"
          ? "Needs provider"
          : liveInfo
            ? "No quote"
            : "Offline",
    price,
    // Only the built-in provider has a known list price. It is for display only.
    listPrice:
      !price && option.workerUrl === DEFAULT_OPML_WORKER_URL && catalog && !matched
        ? BigInt(catalog.listPriceStroops)
        : null,
    usageRates: selected ? source.usageRates : undefined,
    money,
    selected,
    bound: option.boundToChannel,
    customUrl: option.hasCustomEndpoint,
  };
}

function relayChoices(
  source: Source,
  option: ModelOption,
  specs: readonly MppRelayModelInfo[],
  info: MppInfoResponse,
  active: boolean,
): ModelChoice[] {
  // Guests can be held back by a check that this app can't pass. They sign with a key instead.
  const mode: FreeMode =
    info.free_tier?.turnstile_required || (active && source.freeMode === "wallet")
      ? "wallet"
      : "guest";
  const describe = (model: ModelDescriptor, spec?: MppRelayModelInfo): ModelChoice => {
    const id = spec?.id ?? source.selectedRelayModel ?? model.modelId;
    const chosen = source.selectedRelayModel;
    const selected = active && (!spec || spec.id === chosen || spec.alias === chosen);
    const price = selected ? source.price || null : spec ? specPrice(spec, info) : null;
    return {
      key: `relay:${option.slot}:${id}`,
      slot: option.slot,
      relayId: id,
      elsewhere: !active,
      model,
      maker: makerName(spec?.provider ?? model.provider),
      summary: makerName(spec?.provider ?? model.provider),
      context: contextLength(model.maxContextTokens),
      thinks: spec?.supports_reasoning_effort === true,
      cached:
        info.prompt_caching_enabled !== false &&
        (spec?.supports_prompt_caching ?? info.supports_prompt_caching) === true,
      disputable: false,
      status: price ? "Ready" : "No quote",
      price,
      listPrice: null,
      // The model in use shows the very rates that its review and maximum count.
      usageRates: selected
        ? source.usageRates
        : price
          ? chargeOffer(info.final_charge, spec?.usage_rates, price).rates
          : undefined,
      freeReplies: freeOffer(info, spec)?.[mode].replies || undefined,
      money: selected ? source.money : option.money,
      selected,
      bound: selected && source.bound,
      // One URL serves the whole catalog, so it says nothing about a single model.
      customUrl: option.hasCustomEndpoint && specs.length < 2,
    };
  };
  const rows = specs.map((spec) => describe(describeRelayModel(spec, info), spec));
  // A relay can serve a model that it leaves out of its list.
  if (active && !rows.some((row) => row.selected)) rows.unshift(describe(source.activeModel));
  return rows;
}

function listChoices(source: Source): ModelChoice[] {
  const catalogActive = source.isRelay && source.relayModels.length > 0 && !!source.info;
  const listed = new Set<string>();
  const out: ModelChoice[] = [];
  for (const option of source.modelOptions) {
    const { endpointInfo, liveInfo, workerUrl, selected } = option;
    if (selected && catalogActive) {
      listed.add(workerUrl);
      out.push(...relayChoices(source, option, source.relayModels, source.info!, true));
      continue;
    }
    const relay = isUnverifiedRelay(endpointInfo);
    // Several slots can point at one relay. Its catalog is listed once, under the slot in use.
    if (relay && !option.boundToChannel && workerUrl === source.activeWorkerUrl && !selected) continue;
    if (relay && liveInfo?.models?.length && !selected && option.status === "ready") {
      if (listed.has(workerUrl)) continue;
      listed.add(workerUrl);
      out.push(...relayChoices(source, option, liveInfo.models, liveInfo, false));
      continue;
    }
    out.push(slotChoice(source, option));
  }
  return out;
}

/** Every model that can be picked now. The list keeps its identity while a reply streams. */
export function useModelChoices(chat: ChatController): ModelChoice[] {
  const {
    modelOptions,
    relayModels,
    selectedRelayModel,
    isRelay,
    info,
    price,
    money,
    usageRates,
    activeModel,
    activeWorkerUrl,
    freeMode,
  } = chat;
  const bound = !!chat.current.channel;
  return useMemo(
    () =>
      listChoices({
        modelOptions,
        relayModels,
        selectedRelayModel,
        isRelay,
        info,
        price,
        money,
        usageRates,
        activeModel,
        activeWorkerUrl,
        freeMode,
        bound,
      }),
    // `money` is rebuilt on every render; its unit says whether it changed.
    [
      modelOptions,
      relayModels,
      selectedRelayModel,
      isRelay,
      info,
      price,
      money.unit,
      usageRates,
      activeModel,
      activeWorkerUrl,
      freeMode,
      bound,
    ],
  );
}

export function pickModel(chat: ChatController, choice: ModelChoice) {
  if (choice.elsewhere) chat.selectModel(choice.slot);
  if (choice.relayId) chat.selectRelayModel(choice.relayId);
}

/** Leaves an open channel alone and starts another chat, with or without this conversation. */
export function switchModel(chat: ChatController, choice: ModelChoice, branch: boolean) {
  if (!choice.elsewhere && choice.relayId) {
    (branch ? chat.branchWithRelayModel : chat.newChatWithRelayModel)(choice.relayId);
    return;
  }
  if (choice.relayId) chat.selectRelayModel(choice.relayId);
  (branch ? chat.branchWithModel : chat.newChatWithModel)(choice.slot);
}

/** The price as every list shows it. A chat opened in another token has no dollar price. */
export function choicePrice({ price, listPrice, money }: ModelChoice): string | null {
  const rate = price ?? listPrice;
  if (!rate) return null;
  return money.isPayment ? perMillion(rate) : priceLabel(rate, money);
}

const dollars = (units: bigint) => Number(units) / 10;
// Ten times the price is always the same step, so a ribbon means the same thing in every list.
const FLOOR = -1; // $0.10 per 1M tokens, the lowest price the contracts can hold
const CEILING = 2; // $100
const START = 0.05;

export interface PriceScale {
  at: (choice: ModelChoice) => number | null;
  ticks: { at: number; label: string }[];
}

export function priceScale(choices: readonly ModelChoice[]): PriceScale {
  const top = Math.max(
    CEILING,
    ...choices.map(({ price, listPrice, money }) => {
      const rate = price ?? listPrice;
      return rate && money.isPayment ? Math.ceil(Math.log10(dollars(rate))) : CEILING;
    }),
  );
  const at = (power: number) => START + ((1 - START) * (power - FLOOR)) / (top - FLOOR);
  return {
    at: ({ price, listPrice, money }) => {
      const rate = price ?? listPrice;
      if (!rate || !money.isPayment) return null;
      return Math.max(START, at(Math.log10(dollars(rate))));
    },
    ticks: Array.from({ length: top - FLOOR + 1 }, (_, i) => ({
      at: at(FLOOR + i),
      label: i === 0 ? "10¢" : `$${(10 ** (FLOOR + i)).toLocaleString("en-US")}`,
    })),
  };
}

export type Sort = "price" | "maker";

export interface ChoiceGroup {
  id: "disputable" | "relay";
  rows: ModelChoice[];
}

const byPrice = (a: ModelChoice, b: ModelChoice) => {
  const [x, y] = [a.price ?? a.listPrice, b.price ?? b.listPrice];
  if (x === y) return a.model.name.localeCompare(b.model.name);
  if (x === null) return 1;
  if (y === null) return -1;
  return x < y ? -1 : 1;
};

/** Models that can be disputed come first, because that is the choice only this app offers. */
export function groupChoices(
  choices: readonly ModelChoice[],
  { query = "", sort = "price", keepOrder = false }: { query?: string; sort?: Sort; keepOrder?: boolean },
): ChoiceGroup[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const found = choices.filter(({ model, maker }) => {
    const text = `${model.name} ${maker} ${model.modelId}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
  if (!keepOrder)
    found.sort((a, b) => (sort === "maker" && a.maker.localeCompare(b.maker)) || byPrice(a, b));
  const groups: ChoiceGroup[] = [
    { id: "disputable", rows: found.filter((c) => c.disputable) },
    { id: "relay", rows: found.filter((c) => !c.disputable) },
  ];
  return groups.filter((group) => group.rows.length > 0);
}
