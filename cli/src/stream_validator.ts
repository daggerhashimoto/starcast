/**
 * Shared client-side MPP stream validation, anti-inflation heuristics, tool-call delta
 * sanitization, and final receipt reconciliation used by both `starcast proxy` (`session.ts`)
 * and `starcast stream` (`index.ts`).
 */

import type {
  MppReceiptEvent,
  MppTokenEvent,
  MppToolCall,
  MppToolCallDelta,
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
  expectedCumTokens: bigint;
  expectedCumAmount: bigint;
  fullText: string;
  reconstructedToolCalls: MppToolCall[];
  finishReason: "stop" | "length" | "tool_calls";
  committedBytes: number;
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

  /** Validate the final SSE `receipt` against observed frames BEFORE signing the final voucher. */
  validateReceipt(
    receipt: MppReceiptEvent,
    activeStreamId: string | null,
    opts: { clientAborted?: boolean } = {},
  ): ValidatedReceiptResult {
    const problem = receiptProblem(receipt, activeStreamId);
    if (problem) {
      throw new VoucherIntegrityError(
        `Receipt ${problem}; refusing to sign settlement voucher.`,
      );
    }

    const expectedCumTokens = this.opts.priorTokens + BigInt(this._observedTurnTokens);
    const expectedCumAmount = this.expectedCumulativeAmount();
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
      cumulativeTokens === undefined &&
      this.opts.priorTokens === 0n &&
      (!Number.isSafeInteger(receipt.tokens_streamed) ||
        BigInt(receipt.tokens_streamed) !== expectedCumTokens)
    ) {
      throw new VoucherIntegrityError(
        `Receipt tokens_streamed (${receipt.tokens_streamed}) does not match observed tokens (${expectedCumTokens}); refusing to sign settlement voucher.`,
      );
    }
    if (reportedCumTokens !== expectedCumTokens) {
      throw new VoucherIntegrityError(
        `Receipt cumulative_tokens (${reportedCumTokens}) does not match expected (${expectedCumTokens}); refusing to sign settlement voucher.`,
      );
    }
    if (reportedCumAmount !== expectedCumAmount) {
      throw new VoucherIntegrityError(
        `Receipt cumulative_amount_stroops (${reportedCumAmount}) does not match expected (${expectedCumAmount}); refusing to sign settlement voucher.`,
      );
    }
    if (expectedCumAmount > this.opts.depositStroops) {
      throw new VoucherIntegrityError(
        `Receipt amount (${expectedCumAmount}) exceeds channel deposit (${this.opts.depositStroops}); refusing to sign settlement voucher.`,
      );
    }
    if (
      receipt.model_slot !== this.opts.modelSlot ||
      receipt.weights_root.toLowerCase() !== this.opts.weightsRoot.toLowerCase()
    ) {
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
    if (!this.usesUnitPricedMetering && this._observedTurnTokens > effectiveCommittedBytes + 8) {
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

    return {
      expectedCumTokens,
      expectedCumAmount,
      fullText,
      reconstructedToolCalls,
      finishReason,
      committedBytes,
    };
  }
}
