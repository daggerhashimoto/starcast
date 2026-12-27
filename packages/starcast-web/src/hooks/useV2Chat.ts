import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { type Attachment, type Tray, trayOf } from "../lib/attachments.js";
import type { ChatMessage, ChatThread } from "../lib/chat.js";
import type { DirectoryOffering } from "../lib/directory.js";
import { exportChats } from "../lib/export_chats.js";
import { type FreeQuota, type RelayModel, isRelayId } from "../lib/free_relay.js";
import type { ReasoningEffort } from "../lib/protocol.js";
import { BuyerSession, type SettleResult } from "../lib/session.js";
import { services } from "./services.js";
import type { FreeRelayHook } from "./useFreeRelay.js";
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
  | "not_approved"
  /** The relay is down, or does not offer this model any more. */
  | "relay_unavailable"
  /** The relay answers with this model only for a wallet that signs. */
  | "relay_needs_wallet"
  /** Nothing is left for today. */
  | "free_used_up";

/** What the switch for web search does, and why. Only the relay searches: a seller's GPU does not. */
export type SearchChoice =
  | "on"
  | "off"
  /** Files are in the chat, and their words could end up in a search. */
  | "paused"
  /** The model is a seller's. */
  | "seller"
  /** This relay model cannot search, or the relay does not. */
  | "unavailable";

/**
 * `useV2Chat({ wallet, vault, offerings })`: chats with models, paid per reply out of the vault.
 *
 * - `chats` holds every thread, newest first; `messages` are those of the one on show. They are kept in
 *   `localStorage`, encrypted, unless `keepsHistory` is off. `isSaved` is false if the browser refused that.
 * - A message of the assistant grows while its `status` is `"streaming"`, with its thoughts apart in
 *   `reasoning`. It ends as `"complete"` with a `receipt`, as `"stopped"`, or as `"error"` with `error`.
 * - `selectedOffering` is the model in use. `selectModel(id)` takes a `DirectoryOffering.id`.
 * - `relayModel` is set in its place while a model of the free relay is in use. That takes no wallet and
 *   is not end-to-end encrypted, so it is never picked by default, and `e2eeActive` is false.
 * - `effort` is how long the model is to think, null for its own setting. It belongs to the chat. Models
 *   without `takesEffort` are not told.
 * - `e2eeActive`: the next message can be read by the seller only. Sellers with a key are always
 *   encrypted to; `requireE2ee` decides whether other sellers may be used at all. It is on after each page
 *   load. It does not cover the relay, which the user can only pick by a name that says what it is.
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
  /** The model in use is one of the relay's. */
  usesRelay: boolean;
  /** Null as well while the relay is down. */
  relayModel: RelayModel | null;
  /** Null for the default. */
  selectModel: (id: string | null) => void;
  search: SearchChoice;
  setSearch: (on: boolean) => void;
  /** The files that wait to be sent in this chat. */
  tray: Tray;
  attach: (files: readonly File[]) => void;
  detach: (file: Attachment) => void;
  dismissFileProblems: () => void;
  /** Puts these in the place of those that wait. */
  setFiles: (files: readonly Attachment[]) => void;
  effort: ReasoningEffort | null;
  takesEffort: boolean;
  setEffort: (effort: ReasoningEffort | null) => void;
  /** A reply is on its way, maybe to another chat than the one on show. */
  isStreaming: boolean;
  streamingChatId: string | null;
  isSettling: boolean;
  isSaved: boolean;
  /** Chats outlive the page. */
  keepsHistory: boolean;
  /** Off also removes what was kept. */
  setKeepsHistory: (keep: boolean) => void;
  /** All chats as a JSON file, without any key. */
  exportChats: () => string;
  e2eeActive: boolean;
  requireE2ee: boolean;
  setRequireE2ee: (required: boolean) => void;
  canSend: boolean;
  blockedBy: SendBlock | null;
  /** Sends the files that wait as well. Resolves when the reply has ended. */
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
  relay: FreeRelayHook;
  offerings: DirectoryOffering[];
}

export function useV2Chat({ wallet, vault, relay, offerings }: V2ChatOptions): V2ChatHook {
  const { chats, history, trays } = services();
  const state = useSyncExternalStore(chats.subscribe, chats.getSnapshot);
  const kept = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const files = useSyncExternalStore(trays.subscribe, trays.getSnapshot);
  const [requireE2ee, setRequireE2ee] = useState(true);
  const [wantsSearch, setSearch] = useState(false);
  const { active } = wallet;

  const session = useMemo(() => {
    if (!active) return null;
    const { config, ledger, directory, records } = services();
    return new BuyerSession({ config, ledger, directory, records, address: active.address, signer: active.session });
  }, [active]);

  // What another tab writes shows up here.
  useEffect(() => {
    const onStorage = async (event: StorageEvent) => {
      const changed = await history.onStorage(event.key);
      if (changed !== undefined) chats.reload(changed);
    };
    window.addEventListener("storage", onStorage);
    void history.open().then(() => chats.reload());
    return () => window.removeEventListener("storage", onStorage);
  }, [chats, history]);

  const activeChat = state.threads.find((thread) => thread.id === state.activeThreadId) ?? null;
  const wanted = activeChat ? activeChat.offeringId : state.newChatOfferingId;
  const wantsRelay = isRelayId(wanted);
  const relayModel = relay.models.find((model) => model.id === wanted) ?? null;
  const { loadQuota, noteQuota, prove } = relay;
  useEffect(() => {
    if (relayModel) void loadQuota(relayModel);
  }, [relayModel, loadQuota]);
  const selectedOffering = useMemo(() => {
    if (wanted !== null) return offerings.find((offering) => offering.id === wanted) ?? null;
    return pickDefault(offerings);
  }, [wanted, offerings]);

  const messages = activeChat?.messages ?? NO_MESSAGES;
  const trayId = state.activeThreadId ?? "new";
  const tray = trayOf(files.trays, trayId);
  // Those of an encrypted turn never reach the relay.
  const hasFiles = tray.files.length > 0 || tray.reading.length > 0 || messages.some((m) => m.attachments && !m.encrypted);
  const search = ((): SearchChoice => {
    if (!wantsRelay) return "seller";
    if (!relayModel?.canSearch) return "unavailable";
    return !wantsSearch ? "off" : hasFiles ? "paused" : "on";
  })();

  const isStreaming = state.streamingThreadId !== null;
  const { status, moduleApproved, sessionAuthorized, refresh } = vault;
  const blockedBy = ((): SendBlock | null => {
    if (isStreaming) return "streaming";
    if (state.isSettling) return "settling";
    if (wantsRelay) {
      if (!relayModel) return "relay_unavailable";
      if (!relay.allowance(relayModel)) return "relay_needs_wallet";
      const quota = relay.quota(relayModel);
      return quota && (quota.turnsLeft === 0 || quota.isClosed) ? "free_used_up" : null;
    }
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
      if (blockedBy || tray.reading.length > 0) return;
      const attachments = tray.files;
      if (relayModel) {
        const proof = await prove();
        trays.replace(trayId, []);
        const onQuota = (quota: FreeQuota) => noteQuota(relayModel, quota);
        await chats.sendFreeMessage(services().relay, relayModel, text, { attachments, search: search === "on", proof, onQuota });
      } else if (session && selectedOffering) {
        trays.replace(trayId, []);
        await chats.sendMessage(session, selectedOffering, text, { requireE2ee, attachments });
        void refresh();
      }
    },
    [blockedBy, tray, trays, trayId, relayModel, prove, noteQuota, search, session, selectedOffering, chats, requireE2ee, refresh],
  );

  const settleOpenChannels = useCallback(async () => {
    if (!session) return [];
    const results = await chats.settleOpenChannels(session);
    void refresh();
    return results;
  }, [session, chats, refresh]);

  const actions = useMemo(
    () => ({
      selectModel: (id: string | null) => chats.selectOffering(id),
      setEffort: (effort: ReasoningEffort | null) => chats.selectEffort(effort),
      stopGeneration: () => chats.stopGeneration(),
      newChat: () => chats.newChat(),
      selectChat: (id: string) => chats.selectChat(id),
      deleteChat: (id: string) => chats.deleteChat(id),
      setKeepsHistory: (keep: boolean) => history.setEnabled(keep),
      exportChats: () => exportChats(chats.getSnapshot().threads),
    }),
    [chats, history],
  );
  const fileActions = useMemo(
    () => ({
      attach: (chosen: readonly File[]) => void trays.add(trayId, chosen),
      detach: (file: Attachment) => trays.remove(trayId, file),
      dismissFileProblems: () => trays.dismissProblems(trayId),
      setFiles: (chosen: readonly Attachment[]) => trays.replace(trayId, chosen),
    }),
    [trays, trayId],
  );

  return {
    chats: state.threads,
    activeChat,
    activeChatId: state.activeThreadId,
    messages,
    selectedOffering,
    usesRelay: wantsRelay,
    relayModel,
    search,
    setSearch,
    tray,
    effort: activeChat ? activeChat.effort : state.newChatEffort,
    takesEffort: relayModel ? relayModel.takesEffort : selectedOffering?.offering.supports_reasoning === true,
    isStreaming,
    streamingChatId: state.streamingThreadId,
    isSettling: state.isSettling,
    isSaved: state.isSaved && kept.isSaved,
    keepsHistory: kept.isEnabled,
    e2eeActive: selectedOffering?.supportsE2ee ?? false,
    requireE2ee,
    setRequireE2ee,
    canSend: blockedBy === null,
    blockedBy,
    sendMessage,
    settleOpenChannels,
    ...actions,
    ...fileActions,
  };
}

const NO_MESSAGES: ChatMessage[] = [];

/** The best seller that can be used as things are. */
function pickDefault(offerings: DirectoryOffering[]): DirectoryOffering | null {
  const usable = offerings.filter((offering) => offering.isReachable && offering.offering.modality === "text");
  const rank = (offering: DirectoryOffering) => (offering.supportsE2ee ? 10 : 0) + (offering.qualityScore ?? 0);
  return usable.sort((a, b) => rank(b) - rank(a))[0] ?? null;
}
