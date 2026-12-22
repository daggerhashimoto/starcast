/**
 * The final charge on relay replies (docs/SPEC.md). The host only offers it: the app signs what
 * passes these checks, worked out from its own numbers. Amounts are units of 0.0000001 USDC.
 */
import type {
  FinalCharge,
  FinalChargeUsage,
  MppChatMessage,
  MppStreamReceiptEvent,
  UsageRates,
  UsageRateTier,
} from "../types/soroban";

const MILLION = 1_000_000n;
/** Input tokens a relay may bill beyond the bytes this app sent. */
const INPUT_SLACK = 1024;
const RATE_KEYS = [
  "input_stroops_per_1m",
  "cache_read_stroops_per_1m",
  "cache_write_stroops_per_1m",
  "output_stroops_per_1m",
] as const;
const USAGE_KEYS = [
  "input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
  "hidden_thinking_tokens",
] as const;

type Fields = Record<string, unknown>;

/** A count or rate the arithmetic accepts. */
const whole = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isObject = (value: unknown): value is Fields =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isTier = (value: unknown): value is Fields =>
  isObject(value) && RATE_KEYS.every((key) => whole(value[key]));
const up = (value: bigint, divisor: bigint) => (value + divisor - 1n) / divisor;

/** Returns the object itself, because the request must send it back exactly as read. */
export function parseUsageRates(value: unknown): UsageRates | undefined {
  if (!isTier(value)) return;
  const long = value.long_prompt;
  if (long !== null && !(isTier(long) && whole(long.over_tokens))) return;
  return value as unknown as UsageRates;
}

/** Rates have to fit the per-token price the buyer accepted. */
export function ratesInProportion(rates: UsageRates, price: bigint) {
  if (BigInt(rates.output_stroops_per_1m) > price * MILLION) return false;
  const long = rates.long_prompt;
  const overOutput = (tier: UsageRateTier) =>
    RATE_KEYS.some((key) => tier[key] > tier.output_stroops_per_1m);
  if (overOutput(rates) || (long && overOutput(long))) return false;
  return !long || RATE_KEYS.every((key) => BigInt(long[key]) <= 10n * BigInt(rates[key]));
}

export interface ChargeOffer {
  /** Send these with the request to agree to a charge. */
  rates?: UsageRates;
  /** Say this and send nothing: the host insists on a charge the app can't agree to. */
  refuse?: string;
}

export function chargeOffer(mode: unknown, published: unknown, price: bigint): ChargeOffer {
  if (mode !== "optional" && mode !== "required") return {};
  const rates = parseUsageRates(published);
  if (rates && ratesInProportion(rates, price)) return { rates };
  if (mode === "optional") return {};
  const fault = rates ? "are out of proportion to its token price" : "are missing or unreadable";
  return {
    refuse: `This relay requires a final charge, but its usage rates ${fault}. Nothing was sent.`,
  };
}

export function sameRates(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!isObject(a) || !isObject(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((key) => key in b && sameRates(a[key], b[key]))
  );
}

/** UTF-8 bytes of the messages and tools in a request. No honest input count can be far above it. */
export function sentBytes(messages: MppChatMessage[], tools?: unknown[]) {
  const json = JSON.stringify(messages) + (tools?.length ? JSON.stringify(tools) : "");
  return new TextEncoder().encode(json).length;
}

/** What a relay keeps back for the input before it starts a reply. */
export function inputReserve(rates: UsageRates, bytes: number) {
  const tokens = Math.ceil(bytes / 3);
  const tier =
    rates.long_prompt && tokens > rates.long_prompt.over_tokens ? rates.long_prompt : rates;
  const rate = Math.max(tier.input_stroops_per_1m, tier.cache_write_stroops_per_1m);
  return {
    amount: up(BigInt(tokens) * BigInt(rate), MILLION),
    outputRate: BigInt(tier.output_stroops_per_1m),
  };
}

/** What a lease must hold for a reply: the input set aside, and a cost for each reply token. */
export function leaseNeed(rates: UsageRates, bytes: number, price: bigint) {
  const { amount, outputRate } = inputReserve(rates, bytes);
  const perMillion = price * MILLION > outputRate ? price * MILLION : outputRate;
  return { reserve: amount, price: up(perMillion, MILLION) };
}

/** The longest reply that fits in `remaining` beside the input. */
export function replyRoom(rates: UsageRates, bytes: number, remaining: bigint, price: bigint) {
  const reserve = inputReserve(rates, bytes);
  const perToken = price * MILLION > reserve.outputRate ? price * MILLION : reserve.outputRate;
  const room = remaining - reserve.amount;
  return room > 0n ? (room * MILLION) / perToken : 0n;
}

/** The most a reply can cost: every check in `judgeFinalCharge` at its limit, in whole tokens. */
export function mostFor(rates: UsageRates, bytes: number, replyTokens: bigint, price: bigint) {
  const input = bytes + INPUT_SLACK;
  const long = rates.long_prompt && input > rates.long_prompt.over_tokens ? [rates.long_prompt] : [];
  const costs = [rates, ...long].map((tier) => {
    const inputRate = Math.max(tier.input_stroops_per_1m, tier.cache_write_stroops_per_1m);
    const output = BigInt(tier.output_stroops_per_1m);
    const perToken = price * MILLION > output ? price * MILLION : output;
    return BigInt(input) * BigInt(inputRate) + replyTokens * perToken;
  });
  return up(up(costs.reduce((a, b) => (a > b ? a : b)), MILLION), price) * price;
}

export function finalChargeFor(params: {
  rates: UsageRates;
  price: bigint;
  usage: FinalChargeUsage;
  maxNewTokens: number;
  streamedUnits: number;
  /** Units the lease or deposit still covers after the stream. */
  remainingUnits?: bigint;
}) {
  const { rates, price, usage, remainingUnits } = params;
  const counts = [usage.input_tokens, usage.cache_read_tokens, usage.cache_write_tokens].map((n) =>
    BigInt(n),
  );
  const [input, cacheRead, cacheWrite] = counts;
  const long = rates.long_prompt;
  const longPrompt = !!long && input + cacheRead + cacheWrite > BigInt(long.over_tokens);
  const tier = longPrompt ? long! : rates;
  const output = BigInt(Math.min(usage.output_tokens, params.maxNewTokens));
  const cost = up(
    input * BigInt(tier.input_stroops_per_1m) +
      cacheRead * BigInt(tier.cache_read_stroops_per_1m) +
      cacheWrite * BigInt(tier.cache_write_stroops_per_1m) +
      output * BigInt(tier.output_stroops_per_1m),
    MILLION,
  );
  const short = cost - BigInt(params.streamedUnits) * price;
  let units = short > 0n ? up(short, price) : 0n;
  if (remainingUnits !== undefined && units > remainingUnits)
    units = remainingUnits > 0n ? remainingUnits : 0n;
  return { longPrompt, cost, units, amount: units * price };
}

function isCharge(value: unknown): value is FinalCharge {
  if (!isObject(value)) return false;
  const usage = value.usage;
  return (
    [
      value.units,
      value.amount_stroops,
      value.cost_stroops,
      value.streamed_cumulative_tokens,
      value.streamed_cumulative_amount_stroops,
    ].every(whole) &&
    typeof value.long_prompt_applied === "boolean" &&
    isObject(usage) &&
    USAGE_KEYS.every((key) => whole(usage[key]))
  );
}

/**
 * A receipt fetched after a reply broke off may count pieces that never arrived. Accepts only a
 * count the reply it shows could hold, for a reply that begins with what did arrive.
 */
export function fairCount(
  receipt: Pick<MppStreamReceiptEvent, "turn_tokens" | "full_text">,
  seen: { text: string; tokens: number; maxNewTokens: number },
) {
  const { turn_tokens: count, full_text: text } = receipt;
  return (
    whole(count) &&
    typeof text === "string" &&
    count >= seen.tokens &&
    count <= seen.maxNewTokens &&
    count <= new TextEncoder().encode(text).length + 64 &&
    text.startsWith(seen.text.trim())
  );
}

/** Why a charge stops a message. Shown even where the last reply's own notice would cover it. */
export class ChargeError extends Error {}

export const MISCOUNT = "The host’s receipt doesn’t match the reply that arrived.";

/** What the app knows about a reply without asking the host. */
export interface OwnNumbers {
  /** A relay turn. A verified host can't charge. */
  relay: boolean;
  /** The rates the request agreed to, if it did. */
  rates?: UsageRates;
  price: bigint;
  /** See `sentBytes`. */
  bytes: number;
  /** The reply limit asked for, or the host's lower one. */
  maxNewTokens: number;
  /** Tokens counted from the stream. */
  streamed: number;
  /** Signed for before this reply. */
  priorAmount: bigint;
  /** Channel mode only: a vault lease is tracked by amount. */
  priorTokens?: number;
  /** The channel deposit or the lease cap. */
  limit: bigint;
}

export type ChargeVerdict = { pay: true; units: number } | { pay: false; reason: string };

/**
 * Pay means sign for the streamed total plus `units`. Decline means sign for the streamed total
 * only. The caller has already checked the reply itself: its text, hashes and token count.
 */
export function judgeFinalCharge(receipt: MppStreamReceiptEvent, own: OwnNumbers): ChargeVerdict {
  const decline = (reason: string): ChargeVerdict => ({ pay: false, reason });
  const charge: unknown = receipt.final_charge;
  if (!own.relay)
    return decline("Only a relay can add a final charge, and this host is a verified one.");
  if (!own.rates)
    return decline("The host added a final charge that this request never agreed to.");
  if (!isCharge(charge)) return decline("The host sent incomplete charge details.");
  if (receipt.stopped) return decline("The host added a charge to a stopped reply.");
  if (!sameRates(charge.usage_rates, own.rates))
    return decline("The charge used other rates than the ones agreed before the reply.");
  const { usage } = charge;
  if (usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens > own.bytes + INPUT_SLACK)
    return decline("The host billed more input than this app sent.");
  if (usage.output_tokens > own.maxNewTokens || usage.hidden_thinking_tokens > usage.output_tokens)
    return decline("The host billed a longer reply than this app asked for.");
  const ours = finalChargeFor({
    rates: own.rates,
    price: own.price,
    usage,
    maxNewTokens: own.maxNewTokens,
    streamedUnits: own.streamed,
    remainingUnits: (own.limit - own.priorAmount) / own.price - BigInt(own.streamed),
  });
  if (charge.long_prompt_applied !== ours.longPrompt || BigInt(charge.cost_stroops) !== ours.cost)
    return decline("The charge doesn’t match this app’s own calculation from the agreed rates.");
  const units = BigInt(charge.units);
  if (units > ours.units || BigInt(charge.amount_stroops) !== units * own.price)
    return decline("The host asked for more than the reply cost.");

  const streamed = own.priorAmount + BigInt(own.streamed) * own.price;
  const full = streamed + units * own.price;
  const is = (value: unknown, expected: bigint) => whole(value) && BigInt(value) === expected;
  let adds =
    is(charge.streamed_cumulative_amount_stroops, streamed) &&
    is(receipt.turn_amount_stroops, full - own.priorAmount) &&
    is(receipt.cumulative_amount_stroops, full);
  if (own.priorTokens !== undefined) {
    const tokens = BigInt(own.priorTokens + own.streamed);
    adds &&=
      is(charge.streamed_cumulative_tokens, tokens) &&
      is(receipt.channel_cumulative_tokens, tokens + units) &&
      is(receipt.channel_cumulative_amount_stroops, full) &&
      (is(receipt.tokens_streamed, tokens) || is(receipt.tokens_streamed, tokens + units));
  }
  if (!adds || full > own.limit)
    return decline("The receipt’s totals don’t add up to the reply plus the charge.");
  return { pay: true, units: charge.units };
}

/** The receipt as the app signed it: what every later total and settlement must count. */
export function declinedReceipt(
  receipt: MppStreamReceiptEvent,
  own: Pick<OwnNumbers, "price" | "streamed" | "priorAmount" | "priorTokens">,
): MppStreamReceiptEvent {
  const turn = BigInt(own.streamed) * own.price;
  const total = Number(own.priorAmount + turn);
  return {
    ...receipt,
    turn_amount_stroops: Number(turn),
    cumulative_amount_stroops: total,
    ...(own.priorTokens === undefined
      ? {}
      : {
          channel_cumulative_tokens: own.priorTokens + own.streamed,
          channel_cumulative_amount_stroops: total,
          tokens_streamed: own.priorTokens + own.streamed,
        }),
  };
}

/** The bill of a paid charge, line by line. Only for a charge that passed `judgeFinalCharge`. */
export function chargeLines(charge: FinalCharge) {
  const { usage, usage_rates: rates } = charge;
  const tier = charge.long_prompt_applied && rates.long_prompt ? rates.long_prompt : rates;
  const line = (label: string, tokens: number, rate: number) => {
    const exact = BigInt(tokens) * BigInt(rate);
    return {
      label,
      tokens,
      rate,
      amount: (exact + MILLION / 2n) / MILLION,
      rounded: exact % MILLION !== 0n,
    };
  };
  return [
    line(
      "Visible output",
      usage.output_tokens - usage.hidden_thinking_tokens,
      tier.output_stroops_per_1m,
    ),
    line(
      "Hidden thinking (reported by the provider)",
      usage.hidden_thinking_tokens,
      tier.output_stroops_per_1m,
    ),
    line("Input", usage.input_tokens, tier.input_stroops_per_1m),
    line("Cached input", usage.cache_read_tokens, tier.cache_read_stroops_per_1m),
    ...(usage.cache_write_tokens
      ? [line("Cache storage", usage.cache_write_tokens, tier.cache_write_stroops_per_1m)]
      : []),
  ];
}

// Hosts whose charge the app declined. It pays them nothing more for the rest of this tab.
const DECLINED_KEY = "starcast_declined_hosts";
let declined: Record<string, string> | undefined;

function declinedHosts() {
  if (declined) return declined;
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(DECLINED_KEY) ?? "{}");
    declined = isObject(stored) ? (stored as Record<string, string>) : {};
  } catch {
    declined = {};
  }
  return declined;
}

const hostKey = (host: string) => host.trim().replace(/\/+$/, "");

/** A host is known by its address on the network and, for a vault, by the account it is paid to. */
export function stopPaying(reason: string, ...hosts: (string | undefined)[]) {
  const list = declinedHosts();
  for (const host of hosts) if (host) list[hostKey(host)] = reason;
  try {
    sessionStorage.setItem(DECLINED_KEY, JSON.stringify(list));
  } catch {
    // Without storage the list lasts until the page reloads.
  }
}

/** Why the app no longer pays a host, or undefined. */
export function refusedHost(...hosts: (string | undefined)[]) {
  const list = declinedHosts();
  const host = hosts.map((h) => h && hostKey(h)).find((h) => h && Object.hasOwn(list, h));
  return host
    ? `Starcast declined a charge from this host, so it won’t pay it again in this tab. ${list[host]} Choose another provider.`
    : undefined;
}

/** A plain explanation for the refusals a final charge adds. Nothing is signed for any of them. */
export function chargeRejection(code: string) {
  if (code === "usage_rates_changed")
    return "The relay changed its usage rates, so nothing was sent or signed. Send again to use the new rates.";
  if (code === "final_charge_unpaid")
    return "This relay says another earlier reply still owes its final charge, so it didn’t start this one. Send again to settle it.";
  if (code === "app_update_required")
    return "This relay now requires a final charge that this request didn’t agree to, so nothing was sent or signed. Send again, or reload the page if it repeats.";
  return undefined;
}
