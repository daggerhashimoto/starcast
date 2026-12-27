import type { FreeAllowance, RelayModel } from "../hooks/index.js";
import { number } from "./format.js";

/** What everything that the relay answers is called. */
export const RELAY_LABEL = "Free · Relay (not E2EE)";

export const daily = (allowance: FreeAllowance | null) => allowance ? `${number(allowance.dailyTurns)} free ${allowance.dailyTurns === 1 ? "reply" : "replies"} a day` : "Needs a wallet";
export const replyLimit = (allowance: FreeAllowance | null) => allowance && `up to ${number(allowance.maxTokens)} tokens each`;

/** The one to offer first: for anybody, with web search if there is one, and one that was not altered. */
export function firstFree(models: readonly RelayModel[]): RelayModel | null {
  const rank = (model: RelayModel) => (model.guest ? 4 : 0) + (model.isUncensored ? 0 : 2) + (model.canSearch ? 1 : 0);
  return models.reduce<RelayModel | null>((best, model) => (best && rank(best) >= rank(model) ? best : model), null);
}
