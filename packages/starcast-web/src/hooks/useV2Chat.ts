import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { type Attachment, type Tray, trayOf } from "../lib/attachments.js";
import type { ChatMessage, ChatThread } from "../lib/chat.js";
import type { DirectoryOffering } from "../lib/directory.js";
import { type DraftQuote, quoteDraft, sameQuote } from "../lib/draft.js";
import { exclusion, offerTerms, restrictions } from "../lib/market.js";
import { type Filter, rulesFor } from "../lib/navigation.js";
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
  | "review_terms"
  | "market_filters"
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
 * - `e2eeActive`: the next message is encrypted to the seller, who may forward it. Sellers with a key are always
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
  selectModel: (id: string | null, outputLimit?: number, filters?: Filter[]) => void;
  filters: Filter[];
  filterProblem: string | null;
  reviewedTerms: string | null;
  reviewTerms: () => void;
  quote: (text: string) => DraftQuote | null;
  outputLimit: number | undefined;
  setOutputLimit: (limit?: number) => void;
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
  /** Resolves false when the displayed quote, chat or attachment state went stale before submission. */
  sendMessage: (text: string, reviewed: DraftQuote | null) => Promise<boolean>;
  /** What the seller wrote until then is billed along with the next message. */
  stopGeneration: () => void;
  /** Has every seller settle now, which returns the unspent reserves to the vault. One result per channel. */
  settleOpenChannels: () => Promise<SettleResult[]>;
  retireChannel: (id: string) => void;
  settleChannel: (id: string) => Promise<SettleResult | null>;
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

const NO_FILTERS: Filter[] = [];

export function useV2Chat({ wallet, vault, relay, offerings }: V2ChatOptions): V2ChatHook {
  const { chats, history, trays, activity } = services();
  const state = useSyncExternalStore(chats.subscribe, chats.getSnapshot);
  const kept = useSyncExternalStore(history.subscribe, history.getSnapshot);
  const files = useSyncExternalStore(trays.subscribe, trays.getSnapshot);
  const [requireE2ee, setRequireE2ee] = useState(true);
  const [wantsSearch, setSearch] = useState(false);
  const [review, setReview] = useState<{ id: string; thread: string | null; terms: string } | null>(null);
  const [draftFilters, setDraftFilters] = useState<Filter[]>(NO_FILTERS);
  const [limitOverride, override] = useState<{ thread: string | null; limit: number | undefined }>();
  const pending = useRef(false);
  const { active } = wallet;

  const session = useMemo(() => {
    if (!active) return null;
    const { config, ledger, directory, records } = services();
    return new BuyerSession({ config, ledger, directory, records, address: active.address, signer: active.session, observe: activity.observe });
  }, [active, activity]);

  // What another tab writes shows up here.
  useEffect(() => {
    const onStorage = async (event: StorageEvent) => {
      const changed = await history.onStorage(event.key);
      if (changed !== undefined) { chats.reload(changed); activity.reload(changed); }
    };
    window.addEventListener("storage", onStorage);
    void history.open().then(() => { chats.reload(); activity.reload(); });
    return () => window.removeEventListener("storage", onStorage);
  }, [chats, history, activity]);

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
    return pickDefault(offerings, requireE2ee);
  }, [wanted, offerings, requireE2ee]);
  const filters = activeChat ? activeChat.selection?.filters ?? NO_FILTERS : draftFilters;
  const outputLimit = limitOverride?.thread === state.activeThreadId ? limitOverride.limit : activeChat?.selection?.outputLimit;
  const setOutputLimit = (limit?: number) => override({ thread: state.activeThreadId, limit });
  const rejected = selectedOffering && filters.length && restrictions(selectedOffering, rulesFor(filters, false), Date.now())
    .find(code => ["tools", "reasoning", "transport", "tee", "local"].includes(code));
  const filterProblem = rejected ? exclusion[rejected] : null;
  const reviewedTerms = selectedOffering && review?.id === selectedOffering.id && review.thread === state.activeThreadId
    ? review.terms : activeChat?.selection?.terms ?? null;
  const reviewTerms = useCallback(() => {
    if (selectedOffering && !filterProblem) setReview({ id: selectedOffering.id, thread: state.activeThreadId, terms: offerTerms(selectedOffering) });
  }, [selectedOffering, filterProblem, state.activeThreadId]);
  // An explicit choice, including the first usable default, is pinned across market refreshes.
  useEffect(() => {
    if (!selectedOffering) return;
    if (wanted === null && !activeChat) chats.selectOffering(selectedOffering.id);
    if (!reviewedTerms) reviewTerms();
  }, [wanted, activeChat, selectedOffering, chats, reviewedTerms, reviewTerms]);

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
  const effort = activeChat ? activeChat.effort : state.newChatEffort;
  const quote = useCallback((text: string) => selectedOffering ? quoteDraft({
    target: selectedOffering, messages, text, files: tray.files, effort, outputLimit, requireE2ee, filters,
    lock: session?.currentLock(selectedOffering.sellerPk) ?? null,
  }) : null, [messages, selectedOffering, session, tray.files, effort, outputLimit, requireE2ee, filters]);
  const { status, moduleApproved, sessionAuthorized, refresh } = vault;
  const blockedBy = ((): SendBlock | null => {
    if (isStreaming) return "streaming";
    if (state.isSettling) return "settling";
    if (wantsRelay) {
      if (!relayModel) return "relay_unavailable";
      if (relay.globalCapReached) return "free_used_up";
      if (!relay.allowance(relayModel)) return "relay_needs_wallet";
      return relay.quota(relayModel)?.turnsLeft === 0 ? "free_used_up" : null;
    }
    if (filterProblem) return "market_filters";
    if (selectedOffering && reviewedTerms && reviewedTerms !== offerTerms(selectedOffering)) return "review_terms";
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
    async (text: string, reviewed: DraftQuote | null) => {
      if (blockedBy || tray.reading.length > 0 || pending.current || chats.getSnapshot() !== state ||
        trays.getSnapshot() !== files || !text.trim() && !tray.files.length) return false;
      const attachments = tray.files;
      pending.current = true;
      try {
        if (relayModel) {
          const before = chats.getSnapshot();
          let proof;
          try { proof = await prove(); } catch { return false; }
          if (chats.getSnapshot() !== before || trays.getSnapshot() !== files) return false;
          trays.replace(trayId, []);
          const onQuota = (quota: FreeQuota) => noteQuota(relayModel, quota);
          await chats.sendFreeMessage(services().relay, relayModel, text, { attachments, search: search === "on", proof, onQuota, observe: activity.observe });
        } else if (session && selectedOffering) {
          if (!sameQuote(reviewed, quote(text))) return false;
          trays.replace(trayId, []);
          await chats.sendMessage(session, selectedOffering, text, { requireE2ee, attachments, outputLimit, approval: reviewed.approval });
          void refresh();
        } else return false;
        return true;
      } finally {
        pending.current = false;
      }
    },
    [blockedBy, tray, trays, trayId, relayModel, prove, noteQuota, search, session, selectedOffering, chats, requireE2ee, refresh,
      activity, quote, outputLimit, state, files],
  );

  const settleOpenChannels = useCallback(async () => {
    if (!session) return [];
    const results = await chats.settleOpenChannels(session);
    if (active) activity.settled(active.address, results);
    void refresh();
    return results;
  }, [session, chats, refresh, activity, active]);

  const settleChannel = useCallback(async (id: string) => {
    if (!session) return null;
    const result = await chats.settleChannel(session, id);
    if (active && result) activity.settled(active.address, [result]);
    void refresh();
    return result;
  }, [session, chats, refresh, activity, active]);

  const actions = useMemo(
    () => ({
      selectModel: (id: string | null, limit?: number, filters: Filter[] = NO_FILTERS) => {
        const current = chats.getSnapshot();
        if (current.activeThreadId !== null && current.threads.some(t => t.id === current.activeThreadId && t.offeringId === id)) return;
        setReview(null);
        setDraftFilters(filters);
        setSearch(false);
        override({ thread: null, limit });
        chats.selectOffering(id);
      },
      setEffort: (effort: ReasoningEffort | null) => chats.selectEffort(effort),
      stopGeneration: () => chats.stopGeneration(),
      newChat: () => { override(undefined); setDraftFilters(NO_FILTERS); chats.newChat(); },
      selectChat: (id: string) => { override(undefined); setReview(null); chats.selectChat(id); },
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
    effort, outputLimit, setOutputLimit, quote, reviewTerms, reviewedTerms, filters, filterProblem,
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
    settleChannel,
    retireChannel: id => session?.retireChannel(id),
    ...actions,
    ...fileActions,
  };
}

const NO_MESSAGES: ChatMessage[] = [];

/** The best seller that can be used as things are. */
function pickDefault(offerings: DirectoryOffering[], encrypted: boolean): DirectoryOffering | null {
  const usable = offerings.filter(item => !restrictions(item, { encrypted }, Date.now()).length);
  const rank = (offering: DirectoryOffering) => (offering.supportsE2ee ? 10 : 0) + (offering.qualityScore ?? 0);
  return usable.sort((a, b) => rank(b) - rank(a))[0] ?? null;
}
