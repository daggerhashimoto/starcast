import type { MppStreamReceiptEvent } from "../types/soroban";

export interface SplitOutput {
  thinking: string;
  answer: string;
  /** True when an inline `<think>` block is still open during streaming. */
  inInlineThink: boolean;
}

/**
 * Remove literal `<think>` / `</think>` wrapper tags that some open-weight
 * reasoning models emit inside structured reasoning chunks.
 */
export function stripThinkTags(text: string): string {
  return text.replace(/<\/?think>/gi, "").trim();
}

/**
 * Fallback parser for models/gateways that embed `<think>...</think>` inline
 * inside plain `token_text` without setting `in_think: true`.
 */
export function splitInlineThinkTags(raw: string): SplitOutput {
  if (!raw) return { thinking: "", answer: "", inInlineThink: false };

  const openMatch = /<think>/i.exec(raw);
  if (!openMatch) {
    return { thinking: "", answer: raw, inInlineThink: false };
  }

  const thinkParts: string[] = [];
  const answerParts: string[] = [];
  let cursor = 0;
  let inInlineThink = false;

  while (cursor < raw.length) {
    const rest = raw.slice(cursor);
    const openIdx = rest.search(/<think>/i);
    if (openIdx === -1) {
      answerParts.push(rest);
      break;
    }
    if (openIdx > 0) answerParts.push(rest.slice(0, openIdx));
    const afterOpen = cursor + openIdx + 7; // "<think>".length
    const closeRel = raw.slice(afterOpen).search(/<\/think>/i);
    if (closeRel === -1) {
      thinkParts.push(raw.slice(afterOpen));
      inInlineThink = true;
      break;
    }
    thinkParts.push(raw.slice(afterOpen, afterOpen + closeRel));
    cursor = afterOpen + closeRel + 8; // "</think>".length
  }

  return {
    thinking: thinkParts.join("\n").trim(),
    answer: answerParts.join("").replace(/^\s+/, ""),
    inInlineThink,
  };
}

/**
 * Accumulates streamed token frames while keeping exact raw text intact for
 * cryptographic `receipt.full_text` / `sha256(full_text)` verification.
 */
export class StreamTextAccumulator {
  private rawFull = "";
  private structuredThinking = "";
  private rawAnswer = "";
  private sawStructuredThink = false;
  private thinkStartMs: number | null = null;
  private thinkDurationMs = 0;
  private currentlyThinking = false;

  push(tokenText: string, inThink: boolean | undefined, elapsedMs: number): void {
    this.rawFull += tokenText;
    if (inThink) {
      this.sawStructuredThink = true;
      if (this.thinkStartMs === null) this.thinkStartMs = Math.max(0, elapsedMs);
      this.thinkDurationMs = Math.max(this.thinkDurationMs, Math.max(0, elapsedMs));
      this.currentlyThinking = true;
      this.structuredThinking += tokenText;
    } else {
      if (this.currentlyThinking) {
        this.thinkDurationMs = Math.max(this.thinkDurationMs, Math.max(0, elapsedMs));
        this.currentlyThinking = false;
      }
      this.rawAnswer += tokenText;
    }
  }

  get fullText(): string {
    return this.rawFull;
  }

  snapshot(): {
    thinking: string;
    answer: string;
    isThinking: boolean;
    thinkingMs: number | undefined;
  } {
    if (this.sawStructuredThink) {
      return {
        thinking: stripThinkTags(this.structuredThinking),
        answer: this.rawAnswer.replace(/^\s+/, ""),
        isThinking: this.currentlyThinking,
        thinkingMs: this.thinkDurationMs > 0 ? this.thinkDurationMs : undefined,
      };
    }
    const parsed = splitInlineThinkTags(this.rawAnswer);
    return {
      thinking: parsed.thinking,
      answer: parsed.answer,
      isThinking: parsed.inInlineThink,
      thinkingMs: parsed.thinking && this.thinkDurationMs > 0 ? this.thinkDurationMs : undefined,
    };
  }

  finalize(receipt: MppStreamReceiptEvent): {
    thinking: string;
    answer: string;
    thinkingMs: number | undefined;
  } {
    const hasSplitFields =
      typeof receipt.think_text === "string" || typeof receipt.answer_text === "string";

    let thinking = "";
    let answer = "";

    if (hasSplitFields) {
      thinking = stripThinkTags(receipt.think_text ?? "");
      answer = (receipt.answer_text ?? "").trim();
      if (!thinking && answer) {
        const inline = splitInlineThinkTags(answer);
        if (inline.thinking) {
          thinking = inline.thinking;
          answer = inline.answer.trim();
        }
      } else if (!thinking && !answer && receipt.full_text) {
        const inline = splitInlineThinkTags(receipt.full_text);
        thinking = inline.thinking;
        answer = inline.answer.trim();
      }
    } else {
      const inline = splitInlineThinkTags(receipt.full_text);
      thinking = inline.thinking;
      answer = inline.answer.trim();
    }

    const duration =
      thinking && this.thinkDurationMs > 0
        ? this.thinkDurationMs
        : thinking && !answer && receipt.elapsed_ms > 0
          ? receipt.elapsed_ms
          : undefined;

    return { thinking, answer, thinkingMs: duration };
  }
}

export function formatThinkingDuration(ms?: number): string {
  if (!ms || !Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.max(100, Math.round(ms / 100) * 100)}ms`;
  const sec = ms / 1000;
  return sec < 10 ? `${sec.toFixed(1)}s` : `${Math.round(sec)}s`;
}
