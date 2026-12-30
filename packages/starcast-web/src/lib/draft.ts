import { type Attachment, composeMessage } from "./attachments.js";
import { type ChatMessage, prepareRequest } from "./chat.js";
import type { DirectoryOffering } from "./directory.js";
import { exclusion, restrictions } from "./market.js";
import { type Filter, rulesFor } from "./navigation.js";
import type { ReasoningEffort } from "./protocol.js";
import { type CurrentLock, planTurn } from "./turn_budget.js";
import { errorText } from "./validate.js";

export interface DraftInput {
  target: DirectoryOffering;
  messages: ChatMessage[];
  text: string;
  files: readonly Attachment[];
  effort: ReasoningEffort | null;
  requireE2ee: boolean;
  filters?: Filter[];
  outputLimit?: number;
  lock: CurrentLock | null;
}

/** Deliberately excludes wallet state. Setup can change balances but can never change the work. */
export function quoteDraft(input: DraftInput, now = Date.now()) {
  const { target, messages, text, files, effort, requireE2ee, outputLimit, lock } = input;
  try {
    const draft = composeMessage(text.trim(), files);
    const { request, omitted, withheld } = prepareRequest(target, messages, draft, effort, outputLimit);
    const plan = planTurn(target, request, lock);
    if (input.filters?.length) plan.approval.filters = [...input.filters];
    const [reason] = restrictions(target, rulesFor(input.filters ?? [], requireE2ee), now,
      { total_input: plan.estimatedInput, output: request.max_output_tokens, cached_included: 0, cache_write: 0 });
    const error = reason ? exclusion[reason] : plan.exceedsLimit ? "Reduce the message or output limit to fit a 5 USDC channel." : null;
    return { ...plan, error, omitted, withheld, maxOutput: request.max_output_tokens, included: request.messages.length - 1 };
  } catch (error) {
    return { error: errorText(error) };
  }
}

export type DraftQuote = ReturnType<typeof quoteDraft>;
export type PricedDraft = Extract<DraftQuote, { maxOutput: number }>;

/** Reject a stale display even if the output limit and the selected seller still match. */
export function sameQuote(reviewed: DraftQuote | null, current: DraftQuote | null): reviewed is PricedDraft {
  if (!reviewed || !current || reviewed.error || current.error || !("approval" in reviewed) || !("approval" in current)) return false;
  const a = reviewed.approval, b = current.approval;
  return a.terms === b.terms && (a.filters ?? []).join(",") === (b.filters ?? []).join(",") &&
    a.channelId === b.channelId && a.maxTurnStroops === b.maxTurnStroops &&
    a.reviewedLockStroops === b.reviewedLockStroops && reviewed.unconfirmed === current.unconfirmed &&
    a.maxAdditionalLockStroops === b.maxAdditionalLockStroops && reviewed.lockedStroops === current.lockedStroops &&
    reviewed.estimatedNusd === current.estimatedNusd && reviewed.maxOutput === current.maxOutput &&
    reviewed.included === current.included && reviewed.withheld === current.withheld && reviewed.omitted === current.omitted;
}

/** A queued send is valid for exactly this draft, the reviewed rules and the same visible conversation. */
export interface Consent {
  chatId: string | null;
  text: string;
  files: readonly Attachment[];
  messages: readonly ChatMessage[];
  effort: ReasoningEffort | null;
  recipient: string;
  requireE2ee: boolean;
  terms: string;
  output: number;
  search: boolean;
  quote: DraftQuote | null;
}

export function sameConsent(a: Consent, b: Consent): boolean {
  return a.chatId === b.chatId && a.files === b.files && a.messages === b.messages && a.text === b.text &&
    a.effort === b.effort && a.recipient === b.recipient && a.requireE2ee === b.requireE2ee &&
    a.terms === b.terms && a.output === b.output && a.search === b.search &&
    (a.quote === null && b.quote === null || sameQuote(a.quote, b.quote));
}
