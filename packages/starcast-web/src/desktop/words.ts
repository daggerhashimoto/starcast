/** What the app says when something is in the way, and what it offers to do about it. */

import type { SendBlock } from "../hooks/useV2Chat.js";
import type { ChatError } from "../lib/chat.js";
import type { DemoProvisionStep } from "../lib/wallet.js";

export type Remedy = "add-funds" | "finish-setup" | "allow-payments" | "choose-model" | "reload-models" | "show-reply";

export interface Obstacle {
  text: string;
  remedy: { does: Remedy; label: string } | null;
}

export interface Situation {
  blockedBy: SendBlock | null;
  step: DemoProvisionStep;
  isSettingUp: boolean;
  /** The keychain has the wallet and did not open it. */
  isUnreadable: boolean;
  /** The balance and what sellers hold are both used up. */
  isEmpty: boolean;
  /** USDC has come in and is being added. */
  isAdding: boolean;
  isLoadingModels: boolean;
  /** The directory did not answer. */
  hasDirectoryError: boolean;
  hasModels: boolean;
  /** The reply that is on its way belongs to another chat. */
  isReplyElsewhere: boolean;
}

const obstacle = (text: string, does?: Remedy, label?: string): Obstacle => ({
  text,
  remedy: does && label ? { does, label } : null,
});

const ADD_FUNDS = ["add-funds", "Add Funds…"] as const;
const CHOOSE = ["choose-model", "Choose Model…"] as const;

/** Why nothing can be sent right now. Null if it can, and also while the reason is plain to see. */
export function obstacleTo(state: Situation): Obstacle | null {
  if (state.blockedBy === "streaming") {
    return state.isReplyElsewhere ? obstacle("Another chat is still getting its reply.", "show-reply", "Show It") : null;
  }
  if (state.blockedBy === "settling") return obstacle("Settling payments…");
  if (state.isSettingUp) return obstacle("Setting up your wallet…");
  if (state.isUnreadable) return obstacle("Your wallet didn’t open.", "finish-setup", "Try Again…");
  if (state.isAdding && (state.blockedBy === "no_deposit" || state.isEmpty)) return obstacle("Adding your USDC…");
  if (state.step === "needs_manual_faucet") return obstacle("Add USDC to send your first message.", ...ADD_FUNDS);
  if (state.step !== "ready") return obstacle("Finish the setup to send your first message.", "finish-setup", "Set Up…");
  switch (state.blockedBy) {
    case "no_wallet":
      return obstacle("Finish the setup to send your first message.", "finish-setup", "Set Up…");
    case "no_deposit":
      return obstacle("Add USDC to send your first message.", ...ADD_FUNDS);
    case "not_approved":
      return obstacle("Allow Starcast to pay sellers from your balance.", "allow-payments", "Allow");
    case "no_model":
      if (state.isLoadingModels && !state.hasModels) return null;
      if (state.hasModels) return obstacle("This model is not for sale right now.", ...CHOOSE);
      return obstacle(state.hasDirectoryError ? "Can’t load the models." : "No models are for sale right now.", "reload-models", "Try Again");
    case "seller_unreachable":
      return obstacle("This seller can’t be reached from this app.", ...CHOOSE);
    case "e2ee_unavailable":
      return obstacle("This seller can’t take encrypted chats.", ...CHOOSE);
  }
  return state.isEmpty ? obstacle("Your balance is used up.", ...ADD_FUNDS) : null;
}

/** Why a reply failed, shorter than the library says it and in the words of this app. */
export function replyProblem(error: ChatError): Obstacle {
  switch (error.code) {
    case "no_deposit":
    case "insufficient_funds":
      return obstacle("Your balance is too small for this reply.", ...ADD_FUNDS);
    case "module_not_approved":
    case "session_key_not_authorized":
      return obstacle("Starcast may not pay sellers from your balance yet.", "allow-payments", "Allow");
    case "price_changed":
      return obstacle("The seller changed its price. Check it, then send again.", ...CHOOSE);
    case "wrong_bill":
      return obstacle("The seller’s bill didn’t match its reply, so it wasn’t paid.", ...CHOOSE);
    case "encryption_refused":
      return obstacle(sentence(error.message), ...CHOOSE);
    case "offline":
      return obstacle("The connection was lost.");
    case "overloaded":
      return obstacle("The seller is busy.");
  }
  return obstacle(sentence(error.message));
}

/** One full stop at the end. */
export const sentence = (text: string): string => `${text.trim().replace(/[.\s]+$/, "")}.`;

/** The seven steps of the setup are four for the user. `done` is the part of the bar that is full. */
export function setupProgress(step: DemoProvisionStep): { text: string; done: number } {
  switch (step) {
    case "friendbot":
      return { text: "Making your wallet", done: 0.3 };
    case "trustline":
      return { text: "Making your wallet", done: 0.42 };
    case "faucet":
    case "needs_manual_faucet":
      return { text: "Getting Testnet USDC", done: 0.55 };
    case "depositing":
      return { text: "Adding it to your balance", done: 0.72 };
    case "approving":
      return { text: "Adding it to your balance", done: 0.88 };
    case "ready":
      return { text: "Ready", done: 1 };
  }
  return { text: "Making your wallet", done: 0.15 };
}
