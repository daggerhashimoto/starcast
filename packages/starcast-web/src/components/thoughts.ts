import { needsSafePlainText } from "./PlainText.js";

/** "for 4 seconds". The exact length of a thought under a second means nothing. */
export function spent(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const seconds = Math.round(ms / 1000);
  if (seconds < 2) return ms < 950 ? "for a moment" : "for a second";
  if (seconds < 60) return `for ${seconds} seconds`;
  const rest = seconds % 60;
  return `for ${Math.floor(seconds / 60)} min${rest ? ` ${rest} s` : ""}`;
}

/** How much of the end gets read for its last sentence. */
const TAIL = 420;

/**
 * The last finished sentence of a thought in progress. The seller writes it, and it shows outside
 * `PlainText`. So it stays short, has no controls that reorder text, and is left out where the text is
 * hard to lay out.
 */
export function latestSentence(text: string): string {
  const tail = text.slice(-TAIL).replace(/[\p{Cc}\p{Cf}\p{Cs}\s]+/gu, " ");
  if (needsSafePlainText(tail)) return "";
  return (tail.match(/[^.!?]+[.!?]+(?= |$)/g)?.at(-1) ?? "").trim();
}
