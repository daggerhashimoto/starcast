import type { FreeAllowance, FreeRelayHook, RelayModel } from "../hooks/index.js";
import { number } from "./format.js";

export const RELAY_LABEL = "Free";

export const daily = (allowance: FreeAllowance | null) => allowance ? `${number(allowance.dailyTurns)} free ${allowance.dailyTurns === 1 ? "reply" : "replies"} a day` : "Needs a wallet";
export const replyLimit = (allowance: FreeAllowance | null) => allowance && `up to ${number(allowance.maxTokens)} tokens each`;

/** The one to offer first: for anybody, with web search if there is one, and one that was not altered. */
export function firstFree(models: readonly RelayModel[]): RelayModel | null {
  const rank = (model: RelayModel) => (model.guest ? 4 : 0) + (model.isUncensored ? 0 : 2) + (model.canSearch ? 1 : 0);
  return models.reduce<RelayModel | null>((best, model) => (best && rank(best) >= rank(model) ? best : model), null);
}

/** Keep the catalog for existing conversations even when no new free sends are possible. */
export function freeChoices(relay: Pick<FreeRelayHook, "models" | "globalCapReached">) {
  return relay.globalCapReached ? [] : relay.models;
}

export function availableGuest(relay: Pick<FreeRelayHook, "models" | "globalCapReached" | "quota">) {
  return firstFree(freeChoices(relay).filter(model => model.guest && (relay.quota(model)?.turnsLeft ?? model.guest.dailyTurns) > 0));
}
