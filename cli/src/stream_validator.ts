/**
 * Shared client-side MPP stream validation, anti-inflation heuristics, tool-call delta
 * sanitization, and final receipt reconciliation used by both `starcast v1-proxy` (`session.ts`)
 * and `starcast stream` (`index.ts`).
 */

import { isDeepStrictEqual } from "node:util";

import {
  MppStreamRejectedError,
  type MppFinalCharge,
  type MppFinalChargeUsage,
  type MppReceiptEvent,
  type MppTokenEvent,
  type MppTokenRates,
  type MppToolCall,
  type MppToolCallDelta,
  type MppUsageRates,
} from "./mpp.js";
import { ZERO_HASH_32_HEX, computeCanonicalResponseHash } from "./voucher.js";

/** Same whitespace set as Python's `str.strip()`, which the gateway applies before hashing. */
export function stripLikeGateway(text: string): string {
  const ws =
    "[\\t-\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]+";
  return text.replace(new RegExp(`^${ws}|${ws}$`, "g"), "");
}

export class VoucherIntegrityError extends Error {
  readonly shouldGracefulStop: boolean;

  constructor(message: string, opts?: { shouldGracefulStop?: boolean }) {
    super(message);
    this.name = "VoucherIntegrityError";
    this.shouldGracefulStop = Boolean(opts?.shouldGracefulStop);
  }
}

export function parseNonNegBigInt(val: unknown, label: string): bigint {
  if (typeof val === "bigint") {
    if (val < 0n) {
      throw new VoucherIntegrityError(`Negative ${label} from provider: ${val}`);
    }
    return val;
  }
  if (typeof val === "number" && Number.isSafeInteger(val) && val >= 0) {
    return BigInt(val);
  }
  throw new VoucherIntegrityError(`Invalid ${label} from provider: ${String(val)}`);
}

/** What is wrong with the parts of a receipt that a voucher commits to, or null. */
export function receiptProblem(
  receipt: MppReceiptEvent,
  streamId: string | null,
): string | null {
  for (const field of ["weights_root", "response_hash", "trace_root"] as const) {
    const value: unknown = receipt[field];
    if (
      typeof value !== "string" ||
      !/^[0-9a-f]{64}$/i.test(value) ||
      value === ZERO_HASH_32_HEX
    ) {
      return `has no valid ${field}`;
    }
  }
  return receipt.stream_id === streamId
    ? null
    : `is for stream ${receipt.stream_id}, not ${streamId}`;
}

// ---------------------------------------------------------------------------
// Final charge (docs/SPEC.md, "Final charge for relay replies"). All integer arithmetic.
// ---------------------------------------------------------------------------

const RATE_KEYS = [
  "input_stroops_per_1m",
  "cache_read_stroops_per_1m",
  "cache_write_stroops_per_1m",
  "output_stroops_per_1m",
] as const;
const CHARGE_COUNTS = [
  "units",
  "amount_stroops",
  "cost_stroops",
  "streamed_cumulative_tokens",
  "streamed_cumulative_amount_stroops",
] as const;
const USAGE_COUNTS = [
  "input_tokens",
  "cache_read_tokens",
  "cache_write_tokens",
  "output_tokens",
  "hidden_thinking_tokens",
] as const;
const PER_MILLION = 1_000_000n;
/** How many more input tokens than bytes sent a relay may bill, for what providers add. */
const INPUT_SLACK_TOKENS = 1_024n;
/** How far a recovered receipt's piece count may exceed the bytes of its reply. */
const RECOVERY_SLACK_BYTES = 64;

/** For a non-negative `a`. */
const ceilDiv = (a: bigint, b: bigint): bigint => (a + b - 1n) / b;

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** Exactly the four rates and `otherKey`: a rate that cannot be read must not be agreed to. */
function isRateTier(value: unknown, otherKey: string): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const tier = value as Record<string, unknown>;
  return (
    Object.keys(tier).length === RATE_KEYS.length + 1 &&
    otherKey in tier &&
    RATE_KEYS.every((key) => isCount(tier[key]))
  );
}

/** Why these published rates must not be agreed to at `price` per token, or null. */
export function usageRatesProblem(value: unknown, price: bigint): string | null {
  if (!isRateTier(value, "long_prompt")) return "its usage_rates are missing or malformed";
  const rates = value as unknown as MppUsageRates;
  const long = rates.long_prompt;
  if (long !== null && !(isRateTier(long, "over_tokens") && isCount(long.over_tokens))) {
    return "its long-prompt rates are incomplete";
  }
  if (BigInt(rates.output_stroops_per_1m) > price * PER_MILLION) {
    return "its output rate is above the price per token";
  }
  for (const tier of long ? [rates, long] : [rates]) {
    if (RATE_KEYS.some((key) => tier[key] > tier.output_stroops_per_1m)) {
      return "an input rate is above the output rate";
    }
  }
  if (long && RATE_KEYS.some((key) => BigInt(long[key]) > BigInt(rates[key]) * 10n)) {
    return "a long-prompt rate is more than 10 times its base rate";
  }
  return null;
}

/**
 * The rates to send with a turn, or undefined to pay for streamed tokens only. Throws when the relay
 * insists on a final charge that must not be agreed to.
 */
export function agreeUsageRates(offer: {
  url: string;
  isRelay: boolean;
  /** The host's advertised `final_charge`. */
  mode: unknown;
  usageRates: unknown;
  price: bigint;
  /** Hosts already logged about, so each is mentioned once. */
  warned: Set<string>;
  log: (line: string) => void;
}): MppUsageRates | undefined {
  if (!offer.isRelay || (offer.mode !== "optional" && offer.mode !== "required")) return undefined;
  const problem = usageRatesProblem(offer.usageRates, offer.price);
  if (!problem) return offer.usageRates as MppUsageRates;
  if (offer.mode === "required") {
    throw new MppStreamRejectedError(
      402,
      `${offer.url} requires a final charge that cannot be agreed to: ${problem}. Nothing was signed. Use another provider.`,
      { errorCode: "final_charge_unusable" },
    );
  }
  if (!offer.warned.has(offer.url)) {
    offer.warned.add(offer.url);
    offer.log(`[charge] Not agreeing to the final charge of ${offer.url}: ${problem}. Paying for streamed tokens only.`);
  }
  return undefined;
}

function ratesFor(
  usageRates: MppUsageRates,
  inputTokens: bigint,
): { rates: MppTokenRates; long: boolean } {
  const long = usageRates.long_prompt;
  return long && inputTokens > BigInt(long.over_tokens)
    ? { rates: long, long: true }
    : { rates: usageRates, long: false };
}

/** What to keep free for a request's input, and the most a reply token can then cost. */
export interface InputReserve {
  stroops: bigint;
  /** Millionths of a unit per reply token. */
  perTokenMillionths: bigint;
}

/** Without `usageRates` nothing is set aside and a token costs `price`. */
export function inputReserve(price: bigint, usageRates?: MppUsageRates, sentBytes = 0): InputReserve {
  const flat = price * PER_MILLION;
  if (!usageRates) return { stroops: 0n, perTokenMillionths: flat };
  const tokens = ceilDiv(BigInt(sentBytes), 3n);
  const { rates } = ratesFor(usageRates, tokens);
  const inputRate = BigInt(Math.max(rates.input_stroops_per_1m, rates.cache_write_stroops_per_1m));
  const outputRate = BigInt(rates.output_stroops_per_1m);
  return {
    stroops: ceilDiv(tokens * inputRate, PER_MILLION),
    perTokenMillionths: outputRate > flat ? outputRate : flat,
  };
}

/** What must be free for a reply of up to `tokens`, input included. */
export function replyBudget(reserve: InputReserve, tokens: number): bigint {
  return reserve.stroops + ceilDiv(BigInt(tokens) * reserve.perTokenMillionths, PER_MILLION);
}

export function affordableReplyTokens(reserve: InputReserve, remaining: bigint): number {
  if (remaining <= reserve.stroops) return 0;
  return Number(((remaining - reserve.stroops) * PER_MILLION) / reserve.perTokenMillionths);
}

/** The charge the spec allows for this usage. */
export function computeFinalCharge(input: {
  usageRates: MppUsageRates;
  usage: Omit<MppFinalChargeUsage, "hidden_thinking_tokens">;
  pricePerTokenStroops: bigint;
  maxNewTokens: number;
  streamedUnits: number;
  /** Units the lease or deposit still covers after the streamed part; null if nothing limits it. */
  remainingUnits: bigint | null;
}) {
  const { usage, pricePerTokenStroops: price, remainingUnits } = input;
  const uncached = BigInt(usage.input_tokens);
  const cacheRead = BigInt(usage.cache_read_tokens);
  const cacheWrite = BigInt(usage.cache_write_tokens);
  const output = BigInt(Math.min(usage.output_tokens, input.maxNewTokens));
  const { rates, long } = ratesFor(input.usageRates, uncached + cacheRead + cacheWrite);
  const costStroops = ceilDiv(
    uncached * BigInt(rates.input_stroops_per_1m) +
      cacheRead * BigInt(rates.cache_read_stroops_per_1m) +
      cacheWrite * BigInt(rates.cache_write_stroops_per_1m) +
      output * BigInt(rates.output_stroops_per_1m),
    PER_MILLION,
  );
  const owed = costStroops - BigInt(input.streamedUnits) * price;
  const unitsBeforeCap = owed > 0n ? ceilDiv(owed, price) : 0n;
  const units =
    remainingUnits !== null && remainingUnits < unitsBeforeCap ? remainingUnits : unitsBeforeCap;
  return { longPromptApplied: long, costStroops, unitsBeforeCap, units, amountStroops: units * price };
}

function isWellFormedCharge(value: unknown): value is MppFinalCharge {
  const charge = value as Record<string, unknown> | null;
  const usage = charge?.usage as Record<string, unknown> | null | undefined;
  if (!charge || !usage) return false;
  return (
    CHARGE_COUNTS.every((key) => isCount(charge[key])) &&
    USAGE_COUNTS.every((key) => isCount(usage[key])) &&
    typeof charge.long_prompt_applied === "boolean"
  );
}

function isToolCall(value: unknown): value is MppToolCall {
  const call = value as Partial<MppToolCall> | null;
  return (
    typeof call?.id === "string" &&
    typeof call.function?.name === "string" &&
    typeof call.function.arguments === "string"
  );
}

/** What checking a reply's final charge later needs. Saved before the request is sent. */
export interface OpenCharge {
  /** Empty until the relay names it: this is saved before the request goes out. */
  streamId: string;
  usageRates: MppUsageRates;
  sentBytes: number;
  pricePerTokenStroops: string;
  /** `meta.max_new_tokens`. */
  replyLimit: number;
  priorTokens: string;
  priorAmountStroops: string;
  /** A checked total is signed. No other receipt counts now: only that voucher may go out again. */
  signed?: boolean;
}

function isOpenCharge(value: unknown): value is OpenCharge {
  const open = value as Partial<OpenCharge> | null | undefined;
  const decimals = [open?.pricePerTokenStroops, open?.priorTokens, open?.priorAmountStroops];
  return (
    typeof open?.streamId === "string" &&
    isCount(open.sentBytes) &&
    isCount(open.replyLimit) &&
    decimals.every((d) => typeof d === "string" && /^\d+$/.test(d)) &&
    BigInt(open.pricePerTokenStroops!) > 0n &&
    usageRatesProblem(open.usageRates, BigInt(open.pricePerTokenStroops!)) === null
  );
}

/** What one lease or channel may still owe. */
export interface OpenCharges {
  /** The last reply that the relay named, if its final charge may still be owed. */
  openCharge: OpenCharge | null;
  /** Requests sent after that reply that got no answer. The relay may have run one of them. */
  unanswered: OpenCharge[];
}

/** From a saved state. A request without an id is an unanswered one wherever the file has it. */
export function readOpenCharges(saved: { openCharge?: unknown; unanswered?: unknown }): OpenCharges {
  const all = [saved.openCharge, saved.unanswered].flat().filter(isOpenCharge);
  return { openCharge: all.find((c) => c.streamId) ?? null, unanswered: all.filter((c) => !c.streamId) };
}

/** `unanswered` plus a request about to go out. Sending the same one again adds nothing. */
export function withRequest(unanswered: OpenCharge[], asked: OpenCharge): OpenCharge[] {
  return unanswered.some((other) => isDeepStrictEqual(other, asked)) ? unanswered : [...unanswered, asked];
}

export type FinalChargeVerdict =
  | {
      pay: true;
      cumTokens: bigint;
      cumAmount: bigint;
      /** The charge alone, and with the streamed part of the turn. */
      amountStroops: bigint;
      turnAmountStroops: bigint;
      usage: MppFinalChargeUsage;
    }
  | { pay: false; reason: string };

export interface StreamTurnValidatorOptions {
  priorTokens: bigint;
  /**
   * Amount already billed before this turn. Defaults to `priorTokens * pricePerTokenStroops`; a
   * vault lease must set it, because its earlier turns may have used models with other prices.
   */
  priorAmountStroops?: bigint;
  maxNewTokens: number;
  pricePerTokenStroops: bigint;
  /** Most that may ever be billed: the channel deposit, or the cap of a vault lease. */
  depositStroops: bigint;
  modelSlot: number;
  weightsRoot: string;
  /** True on Tier B UNVERIFIED_RELAY providers (e.g. Amazon Bedrock). */
  isUnverifiedRelay?: boolean;
  /**
   * Set when the turn agreed to a relay's final charge: the agreed rates, and the bytes of messages
   * and tools that were sent. `maxNewTokens` is the reply limit that was asked for.
   */
  finalCharge?: { usageRates: MppUsageRates; sentBytes: number };
}

export interface ValidatedTokenFrame {
  observedTurnTokens: number;
  expectedCumTokens: bigint;
  expectedCumAmount: bigint;
  textPiece: string;
  sanitizedToolDelta?: MppToolCallDelta;
  sanitizedEvent: MppTokenEvent;
}

export interface ValidatedReceiptResult {
  /** Totals for what was streamed, as counted here. A final charge is never part of them. */
  expectedCumTokens: bigint;
  expectedCumAmount: bigint;
  /** Set when the receipt carries a final charge. */
  finalCharge?: FinalChargeVerdict;
  fullText: string;
  reconstructedToolCalls: MppToolCall[];
  finishReason: "stop" | "length" | "tool_calls";
  committedBytes: number;
}

/** What the final voucher signs: the full total only for a charge that passed every check. */
export function voucherTotals(result: ValidatedReceiptResult): { cumTokens: bigint; cumAmount: bigint } {
  return result.finalCharge?.pay
    ? result.finalCharge
    : { cumTokens: result.expectedCumTokens, cumAmount: result.expectedCumAmount };
}

/**
 * Stateful per-turn validator that verifies every token frame and final receipt BEFORE
 * any off-chain Ed25519 voucher is signed.
 */
export class StreamTurnValidator {
  private readonly opts: StreamTurnValidatorOptions;
  private _observedTurnTokens = 0;
  private _observedPayloadBytes = 0;
  private _toolPayloadBytes = 0;
  private _reasoningPayloadBytes = 0;
  private _consecutiveWhitespaceFrames = 0;
  private _letterFrames = 0;
  private _singleLetterFrames = 0;
  private _splitWordTransitions = 0;
  private _recentPayload = "";
  private readonly _streamedChunks: string[] = [];
  private readonly _toolCallsByIndex = new Map<number, MppToolCall>();
  /** The count of a recovered receipt was taken over, checked by the rules for that. */
  private _adopted = false;

  constructor(opts: StreamTurnValidatorOptions) {
    this.opts = opts;
  }

  get observedTurnTokens(): number {
    return this._observedTurnTokens;
  }

  get observedPayloadBytes(): number {
    return this._observedPayloadBytes;
  }

  get toolPayloadBytes(): number {
    return this._toolPayloadBytes;
  }

  get reasoningPayloadBytes(): number {
    return this._reasoningPayloadBytes;
  }

  /**
   * 1-stroop weighted-unit metering on Tier B Bedrock relays (`pricePerTokenStroops === 1n`)
   * bills in stroop-units rather than 1:1 raw tokens, so unit count can legitimately exceed
   * raw UTF-8 byte count while frame emptiness, whitespace flooding, word-splitting, deposit
   * bounds, and canonical `response_hash` checks remain strictly enforced.
   */
  get usesUnitPricedMetering(): boolean {
    return Boolean(this.opts.isUnverifiedRelay && this.opts.pricePerTokenStroops === 1n);
  }

  private expectedCumulativeAmount(): bigint {
    const { priorTokens, pricePerTokenStroops } = this.opts;
    const prior = this.opts.priorAmountStroops ?? priorTokens * pricePerTokenStroops;
    return prior + BigInt(this._observedTurnTokens) * pricePerTokenStroops;
  }

  /** Validate one SSE `token` frame and update turn accounting. Throws `VoucherIntegrityError` on failure. */
  validateToken(t: MppTokenEvent): ValidatedTokenFrame {
    this._observedTurnTokens += 1;

    const expectedCumTokens = this.opts.priorTokens + BigInt(this._observedTurnTokens);
    const expectedCumAmount = this.expectedCumulativeAmount();

    if (this._observedTurnTokens > this.opts.maxNewTokens) {
      throw new VoucherIntegrityError(
        `Provider emitted ${this._observedTurnTokens} tokens, exceeding turn cap ${this.opts.maxNewTokens}.`,
        { shouldGracefulStop: true },
      );
    }
    if (
      t.turn_tokens !== undefined &&
      (!Number.isSafeInteger(t.turn_tokens) || t.turn_tokens !== this._observedTurnTokens)
    ) {
      throw new VoucherIntegrityError(
        `Inconsistent turn_tokens from provider: reported ${t.turn_tokens}, observed ${this._observedTurnTokens}.`,
      );
    }
    const reportedTokCum = parseNonNegBigInt(t.cumulative_tokens, "cumulative_tokens");
    const reportedTokAmt = parseNonNegBigInt(
      t.cumulative_amount_stroops,
      "cumulative_amount_stroops",
    );
    if (reportedTokCum !== expectedCumTokens) {
      throw new VoucherIntegrityError(
        `Inconsistent cumulative_tokens from provider: reported ${reportedTokCum}, expected ${expectedCumTokens}.`,
      );
    }
    if (reportedTokAmt !== expectedCumAmount) {
      throw new VoucherIntegrityError(
        `Inconsistent cumulative_amount_stroops from provider: reported ${reportedTokAmt}, expected ${expectedCumAmount}.`,
      );
    }
    if (expectedCumAmount > this.opts.depositStroops) {
      throw new VoucherIntegrityError(
        `Provider token cost (${expectedCumAmount}) exceeds channel deposit (${this.opts.depositStroops}).`,
      );
    }

    if (t.token_text !== undefined && typeof t.token_text !== "string") {
      throw new VoucherIntegrityError(
        "Provider emitted non-string token_text; refusing to sign vouchers.",
      );
    }
    const textPiece = t.token_text ?? "";
    let tcFnName = "";
    let tcFnArgs = "";
    let sanitizedToolDelta: MppToolCallDelta | undefined;

    if (t.tool_call_delta !== undefined) {
      const d = t.tool_call_delta as unknown as Record<string, unknown>;
      if (
        !d ||
        typeof d !== "object" ||
        Array.isArray(d) ||
        typeof d.index !== "number" ||
        !Number.isInteger(d.index) ||
        d.index < 0 ||
        d.index >= 64
      ) {
        throw new VoucherIntegrityError("Provider emitted an invalid tool_call_delta index.");
      }
      if (d.type !== undefined && d.type !== "function") {
        throw new VoucherIntegrityError(
          `Provider emitted unsupported tool_call_delta type "${String(d.type)}".`,
        );
      }
      if (d.id !== undefined && typeof d.id !== "string") {
        throw new VoucherIntegrityError("Provider emitted non-string tool_call_delta.id.");
      }
      if (
        d.function !== undefined &&
        (!d.function || typeof d.function !== "object" || Array.isArray(d.function))
      ) {
        throw new VoucherIntegrityError("Provider emitted invalid tool_call_delta.function.");
      }
      const fnObj = d.function as Record<string, unknown> | undefined;
      if (fnObj?.name !== undefined && typeof fnObj.name !== "string") {
        throw new VoucherIntegrityError(
          "Provider emitted non-string tool_call_delta.function.name.",
        );
      }
      if (fnObj?.arguments !== undefined && typeof fnObj.arguments !== "string") {
        throw new VoucherIntegrityError(
          "Provider emitted non-string tool_call_delta.function.arguments.",
        );
      }
      tcFnName = (fnObj?.name as string | undefined) ?? "";
      tcFnArgs = (fnObj?.arguments as string | undefined) ?? "";
      const deltaId = (d.id as string | undefined) ?? "";
      const existing = this._toolCallsByIndex.get(d.index);
      if (!existing) {
        if (d.index !== this._toolCallsByIndex.size) {
          throw new VoucherIntegrityError(
            `Provider emitted non-contiguous tool_call index ${d.index} (expected ${this._toolCallsByIndex.size}).`,
          );
        }
        if (!deltaId) {
          throw new VoucherIntegrityError(
            `Provider emitted tool_call index ${d.index} without an id.`,
          );
        }
        this._toolCallsByIndex.set(d.index, {
          id: deltaId,
          type: "function",
          function: { name: tcFnName, arguments: tcFnArgs },
        });
      } else {
        if (deltaId && deltaId !== existing.id) {
          throw new VoucherIntegrityError(
            `Provider changed tool_call id mid-stream at index ${d.index}.`,
          );
        }
        existing.function.name += tcFnName;
        existing.function.arguments += tcFnArgs;
      }
      // OpenAI clients append `arguments` from every chunk, so never omit it.
      const outFn: { name?: string; arguments: string } = { arguments: tcFnArgs };
      if (tcFnName) outFn.name = tcFnName;
      sanitizedToolDelta = {
        index: d.index,
        ...(deltaId ? { id: deltaId } : {}),
        ...(d.type === "function" ? { type: "function" } : {}),
        function: outFn,
      };
    }

    // Anti-inflation checks run BEFORE delivering tokens or signing vouchers.
    // Count only text + function.name + function.arguments bytes (never metadata id/type).
    const framePayload = textPiece + tcFnName + tcFnArgs;
    const frameBytes = Buffer.byteLength(framePayload, "utf8");
    if (frameBytes === 0) {
      throw new VoucherIntegrityError(
        "Provider emitted an empty billed token frame; refusing to sign vouchers.",
        { shouldGracefulStop: true },
      );
    }
    if (framePayload.trim().length === 0) {
      this._consecutiveWhitespaceFrames += 1;
      if (this._consecutiveWhitespaceFrames > 16) {
        throw new VoucherIntegrityError(
          `Provider emitted ${this._consecutiveWhitespaceFrames} consecutive whitespace-only frames; refusing to sign vouchers.`,
          { shouldGracefulStop: true },
        );
      }
    } else {
      this._consecutiveWhitespaceFrames = 0;
    }

    this._observedPayloadBytes += frameBytes;
    this._toolPayloadBytes += Buffer.byteLength(tcFnName + tcFnArgs, "utf8");
    if (t.in_think && textPiece) {
      this._reasoningPayloadBytes += Buffer.byteLength(textPiece, "utf8");
    }

    if (!this.usesUnitPricedMetering && this._observedTurnTokens > this._observedPayloadBytes) {
      throw new VoucherIntegrityError(
        `Provider billed ${this._observedTurnTokens} tokens for only ${this._observedPayloadBytes} streamed UTF-8 bytes; refusing to sign vouchers.`,
        { shouldGracefulStop: true },
      );
    }

    const candidateWindow = (this._recentPayload + framePayload).slice(-48);
    const trailingHex = /[0-9a-fA-F]+$/.exec(candidateWindow)?.[0] ?? "";
    const inHexRun =
      /^[0-9a-fA-F]+$/.test(framePayload) &&
      trailingHex.length >= 8 &&
      /[0-9]/.test(trailingHex);
    if (/[A-Za-z]/.test(framePayload) && !inHexRun) {
      this._letterFrames += 1;
      if (/^[A-Za-z]$/.test(framePayload)) {
        this._singleLetterFrames += 1;
        if (
          (/[a-z]$/.test(this._recentPayload) && /^[a-z]$/.test(framePayload)) ||
          (/[A-Z]$/.test(this._recentPayload) && /^[A-Z]$/.test(framePayload))
        ) {
          this._splitWordTransitions += 1;
        }
      }
    }
    this._recentPayload = candidateWindow;
    if (
      this._letterFrames >= 32 &&
      this._singleLetterFrames / this._letterFrames > 0.8 &&
      this._singleLetterFrames > 0 &&
      this._splitWordTransitions / this._singleLetterFrames > 0.5
    ) {
      throw new VoucherIntegrityError(
        `Provider appears to be splitting words into single-character billed frames (${this._singleLetterFrames}/${this._letterFrames} single-letter frames); refusing to sign vouchers.`,
        { shouldGracefulStop: true },
      );
    }

    if (textPiece) {
      this._streamedChunks.push(textPiece);
    }
    const sanitizedEvent: MppTokenEvent = {
      ...t,
      token_text: textPiece,
    };
    if (sanitizedToolDelta) {
      sanitizedEvent.tool_call_delta = sanitizedToolDelta;
    } else {
      delete sanitizedEvent.tool_call_delta;
    }

    return {
      observedTurnTokens: this._observedTurnTokens,
      expectedCumTokens,
      expectedCumAmount,
      textPiece,
      sanitizedToolDelta,
      sanitizedEvent,
    };
  }

  /**
   * `validateReceipt` for a receipt that was fetched afterwards, which may count pieces that never
   * arrived. They are taken over only if the whole receipt then checks out; otherwise nothing
   * changes here. `rest` is the part of the reply that was missed, if any.
   */
  validateRecovered(
    receipt: MppReceiptEvent,
    expectedStreamId: string | null,
    opts: { clientAborted?: boolean; replyLimit?: number } = {},
  ): ValidatedReceiptResult & { rest: { text: string; toolCalls: MppToolCallDelta[] } | null } {
    if (!((receipt.turn_tokens ?? 0) > this._observedTurnTokens)) {
      return { ...this.validateReceipt(receipt, expectedStreamId, opts), rest: null };
    }
    const chunks = [...this._streamedChunks];
    const calls = new Map(this._toolCallsByIndex);
    const before = [this._observedTurnTokens, this._toolPayloadBytes] as const;
    try {
      const rest = this.adoptRest(receipt, opts.replyLimit);
      if (typeof rest === "string") {
        throw new VoucherIntegrityError(`The recovered receipt cannot be taken: ${rest}.`);
      }
      return { ...this.validateReceipt(receipt, expectedStreamId, opts), rest };
    } catch (err) {
      this._streamedChunks.splice(0, this._streamedChunks.length, ...chunks);
      this._toolCallsByIndex.clear();
      for (const [index, call] of calls) this._toolCallsByIndex.set(index, call);
      [this._observedTurnTokens, this._toolPayloadBytes] = before;
      this._adopted = false;
      throw err;
    }
  }

  /**
   * Take over the pieces a receipt counts beyond those that arrived, if what did arrive is the
   * beginning of its reply, and the count fits both the reply limit and the reply's size. Returns
   * the missed part, or why not.
   */
  private adoptRest(
    receipt: MppReceiptEvent,
    replyLimit?: number,
  ): { text: string; toolCalls: MppToolCallDelta[] } | string {
    const count: unknown = receipt.turn_tokens;
    const limit = isCount(replyLimit) ? Math.min(replyLimit, this.opts.maxNewTokens) : this.opts.maxNewTokens;
    if (!isCount(count) || count < this._observedTurnTokens) return "it counts fewer pieces than arrived";
    if (count > limit) return "it counts more pieces than the reply limit";

    const full: unknown = receipt.full_text;
    const calls: unknown = receipt.tool_calls ?? [];
    if (typeof full !== "string" || !Array.isArray(calls) || calls.length > 64 || !calls.every(isToolCall)) {
      return "it does not carry the reply";
    }
    const bytes = (text: string) => Buffer.byteLength(text, "utf8");
    const toolBytes = calls.reduce((n, c) => n + bytes(c.function.name) + bytes(c.function.arguments), 0);
    if (count > bytes(full) + toolBytes + RECOVERY_SLACK_BYTES) return "it counts more pieces than its reply holds";

    const raw = this._streamedChunks.join("");
    const arrived = stripLikeGateway(raw);
    const begins = Array.from(this._toolCallsByIndex).every(([index, ours]) => {
      const theirs = calls[index];
      return (
        theirs?.id === ours.id &&
        theirs.function.name.startsWith(ours.function.name) &&
        theirs.function.arguments.startsWith(ours.function.arguments)
      );
    });
    if (!full.startsWith(arrived) || !begins) return "its reply does not begin with what arrived";

    // Leading whitespace arrived but is not part of the gateway's stripped text.
    const lead = arrived ? raw.indexOf(arrived) : raw.length;
    const toolCalls: MppToolCallDelta[] = [];
    calls.forEach((theirs, index) => {
      const ours = this._toolCallsByIndex.get(index);
      const name = theirs.function.name.slice(ours?.function.name.length ?? 0);
      const args = theirs.function.arguments.slice(ours?.function.arguments.length ?? 0);
      if (ours && !name && !args) return;
      toolCalls.push({
        index,
        ...(ours ? {} : { id: theirs.id, type: "function" as const }),
        function: { ...(name ? { name } : {}), arguments: args },
      });
      this._toolCallsByIndex.set(index, {
        id: theirs.id,
        type: "function",
        function: { name: theirs.function.name, arguments: theirs.function.arguments },
      });
    });
    const text = full.slice(raw.length - lead);
    this._streamedChunks.splice(0, this._streamedChunks.length, full);
    this._toolPayloadBytes = toolBytes;
    this._observedTurnTokens = count;
    this._adopted = true;
    return { text, toolCalls };
  }

  /** Validate the final SSE `receipt` against observed frames BEFORE signing the final voucher. */
  validateReceipt(
    receipt: MppReceiptEvent,
    activeStreamId: string | null,
    /** `replyLimit` is `meta.max_new_tokens`, where the relay lowered the limit asked for. */
    opts: { clientAborted?: boolean; replyLimit?: number } = {},
  ): ValidatedReceiptResult {
    const problem = receiptProblem(receipt, activeStreamId);
    if (problem) {
      throw new VoucherIntegrityError(
        `Receipt ${problem}; refusing to sign settlement voucher.`,
      );
    }

    const expectedCumTokens = this.opts.priorTokens + BigInt(this._observedTurnTokens);
    const expectedCumAmount = this.expectedCumulativeAmount();
    // With a final charge the receipt's totals include it, so they are part of checking the charge.
    const charge: unknown = receipt.final_charge ?? null;
    const cumulativeTokens = receipt.channel_cumulative_tokens ?? receipt.lease_cumulative_tokens;
    const reportedCumTokens = parseNonNegBigInt(
      cumulativeTokens ?? receipt.tokens_streamed,
      "receipt cumulative_tokens",
    );
    const reportedCumAmount = parseNonNegBigInt(
      receipt.channel_cumulative_amount_stroops ??
        receipt.lease_cumulative_amount_stroops ??
        receipt.cumulative_amount_stroops,
      "receipt cumulative_amount_stroops",
    );

    if (this._observedTurnTokens > this.opts.maxNewTokens) {
      throw new VoucherIntegrityError(
        `Observed ${this._observedTurnTokens} tokens exceeds turn cap ${this.opts.maxNewTokens}; refusing to sign settlement voucher.`,
      );
    }
    if (
      receipt.turn_tokens !== undefined &&
      receipt.turn_tokens !== this._observedTurnTokens
    ) {
      throw new VoucherIntegrityError(
        `Receipt turn_tokens (${receipt.turn_tokens}) does not match observed tokens (${this._observedTurnTokens}); refusing to sign settlement voucher.`,
      );
    }
    if (
      charge === null &&
      cumulativeTokens === undefined &&
      this.opts.priorTokens === 0n &&
      (!Number.isSafeInteger(receipt.tokens_streamed) ||
        BigInt(receipt.tokens_streamed) !== expectedCumTokens)
    ) {
      throw new VoucherIntegrityError(
        `Receipt tokens_streamed (${receipt.tokens_streamed}) does not match observed tokens (${expectedCumTokens}); refusing to sign settlement voucher.`,
      );
    }
    if (charge === null && reportedCumTokens !== expectedCumTokens) {
      throw new VoucherIntegrityError(
        `Receipt cumulative_tokens (${reportedCumTokens}) does not match expected (${expectedCumTokens}); refusing to sign settlement voucher.`,
      );
    }
    if (charge === null && reportedCumAmount !== expectedCumAmount) {
      throw new VoucherIntegrityError(
        `Receipt cumulative_amount_stroops (${reportedCumAmount}) does not match expected (${expectedCumAmount}); refusing to sign settlement voucher.`,
      );
    }
    if (expectedCumAmount > this.opts.depositStroops) {
      throw new VoucherIntegrityError(
        `Receipt amount (${expectedCumAmount}) exceeds channel deposit (${this.opts.depositStroops}); refusing to sign settlement voucher.`,
      );
    }
    // A relay's root is a hash of its model list and proves nothing. It changes whenever the list does.
    const isSameRoot =
      this.opts.isUnverifiedRelay || receipt.weights_root.toLowerCase() === this.opts.weightsRoot.toLowerCase();
    if (receipt.model_slot !== this.opts.modelSlot || !isSameRoot) {
      throw new VoucherIntegrityError(
        `Receipt is for model slot #${receipt.model_slot} (${receipt.weights_root}), not the verified model; refusing to sign settlement voucher.`,
      );
    }

    const fullText = stripLikeGateway(this._streamedChunks.join(""));
    const reconstructedToolCalls: MppToolCall[] = Array.from(this._toolCallsByIndex.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([, c]) => c);
    const receiptToolCalls = Array.isArray(receipt.tool_calls) ? receipt.tool_calls : [];
    if (receiptToolCalls.length !== reconstructedToolCalls.length) {
      throw new VoucherIntegrityError(
        `Receipt tool_calls count (${receiptToolCalls.length}) does not match streamed tool calls (${reconstructedToolCalls.length}); refusing to sign settlement voucher.`,
      );
    }
    for (let i = 0; i < reconstructedToolCalls.length; i += 1) {
      const got = receiptToolCalls[i];
      const exp = reconstructedToolCalls[i];
      if (
        !got ||
        got.id !== exp.id ||
        (got.type || "function") !== exp.type ||
        got.function?.name !== exp.function.name ||
        got.function?.arguments !== exp.function.arguments
      ) {
        throw new VoucherIntegrityError(
          `Receipt tool_calls[${i}] does not match streamed tool call deltas; refusing to sign settlement voucher.`,
        );
      }
    }

    const expectedResponseHash = computeCanonicalResponseHash(fullText, reconstructedToolCalls);
    if (receipt.response_hash.toLowerCase() !== expectedResponseHash) {
      throw new VoucherIntegrityError(
        reconstructedToolCalls.length > 0
          ? "Receipt response_hash does not match the streamed text and tool calls; refusing to sign settlement voucher."
          : "Receipt response_hash does not match the text that was streamed; refusing to sign settlement voucher.",
      );
    }

    const committedBytes = Buffer.byteLength(fullText, "utf8") + this._toolPayloadBytes;
    const redactedReasoningBlocks =
      this.opts.isUnverifiedRelay &&
      typeof receipt.bedrock_usage?.redacted_reasoning_blocks === "number" &&
      receipt.bedrock_usage.redacted_reasoning_blocks > 0
        ? receipt.bedrock_usage.redacted_reasoning_blocks
        : 0;
    const effectiveCommittedBytes =
      this.opts.isUnverifiedRelay && (this._reasoningPayloadBytes > 0 || redactedReasoningBlocks > 0)
        ? Math.max(committedBytes, this._observedPayloadBytes)
        : committedBytes;
    const unexplained = this._observedTurnTokens > effectiveCommittedBytes + 8;
    if (!this._adopted && !this.usesUnitPricedMetering && unexplained) {
      throw new VoucherIntegrityError(
        `Provider billed ${this._observedTurnTokens} tokens for only ${committedBytes} committed UTF-8 bytes (excess stripped whitespace); refusing to sign settlement voucher.`,
      );
    }

    const clientAborted = Boolean(opts.clientAborted);
    const finishReason: "stop" | "length" | "tool_calls" =
      receipt.stopped || clientAborted
        ? "stop"
        : receipt.finish_reason === "length"
          ? "length"
          : reconstructedToolCalls.length > 0
            ? !receipt.stopped &&
              this._observedTurnTokens >= this.opts.maxNewTokens &&
              receipt.finish_reason !== "tool_calls" &&
              receipt.finish_reason !== "stop"
              ? "length"
              : "tool_calls"
            : receipt.finish_reason === "stop"
              ? "stop"
              : !receipt.stopped && this._observedTurnTokens >= this.opts.maxNewTokens
                ? "length"
                : "stop";

    for (let i = 0; i < reconstructedToolCalls.length; i += 1) {
      const tc = reconstructedToolCalls[i];
      if (
        !tc.function.name.trim() &&
        (finishReason !== "length" || tc.function.arguments.length > 0)
      ) {
        throw new VoucherIntegrityError(
          `Provider emitted tool_call[${i}] with an empty function.name; refusing to sign settlement voucher.`,
        );
      }
    }

    const replyLimit = isCount(opts.replyLimit)
      ? Math.min(opts.replyLimit, this.opts.maxNewTokens)
      : this.opts.maxNewTokens;
    return {
      expectedCumTokens,
      expectedCumAmount,
      ...(charge === null
        ? {}
        : {
            finalCharge: this.checkFinalCharge(
              charge,
              receipt,
              { tokens: reportedCumTokens, amount: reportedCumAmount },
              replyLimit,
            ),
          }),
      fullText,
      reconstructedToolCalls,
      finishReason,
      committedBytes,
    };
  }

  /**
   * The spec's client checks. A problem with the charge is returned, never thrown, so that the
   * streamed part is still paid for.
   */
  private checkFinalCharge(
    charge: unknown,
    receipt: MppReceiptEvent,
    reported: { tokens: bigint; amount: bigint },
    replyLimit: number,
  ): FinalChargeVerdict {
    const decline = (reason: string): FinalChargeVerdict => ({ pay: false, reason });
    const agreed = this.opts.finalCharge;
    if (!this.opts.isUnverifiedRelay) return decline("a verified host may not add a final charge");
    if (!agreed) return decline("this request did not agree to a final charge");
    if (!isWellFormedCharge(charge)) return decline("it is malformed");
    if (!isDeepStrictEqual(charge.usage_rates, agreed.usageRates)) {
      return decline("it is priced at rates that were not agreed to");
    }
    const { usage, units } = charge;
    const input =
      BigInt(usage.input_tokens) + BigInt(usage.cache_read_tokens) + BigInt(usage.cache_write_tokens);
    if (input > BigInt(agreed.sentBytes) + INPUT_SLACK_TOKENS) {
      return decline("it bills more input tokens than the request could hold");
    }
    if (usage.output_tokens > replyLimit) return decline("it bills more output tokens than the reply limit");
    if (usage.hidden_thinking_tokens > usage.output_tokens) {
      return decline("it reports more hidden thinking than output");
    }
    const price = this.opts.pricePerTokenStroops;
    const streamedTokens = this.opts.priorTokens + BigInt(this._observedTurnTokens);
    const streamedAmount = this.expectedCumulativeAmount();
    if (
      BigInt(charge.streamed_cumulative_tokens) !== streamedTokens ||
      BigInt(charge.streamed_cumulative_amount_stroops) !== streamedAmount
    ) {
      return decline("its streamed totals differ from what arrived");
    }
    const own = computeFinalCharge({
      usageRates: agreed.usageRates,
      usage,
      pricePerTokenStroops: price,
      maxNewTokens: replyLimit,
      streamedUnits: this._observedTurnTokens,
      remainingUnits: (this.opts.depositStroops - streamedAmount) / price,
    });
    if (charge.long_prompt_applied !== own.longPromptApplied || BigInt(charge.cost_stroops) !== own.costStroops) {
      return decline("its cost does not match its token counts");
    }
    if (BigInt(units) > own.units) {
      return decline(`it asks for ${units} units where at most ${own.units} are owed`);
    }
    const amountStroops = BigInt(units) * price;
    if (BigInt(charge.amount_stroops) !== amountStroops) {
      return decline("its amount is not its units times the price");
    }
    const cumTokens = streamedTokens + BigInt(units);
    const cumAmount = streamedAmount + amountStroops;
    const turnAmount = BigInt(this._observedTurnTokens) * price + amountStroops;
    if (
      reported.tokens !== cumTokens ||
      reported.amount !== cumAmount ||
      (receipt.turn_amount_stroops !== undefined && receipt.turn_amount_stroops !== Number(turnAmount))
    ) {
      return decline("the receipt's totals are not the streamed totals plus the charge");
    }
    return { pay: true, cumTokens, cumAmount, amountStroops, turnAmountStroops: turnAmount, usage };
  }
}

type ReceiptTerms = Pick<
  StreamTurnValidatorOptions,
  "depositStroops" | "modelSlot" | "weightsRoot" | "isUnverifiedRelay"
>;

/** A validator for a saved reply of which nothing is left here, as after a restart. */
function validatorForOpenCharge(open: OpenCharge, host: ReceiptTerms): StreamTurnValidator {
  return new StreamTurnValidator({
    ...host,
    priorTokens: BigInt(open.priorTokens),
    priorAmountStroops: BigInt(open.priorAmountStroops),
    maxNewTokens: open.replyLimit,
    pricePerTokenStroops: BigInt(open.pricePerTokenStroops),
    finalCharge: { usageRates: open.usageRates, sentBytes: open.sentBytes },
  });
}

/**
 * Check the receipt of an owed charge, fetched after its reply ended early here. Returns why it
 * cannot be taken at all, or the checked result, whose verdict says whether to pay the charge.
 */
function checkOwedReceipt(
  validator: StreamTurnValidator,
  receipt: MppReceiptEvent,
  open: OpenCharge,
  spentStroops: bigint,
): ValidatedReceiptResult | string {
  if (receipt.bait_and_switch_tampered) return "it reports a tampered reply";
  try {
    const checked = validator.validateRecovered(receipt, open.streamId, { replyLimit: open.replyLimit });
    if (!checked.finalCharge) return "it carries no final charge";
    // A later reply would mean that this one was settled already.
    return spentStroops > voucherTotals(checked).cumAmount ? "the running total is past it" : checked;
  } catch (err) {
    if (err instanceof VoucherIntegrityError) return err.message;
    throw err;
  }
}

/**
 * Check an owed reply's receipt against each request that it may belong to, and give the first that
 * fits and says to pay. Every request that may have run is saved, so a receipt that fits none is
 * wrong: the oldest one's result then says why. Null if there is no request to check it against.
 */
export function matchOwedReply(
  receipt: MppReceiptEvent,
  streamId: string,
  requests: OpenCharge[],
  payer: ReceiptTerms & {
    /** What the lease or channel has paid so far. */
    spentStroops: bigint;
    /** What arrived of the reply, if anything is left here. */
    arrived?: StreamTurnValidator | null;
  },
): { open: OpenCharge; checked: ValidatedReceiptResult | string } | null {
  const results = requests.map((asked) => {
    const open = { ...asked, streamId };
    const validator = payer.arrived ?? validatorForOpenCharge(open, payer);
    const checked = checkOwedReceipt(validator, receipt, open, payer.spentStroops);
    const verdict = typeof checked === "string" ? null : checked.finalCharge;
    // Nothing arrived of a request without an id, so even the piece count is only the relay's word.
    // It may also be a reply that was declined before, whose pieces were signed for then.
    return { open, checked: !asked.streamId && verdict?.pay === false ? verdict.reason : checked };
  });
  const paid = results.find(({ checked }) => typeof checked !== "string" && checked.finalCharge?.pay);
  return paid ?? results[0] ?? null;
}
