import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ChatMessage, ChatThread } from "../lib/chat.js";
import type { DirectoryOffering } from "../lib/directory.js";
import type { ReasoningEffort } from "../lib/protocol.js";
import { BuyerSession, type SettleResult } from "../lib/session.js";
import { services } from "./services.js";
import type { VaultHook } from "./useVault.js";
import type { WalletHook } from "./useWallet.js";

/** Why the user cannot send right now. */
export type SendBlock =
  | "streaming"
  | "settling"
  /** Nobody is connected. */
  | "no_wallet"
  /** No seller is listed, or the chat's own model is not on sale any more: let the user pick another. */
  | "no_model"
  /** The seller has an address of its own, which this page is not allowed to call. */
  | "seller_unreachable"
  /** `requireE2ee` is on and the seller publishes no encryption key. */
  | "e2ee_unavailable"
  | "no_deposit"
  /** Offer `vault.approveModule()`. */
  | "not_approved";

/**
 * `useV2Chat({ wallet, vault, offerings })`: chats with models, paid per reply out of the vault.
 *
 * - `chats` holds every thread, newest first; `messages` are those of the one on show. They are kept in
 *   `localStorage`, and nothing else is. `isSaved` is false if the browser refused that.
 * - A message of the assistant grows while its `status` is `"streaming"`, with its thoughts apart in
 *   `reasoning`. It ends as `"complete"` with a `receipt`, as `"stopped"`, or as `"error"` with `error`.
 * - `selectedOffering` is the model in use. `selectModel(id)` takes a `DirectoryOffering.id`.
 * - `effort` is how long the model is to think, null for its own setting. It belongs to the chat. Models
 *   without `takesEffort` are not told.
 * - `e2eeActive`: the next message can be read by the seller only. Sellers with a key are always
 *   encrypted to; `requireE2ee` decides whether others may be used at all. It is on after each page load.
 * - `canSend` and `blockedBy` say whether `sendMessage` would do anything, and why not.
 *
 * No action ever rejects.
 */
export interface V2ChatHook {
  chats: ChatThread[];
  activeChat: ChatThread | null;
  activeChatId: string | null;
  messages: ChatMessage[];
  selectedOffering: DirectoryOffering | null;
  selectModel: (offeringId: string) => void;
  effort: ReasoningEffort | null;
  takesEffort: boolean;
  setEffort: (effort: ReasoningEffort | null) => void;
  /** A reply is on its way, maybe to another chat than the one on show. */
  isStreaming: boolean;
  streamingChatId: string | null;
  isSettling: boolean;
  isSaved: boolean;
  e2eeActive: boolean;
  requireE2ee: boolean;
  setRequireE2ee: (required: boolean) => void;
  canSend: boolean;
  blockedBy: SendBlock | null;
  /** Resolves when the reply has ended. */
  sendMessage: (text: string) => Promise<void>;
  /** What the seller wrote until then is billed along with the next message. */
  stopGeneration: () => void;
  /** Has every seller settle now, which returns the unspent reserves to the vault. One result per channel. */
  settleOpenChannels: () => Promise<SettleResult[]>;
  newChat: () => void;
  selectChat: (id: string) => void;
  deleteChat: (id: string) => void;
}

export interface V2ChatOptions {
  wallet: Pick<WalletHook, "active">;
  vault: Pick<VaultHook, "status" | "moduleApproved" | "sessionAuthorized" | "refresh">;
  offerings: DirectoryOffering[];
}

export function useV2Chat({ wallet, vault, offerings }: V2ChatOptions): V2ChatHook {
  const { chats } = services();
  const state = useSyncExternalStore(chats.subscribe, chats.getSnapshot);
  const [requireE2ee, setRequireE2ee] = useState(true);
  const { active } = wallet;

  const session = useMemo(() => {
    if (!active) return null;
    const { config, ledger, directory, records } = services();
    return new BuyerSession({ config, ledger, directory, records, address: active.address, signer: active.session });
  }, [active]);

  // What another tab writes shows up here.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => chats.reload(event.key);
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [chats]);

  const activeChat = state.threads.find((thread) => thread.id === state.activeThreadId) ?? null;
  const selectedOffering = useMemo(() => {
    const wanted = activeChat ? activeChat.offeringId : state.newChatOfferingId;
    if (wanted !== null) return offerings.find((offering) => offering.id === wanted) ?? null;
    return pickDefault(offerings);
  }, [activeChat, state.newChatOfferingId, offerings]);

  const isStreaming = state.streamingThreadId !== null;
  const { status, moduleApproved, sessionAuthorized, refresh } = vault;
  const blockedBy = ((): SendBlock | null => {
    if (isStreaming) return "streaming";
    if (state.isSettling) return "settling";
    if (!session) return "no_wallet";
    if (!selectedOffering) return "no_model";
    if (!selectedOffering.isReachable) return "seller_unreachable";
    if (requireE2ee && !selectedOffering.supportsE2ee) return "e2ee_unavailable";
    // Until the ledger was read, the user may try: the session looks for itself.
    if (status && !status.account) return "no_deposit";
    if (status && !(moduleApproved && sessionAuthorized)) return "not_approved";
    return null;
  })();

  const sendMessage = useCallback(
    async (text: string) => {
      if (blockedBy || !session || !selectedOffering) return;
      await chats.sendMessage(session, selectedOffering, text, { requireE2ee });
      void refresh();
    },
    [blockedBy, session, selectedOffering, chats, requireE2ee, refresh],
  );

  const settleOpenChannels = useCallback(async () => {
    if (!session) return [];
    const results = await chats.settleOpenChannels(session);
    void refresh();
    return results;
  }, [session, chats, refresh]);

  const actions = useMemo(
    () => ({
      selectModel: (offeringId: string) => chats.selectOffering(offeringId),
      setEffort: (effort: ReasoningEffort | null) => chats.selectEffort(effort),
      stopGeneration: () => chats.stopGeneration(),
      newChat: () => chats.newChat(),
      selectChat: (id: string) => chats.selectChat(id),
      deleteChat: (id: string) => chats.deleteChat(id),
    }),
    [chats],
  );

  return {
    chats: state.threads,
    activeChat,
    activeChatId: state.activeThreadId,
    messages: activeChat?.messages ?? NO_MESSAGES,
    selectedOffering,
    effort: activeChat ? activeChat.effort : state.newChatEffort,
    takesEffort: selectedOffering?.offering.supports_reasoning === true,
    isStreaming,
    streamingChatId: state.streamingThreadId,
    isSettling: state.isSettling,
    isSaved: state.isSaved,
    e2eeActive: selectedOffering?.supportsE2ee ?? false,
    requireE2ee,
    setRequireE2ee,
    canSend: blockedBy === null,
    blockedBy,
    sendMessage,
    settleOpenChannels,
    ...actions,
  };
}

const NO_MESSAGES: ChatMessage[] = [];

/** The best seller that can be used as things are. */
function pickDefault(offerings: DirectoryOffering[]): DirectoryOffering | null {
  const usable = offerings.filter((offering) => offering.isReachable && offering.offering.modality === "text");
  const rank = (offering: DirectoryOffering) => (offering.supportsE2ee ? 10 : 0) + (offering.qualityScore ?? 0);
  return usable.sort((a, b) => rank(b) - rank(a))[0] ?? null;
}
