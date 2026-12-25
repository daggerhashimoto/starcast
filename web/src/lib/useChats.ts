import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Keypair } from "@stellar/stellar-sdk";
import {
  formatHostLabel,
  formatUsdcMeter as usdc,
  openedToken,
  tokenMoney,
  type TokenMoney,
  isExternalProviderMode,
  isValidContractId,
  isValidPublicKey,
  type UrlConfigOverrides,
} from "../config/contracts";
import {
  MODEL_CATALOG,
  describeGatewayInfo,
  describeModel,
  describeOnChainModel,
  describeRelayModel,
  isUnverifiedRelay,
  normalizeWorkerUrl,
  resolveModelWorkerUrl,
  type ModelDescriptor,
} from "../config/models";
import {
  composeUserMessage,
  toAttachmentMeta,
  type AttachedFile,
  type AttachmentMeta,
} from "./attachments";
import { resolveSystemPrompt } from "./systemPrompt";
import {
  assertHostPaymentToken,
  ContextLengthError,
  fetchMppInfo,
  ZERO_HASH_32_HEX,
  getKeypairEd25519PkHex,
  getNetworkIdHex,
  providerRate,
  removeSensitiveText,
  scanPromptForSecrets,
  stopMppStream,
  StreamRejected,
  fetchMppReceipt,
  FINAL_COST_WAIT_MS,
  syncMppTopUp,
  unlessAborted,
} from "./mpp";
import {
  ChargeError,
  chargeOffer,
  chargeRejection,
  leaseNeed,
  mostFor,
  refusedHost,
  replyRoom,
  sentBytes,
  stopPaying,
} from "./finalCharge";
import { checkOpenReply, named, saveCharge, savedCharge, type OpenReply } from "./unpaid";
import { StreamTextAccumulator } from "./thinking";
import {
  balances,
  billedSoFar,
  billedTokens,
  lastNumber,
  openChatChannel,
  parseDeposit,
  PriceChange,
  replyCap,
  refusesChannel,
  streamTurn,
  voucherQueue,
  withVoucher,
  type Balances,
  type ChatChannel,
  type ChatTurn,
  type TurnSettings,
} from "./mppChat";
import { disputeEvidence, settleChat, type Settlement, type LogTx } from "./mppSettlement";
import {
  invokeMppEmergencyRefund,
  invokeMppTopUp,
  invokeMppVerifyVoucherReadonly,
  probeOpmlJudgeConfig,
} from "./stellar";
import { ensureSpendable, PaymentBalanceError } from "./payment";
import { createSessionSigner } from "./wallet";
import { checkRecoveredChannel, type RecoveryWallets } from "./chatStorage";
import { streamFreeTurn } from "./freeTier";
import { useChatRecovery } from "./useChatRecovery";
import { useFreeTier, type FreeTier } from "./useFreeTier";
import { EARLIER_COST, useVault } from "./useVault";
import { needsNewLease, payLeaseReply, streamVaultTurn } from "./vaultChat";
import { disputeLeaseReply } from "./vaultDispute";
import type {
  ChannelTier,
  ContractConfig,
  MppChatMessage,
  MppInfoResponse,
  MppPriorVoucherPayload,
  MppProbeState,
  MppRelayModelInfo,
  MppSignedVoucher,
  MppStreamChannelRecord,
  MppStreamReceiptEvent,
  OpmlModelConfig,
  OpmlProbeState,
  TxLogEntry,
  WalletSigner,
  WalletState,
} from "../types/soroban";

export interface ModelOption {
  slot: number;
  descriptor: ModelDescriptor;
  workerUrl: string;
  hasCustomEndpoint: boolean;
  onChain: OpmlModelConfig | null;
  liveInfo: MppInfoResponse | null;
  endpointInfo: MppInfoResponse | null;
  endpointError: string | null;
  loading: boolean;
  status: "ready" | "mismatch" | "offline" | "checking";
  priceStroops: bigint | null;
  /** The token `priceStroops` is in: an open channel keeps the token it was opened with. */
  money: TokenMoney;
  selected: boolean;
  boundToChannel: boolean;
}

interface ChatOptions {
  config: ContractConfig;
  urlOverrides: UrlConfigOverrides;
  walletsReady: boolean;
  providerKeypair: Keypair | null;
  wallet: WalletState;
  mppProbe: MppProbeState;
  opmlProbe: OpmlProbeState;
  onSelectModel: (slot: number) => void;
  onSelectRelayModel: (modelId: string) => void;
  onSetModelEndpoint: (slot: number, url: string) => void;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  getVoucherKeypair: () => { keypair: Keypair; label: string };
  recoveryKeys: Omit<RecoveryWallets, "provider"> | null;
  onRestore: (buyer: WalletSigner | undefined, entries: TxLogEntry[]) => void;
  onBalanceRefresh: () => void;
  /** Buy test USDC for the current wallet; a connected wallet asks the user to approve it. */
  onGetTestUsdc: (neededUnits: bigint, status: (msg: string) => void) => Promise<void>;
  onLogTx: (entry: TxLogEntry) => void;
  onReprobeAll: () => void;
  onSettlement: () => void;
}

export const TOP_UP = 20_000_000n;
export const FIRST_VAULT_DEPOSIT = "5";
const initialSettings = { maxTokens: 4096, fraud: false, layer: 29, row: 412 };

export interface Conversation {
  id: number;
  uid: string;
  updatedAt?: number;
  name: string;
  context: Pick<
    ChatTurn,
    "prompt" | "displayPrompt" | "attachments" | "answer" | "thinking" | "thinkingMs" | "modelSlot" | "modelLabel" | "sources"
  >[];
  source?: string;
  recovery?: "check" | "failed";
  channel: ChatChannel | null;
  /** The user chose to pay here, although the model has free replies. */
  paid?: boolean;
  turns: ChatTurn[];
  /**
   * A request on this channel that got no answer, which the relay may still have run and charged.
   * A vault's are on its leases.
   */
  asked?: ChatTurn;
  vouchers: MppSignedVoucher[];
  /** Numbers up to this one may be used, by vouchers that this copy of the chat has lost. */
  usedSeq?: number;
  transactions: TxLogEntry[];
  activityStart?: number;
  settlement: Settlement | null;
  expiredRefund?: { result: MppStreamChannelRecord; after?: Balances };
  contextExceeded?: boolean;
  depositInput: string;
  settings: TurnSettings;
  draft: string;
  attachments: AttachedFile[];
  retry: boolean;
  /** The error is about a charge, which no other notice explains. */
  chargeError?: boolean;
  /** Set when free web search is out of quota or unavailable so the user can send without search. */
  searchError?: {
    code: "free_search_quota_exceeded" | "web_search_unavailable";
    detail: string;
  };
  syncPending: boolean;
  /** `advertised` is the rate the provider listed when it asked for a different one. */
  quote?: { provider: string; change: PriceChange; reviewed: boolean; advertised?: bigint };
  error: string;
  /** Set when the connected wallet could not pay: what it needs, for "Get test USDC". */
  fundsNeeded?: bigint;
}

function isChatClosed(chat: Conversation): boolean {
  return Boolean(chat.settlement?.result || chat.expiredRefund);
}

export function hasOpenChannel(chat: Conversation): boolean {
  return !!chat.channel && !isChatClosed(chat);
}

/** The reply ended before its final cost was in, and its host hasn't answered anything since. */
export function isLeft(turns: ChatTurn[], i = turns.length - 1): boolean {
  const turn = turns[i];
  return (
    !!turn?.open &&
    !turn.receipt &&
    !turns.slice(i + 1).some((t) => t.payment?.workerUrl === turn.payment?.workerUrl)
  );
}

function modelQuoteKey(workerUrl: string, slot: number, relayModel?: string) {
  return `${workerUrl}#${slot}${relayModel ? `#${relayModel}` : ""}`;
}

// A vault chat has no fixed rate, so a newly listed rate replaces an accepted quote.
function currentQuote(previous: Conversation["quote"], advertised: bigint, fromVault: boolean) {
  return fromVault && previous?.reviewed && previous.advertised !== advertised ? undefined : previous;
}

function blank(id: number): Conversation {
  return {
    id,
    uid: crypto.randomUUID(),
    name: "",
    context: [],
    channel: null,
    turns: [],
    vouchers: [],
    transactions: [],
    settlement: null,
    depositInput: "2",
    settings: initialSettings,
    draft: "",
    attachments: [],
    retry: false,
    syncPending: false,
    error: "",
  };
}

/** What this chat has cost so far, across every model it used. */
export function chatCost({ channel, turns, vouchers }: Conversation) {
  if (channel) return BigInt(billedSoFar(turns, vouchers)) * channel.price;
  return turns.reduce((sum, t) => sum + BigInt(billedTokens(t)) * (t.payment?.price ?? 0n), 0n);
}

export const paidFromVault = (chat: Conversation) =>
  !chat.channel && chat.turns.some((t) => t.payment);

/** The address and tier a vault lease would pay, or nothing if this gateway can't take one. */
function vaultHost(
  config: ContractConfig,
  info: MppInfoResponse | null,
): { provider: string; tier: ChannelTier } | undefined {
  const provider = info?.provider_address?.trim();
  if (
    !info?.supports_vault ||
    !config.mppVaultId ||
    info.vault_contract_id !== config.mppVaultId ||
    !provider ||
    !(isValidPublicKey(provider) || isValidContractId(provider)) ||
    (isExternalProviderMode(config) && provider !== config.providerAddress.trim()) ||
    (info.network_id_hex &&
      info.network_id_hex.trim().toLowerCase() !== getNetworkIdHex(config.networkPassphrase))
  )
    return undefined;
  return { provider, tier: isUnverifiedRelay(info) ? "UnverifiedRelay" : "OpmlVerified" };
}

export function channelBalance(chat: Conversation) {
  return chat.channel ? chat.channel.deposit - chatCost(chat) : 0n;
}

/** The token a chat's amounts are in: its channel's, or the payment token without a channel. */
export function chatMoney(channel: ChatChannel | null | undefined, config: ContractConfig) {
  return tokenMoney(channel ? openedToken(channel.config) : config.tokenContractId, config);
}

/** What several channels hold, added up per token: "1.9998 USDC + 2 XLM". */
export function openBalances(chats: Conversation[], config: ContractConfig) {
  const totals = new Map<string, { money: TokenMoney; sum: bigint }>();
  for (const chat of chats) {
    const money = chatMoney(chat.channel, config);
    const sum = (totals.get(money.unit)?.sum ?? 0n) + channelBalance(chat);
    totals.set(money.unit, { money, sum });
  }
  return [...totals.values()]
    .map(({ money, sum }) => `${money.amount(sum)} ${money.unit}`)
    .join(" + ");
}

export function chatTitle(chat: Conversation) {
  if (chat.name) return chat.name;
  const first = chat.turns[0] ?? chat.context[0];
  const rawCheck = first ? first.prompt : composeUserMessage(chat.draft, chat.attachments ?? []);
  if (scanPromptForSecrets(rawCheck).length) return "Private conversation";
  const subject = first
    ? first.displayPrompt?.trim() || first.attachments?.[0]?.name || first.prompt
    : chat.draft.trim() || chat.attachments?.[0]?.name || "";
  // Generate a title locally. Never bill a turn or send a second prompt for a title.
  const intro = subject
    .trim()
    .split(/\n|[.!?]\s/)[0]
    .replace(/^#+\s*|[*`]/g, "")
    .replace(/^(?:(?:hey|hi)(?: starcast)?[ ,!]+)?(?:(?:could|can|would) you |please )+/i, "")
    .replace(/^how (?:do|does) (.+?) work\??$/i, "$1")
    .replace(/\s+/g, " ")
    .trim();
  if (!intro) return chat.channel ? "Channel #" + chat.channel.channelId : "New chat";
  const title = intro[0].toLocaleUpperCase() + intro.slice(1);
  return title.length > 54 ? title.slice(0, 54).replace(/\s+\S*$/, "") + "…" : title;
}

export const continuePrompt =
  "Continue from where you left off without repeating the previous answer.";

// Regenerated answers remain in the signed ledger. Only the latest version of
// that prompt belongs in the context of a subsequent model request.
export function transcript(chat: Conversation, count = chat.turns.length) {
  const context = [...chat.context];
  for (const turn of chat.turns.slice(0, count)) {
    if (!turn.answer.trim()) continue;
    if (turn.action === "regenerate" && context.at(-1)?.prompt === turn.prompt) context.pop();
    context.push({
      prompt: turn.prompt,
      ...(turn.displayPrompt !== undefined ? { displayPrompt: turn.displayPrompt } : {}),
      ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
      answer: turn.answer,
      ...(turn.thinking ? { thinking: turn.thinking } : {}),
      ...(turn.thinkingMs !== undefined ? { thinkingMs: turn.thinkingMs } : {}),
      ...(turn.modelSlot !== undefined ? { modelSlot: turn.modelSlot } : {}),
      ...(turn.modelLabel ? { modelLabel: turn.modelLabel } : {}),
      ...(turn.sources?.length ? { sources: turn.sources } : {}),
    });
  }
  return context;
}

export function useChats(props: ChatOptions) {
  const {
    wallet,
    mppProbe,
    opmlProbe,
    onSelectModel,
    onSelectRelayModel,
    onSetModelEndpoint,
    onLogTx,
    onBalanceRefresh,
    getSignerOrAutoFund,
    getVoucherKeypair,
  } = props;
  const provider = useMemo<WalletSigner>(
    () =>
      props.providerKeypair
        ? createSessionSigner(props.providerKeypair)
        : {
            mode: "session",
            address: props.config.providerAddress,
            signTransactionXdr: async () => {
              throw new Error("Session provider wallet is still initializing.");
            },
          },
    [props.providerKeypair, props.config.providerAddress],
  );
  const wallets = props.recoveryKeys && { ...props.recoveryKeys, provider };
  // The first entry is the selected chat. Each stream retains its own running totals.
  const [chats, setChats] = useState<Conversation[]>(() => [blank(1)]);
  const nextId = useRef(2);
  const readingPositions = useRef(new Map<string, number>());
  const storage = useChatRecovery(
    chats,
    (store) => {
      if (!wallets) return;
      const restored = store.restore(wallets, blank);
      nextId.current = restored.length + 1;
      setChats(restored);
      props.onRestore(
        restored.find((c) => c.recovery)?.channel?.buyer,
        restored
          .flatMap((c) => c.transactions.slice(c.activityStart ?? 0))
          .sort((a, b) => b.timestampIso.localeCompare(a.timestampIso))
          .slice(0, 120),
      );
    },
    props.walletsReady,
  );
  const chat = chats[0];
  const { channel, depositInput, settings: chosen, draft, turns, vouchers, settlement } = chat;
  const attachments = chat.attachments ?? [];
  const [override, setOverride] = useState(false);
  const [webSearch, setWebSearchState] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [streamId, setStreamId] = useState("");
  /** The text is over, stopped here or cut off on the way, and the reply's receipt is still due. */
  const [stopping, setStopping] = useState<"" | "stopped" | "lost">("");
  const [pending, setPending] =
    useState<Pick<ChatTurn, "prompt" | "displayPrompt" | "attachments" | "action">>();
  const [leaving, setLeaving] = useState(false);
  const locked = useRef(false);
  const activeStream = useRef("");
  const streamAbortRef = useRef<AbortController | null>(null);
  // The last reply whose text ended early, and when.
  const ended = useRef({ streamId: "", at: 0 });
  const unsettled = chats.filter(hasOpenChannel).length;
  const closed = isChatClosed(chat);
  const vault = useVault({
    config: props.config,
    wallet,
    store: storage.vaults,
    storageReady: storage.ready,
    lock: locked,
    getSignerOrAutoFund,
    getVoucherKeypair,
    onLogTx,
    onBalanceRefresh,
    onGetTestUsdc: props.onGetTestUsdc,
    settleOwed,
  });
  const [vaultDeposit, setVaultDeposit] = useState(FIRST_VAULT_DEPOSIT);
  // A link can change where payments go. Ask once per page load, even with a funded vault.
  const [trusted, setTrusted] = useState(!props.urlOverrides.hasUntrustedOverride);
  // The user let such a link's host have a free message. That says nothing about paying it.
  const [mayMessage, setMayMessage] = useState(false);
  const trustsHost = trusted || mayMessage;
  const selectedSlot = channel ? channel.model.modelSlot : props.config.opmlModelSlot;
  const activeWorkerUrl = channel
    ? normalizeWorkerUrl(channel.config.opmlWorkerUrl)
    : resolveModelWorkerUrl(props.config, selectedSlot);
  const config = useMemo<ContractConfig>(
    () =>
      channel?.config ?? {
        ...props.config,
        opmlWorkerUrl: activeWorkerUrl,
      },
    [channel, props.config, activeWorkerUrl],
  );
  const activeEndpointProbe =
    mppProbe.endpoints?.[activeWorkerUrl] ??
    (normalizeWorkerUrl(props.config.opmlWorkerUrl) === activeWorkerUrl
      ? {
          loading: mppProbe.infoLoading,
          checked: mppProbe.infoChecked,
          info: mppProbe.mppInfo,
          error: mppProbe.infoError,
          v1Models: undefined,
        }
      : undefined);
  const endpointInfo = activeEndpointProbe?.info ?? null;
  const endpointIsRelay = isUnverifiedRelay(endpointInfo);
  const isRelay = channel ? Boolean(channel.unverifiedRelay) : endpointIsRelay;
  const endpointSlot =
    Number.isInteger(endpointInfo?.model_slot) && (endpointInfo?.model_slot ?? 0) > 0
      ? endpointInfo!.model_slot
      : null;
  const endpointMatchesSlot =
    !!endpointInfo?.ready &&
    (endpointIsRelay || endpointSlot === null || endpointSlot === selectedSlot);
  const info = endpointMatchesSlot ? endpointInfo : null;
  const slotMismatch =
    !closed &&
    !isRelay &&
    endpointInfo?.ready &&
    endpointSlot !== null &&
    endpointSlot !== selectedSlot
      ? describeGatewayInfo(endpointInfo)
      : null;

  const relayModels = useMemo<MppRelayModelInfo[]>(() => {
    if (!isRelay) return [];
    const fromV1 = activeEndpointProbe?.v1Models ?? [];
    const fromInfo = endpointInfo?.models ?? [];
    if (fromV1.length > 0) {
      if (fromInfo.length === 0) return fromV1;
      const infoById = new Map(fromInfo.map((m) => [m.id, m]));
      return fromV1.map((m) => {
        const fallback = infoById.get(m.id);
        if (!fallback) return m;
        return {
          ...m,
          ...(m.supports_reasoning_effort === undefined &&
          fallback.supports_reasoning_effort !== undefined
            ? { supports_reasoning_effort: fallback.supports_reasoning_effort }
            : {}),
          ...(!m.display_name && fallback.display_name ? { display_name: fallback.display_name } : {}),
          ...(m.is_abliterated === undefined && fallback.is_abliterated !== undefined
            ? { is_abliterated: fallback.is_abliterated }
            : {}),
        };
      });
    }
    if (fromInfo.length > 0) return fromInfo;
    if (endpointInfo?.model_id) {
      return [
        {
          id: endpointInfo.model_id,
          alias: endpointInfo.model_id,
          bedrock_model_id: endpointInfo.bedrock_model_id,
          region: endpointInfo.bedrock_region,
          price_per_token_stroops: endpointInfo.price_per_token_stroops,
          max_context_tokens: endpointInfo.max_model_len,
          max_output_tokens: endpointInfo.max_new_tokens_cap,
        },
      ];
    }
    return [];
  }, [isRelay, activeEndpointProbe?.v1Models, endpointInfo]);

  const selectedRelayModel = useMemo<string | undefined>(() => {
    if (!isRelay) return undefined;
    if (channel) return channel.relayModelId ?? channel.model.modelId;
    const requested = props.config.selectedRelayModel?.trim();
    if (requested) {
      const match = relayModels.find((m) => m.id === requested || m.alias === requested);
      if (match) return match.id;
    }
    if (endpointInfo?.model_id) {
      const match = relayModels.find(
        (m) => m.id === endpointInfo.model_id || m.alias === endpointInfo.model_id,
      );
      if (match) return match.id;
      return endpointInfo.model_id;
    }
    return relayModels[0]?.id;
  }, [isRelay, channel, props.config.selectedRelayModel, relayModels, endpointInfo?.model_id]);

  const selectedRelaySpec = useMemo(
    () =>
      selectedRelayModel
        ? relayModels.find((m) => m.id === selectedRelayModel || m.alias === selectedRelayModel)
        : undefined,
    [relayModels, selectedRelayModel],
  );

  const activeModel = useMemo<ModelDescriptor>(() => {
    if (channel) {
      return describeOnChainModel(channel.model, {
        unverifiedRelay: channel.unverifiedRelay,
        bedrockModelId: channel.bedrockModelId,
        region: channel.bedrockRegion,
      });
    }
    if (isRelay && info) {
      if (selectedRelaySpec) return describeRelayModel(selectedRelaySpec, info);
      return describeGatewayInfo(info);
    }
    if (info && endpointSlot !== null) return describeGatewayInfo(info);
    const onChain = opmlProbe.slotModels?.[selectedSlot];
    if (onChain) return describeOnChainModel(onChain);
    return describeModel({ slot: selectedSlot });
  }, [channel, isRelay, info, selectedRelaySpec, endpointSlot, opmlProbe.slotModels, selectedSlot]);

  const modelOptions = useMemo<ModelOption[]>(() => {
    const slotOrder: number[] = [];
    const addSlot = (slot: number | undefined) => {
      if (!slot || !Number.isInteger(slot) || slot < 1 || slotOrder.includes(slot)) return;
      slotOrder.push(slot);
    };
    for (const preset of MODEL_CATALOG) addSlot(preset.slot);
    addSlot(props.config.opmlModelSlot);
    addSlot(channel?.model.modelSlot);
    for (const ep of Object.values(mppProbe.endpoints ?? {})) {
      if (ep.info?.ready) addSlot(ep.info.model_slot);
    }
    return slotOrder.map((slot) => {
      const boundToChannel = channel?.model.modelSlot === slot;
      const workerUrl = boundToChannel
        ? normalizeWorkerUrl(channel!.config.opmlWorkerUrl)
        : resolveModelWorkerUrl(props.config, slot);
      const hasCustomEndpoint = Boolean(props.config.modelEndpoints?.[String(slot)]);
      const ep =
        mppProbe.endpoints?.[workerUrl] ??
        (normalizeWorkerUrl(props.config.opmlWorkerUrl) === workerUrl
          ? {
              loading: mppProbe.infoLoading,
              checked: mppProbe.infoChecked,
              info: mppProbe.mppInfo,
              error: mppProbe.infoError,
            }
          : undefined);
      const onChain =
        (boundToChannel ? channel!.model : undefined) ?? opmlProbe.slotModels?.[slot] ?? null;
      const epInfo = ep?.info ?? null;
      const epSlot =
        Number.isInteger(epInfo?.model_slot) && (epInfo?.model_slot ?? 0) > 0
          ? epInfo!.model_slot
          : null;
      // A vault can pay a relay from any slot. A channel is bound to the slot it was opened for.
      const anySlot = vault.mode === "vault" && isUnverifiedRelay(epInfo);
      const liveInfo =
        epInfo?.ready && (anySlot || epSlot === null || epSlot === slot) ? epInfo : null;
      const liveRate = providerRate(liveInfo);
      const loading = ep ? ep.loading : mppProbe.infoLoading;
      const status: ModelOption["status"] =
        liveRate > 0n
          ? "ready"
          : loading
            ? "checking"
            : epInfo?.ready && epSlot !== null && epSlot !== slot
              ? "mismatch"
              : "offline";
      const descriptor = boundToChannel
        ? describeOnChainModel(channel!.model, {
            unverifiedRelay: channel!.unverifiedRelay,
            bedrockModelId: channel!.bedrockModelId,
            region: channel!.bedrockRegion,
          })
        : liveInfo && epSlot !== null
          ? describeGatewayInfo(liveInfo)
          : onChain
            ? describeOnChainModel(onChain)
            : describeModel({ slot });
      // Keep a revised quote on its own card while the user compares other models.
      const relayId = isUnverifiedRelay(liveInfo) ? descriptor.modelId : undefined;
      const revised =
        chat.quote?.provider === modelQuoteKey(workerUrl, slot, relayId)
          ? currentQuote(chat.quote, liveRate, vault.mode === "vault")
          : undefined;
      const priceStroops = boundToChannel
        ? channel!.price
        : liveRate > 0n
          ? (revised?.change.current ?? liveRate)
          : null;
      return {
        slot,
        descriptor,
        workerUrl,
        hasCustomEndpoint,
        onChain,
        liveInfo,
        endpointInfo: epInfo,
        endpointError: ep?.error ?? null,
        loading,
        status,
        priceStroops,
        money: boundToChannel ? chatMoney(channel, props.config) : tokenMoney(props.config.tokenContractId, props.config),
        selected: slot === selectedSlot,
        boundToChannel,
      };
    });
  }, [channel, props.config, mppProbe, opmlProbe.slotModels, selectedSlot, vault.mode, chat.quote]);

  // One vault pays every provider, so a chat on a relay can move back to a Tier A model elsewhere.
  const otherProviders =
    !channel && isRelay && vault.mode === "vault"
      ? modelOptions.filter((o) => !o.selected && o.workerUrl !== activeWorkerUrl)
      : [];

  const checking =
    !channel && (activeEndpointProbe ? activeEndpointProbe.loading : mppProbe.infoLoading);
  const host = useMemo(() => vaultHost(config, info), [config, info]);
  const vaultChat = paidFromVault(chat);
  // Once a chat has paid, it goes on paying. Before that, only the user can turn free replies off:
  // running out of them must not lead to a charge.
  const { mode: freeMode, tier: freeTier } = useFreeTier({
    workerUrl: activeWorkerUrl,
    info: isRelay ? info : null,
    model: selectedRelaySpec,
    on: !channel && !vaultChat,
    ready: storage.ready,
    trusted: trustsHost,
    wallet: wallet.address ?? "",
    getKey: () => getVoucherKeypair().keypair,
  });
  const pays = chat.paid && !freeTier?.only;
  const free = pays ? undefined : freeTier;
  const webSearchInfo = free?.webSearch;
  const searchExhausted = Boolean(free && webSearchInfo && free.searchLeft === 0);
  useEffect(() => {
    if (!free || !webSearchInfo || searchExhausted) setWebSearchState(false);
  }, [Boolean(free), Boolean(webSearchInfo), searchExhausted]);
  const vaultUsable =
    vault.mode === "vault" && (vault.ready || !vault.status || vault.status === "Closed");
  const fromVault =
    !channel &&
    (vaultChat || (vaultUsable && (info ? !!host && host.provider !== wallet.address : true)));
  const vaultNotice =
    !vaultChat || checking || !info
      ? ""
      : vault.mode === "channel"
        ? "Your vault pays for this chat. Turn vault payments back on, or start a new chat."
        : vault.status === "Exiting"
          ? "Your vault is closing, so it can’t pay for new messages. Start a new chat to use a payment channel."
          : vault.funded && !vault.canSign
            ? "This browser no longer holds the signing key for your vault. Start a new chat to use a payment channel."
            : !host
              ? "This provider doesn’t accept vault payments. Choose another model, or start a new chat to use a payment channel."
              : "";
  const deposit = fromVault
    ? vault.ready
      ? vault.balance
      : parseDeposit(vaultDeposit)
    : (channel?.deposit ?? parseDeposit(depositInput));
  const money = chatMoney(channel, props.config);
  // What a new chat would deposit. A channel in another token says nothing about that.
  const nextDeposit = money.isPayment ? deposit : parseDeposit(depositInput);
  const relayAdvertised =
    isRelay &&
    selectedRelaySpec?.price_per_token_stroops &&
    Number.isSafeInteger(selectedRelaySpec.price_per_token_stroops) &&
    selectedRelaySpec.price_per_token_stroops > 0
      ? BigInt(selectedRelaySpec.price_per_token_stroops)
      : 0n;
  const advertised = relayAdvertised > 0n ? relayAdvertised : providerRate(info);
  const quoteKey = modelQuoteKey(config.opmlWorkerUrl, selectedSlot, selectedRelayModel);
  const lastQuote = chat.quote?.provider === quoteKey ? chat.quote : undefined;
  const quote = currentQuote(lastQuote, advertised, fromVault);
  // A price where there was none is a price increase, so it needs a yes even from a funded vault.
  const offeredFree = useRef(new Set<string>());
  useEffect(() => {
    if (free) offeredFree.current.add(quoteKey);
  }, [!!free, quoteKey]);
  const wasFree =
    !channel &&
    !vaultChat &&
    !chat.paid &&
    (turns.length > 0 || offeredFree.current.has(quoteKey));
  const quoted = advertised ? (quote?.change.current ?? advertised) : 0n;
  const price = channel?.price ?? quoted;
  const offline = !channel && !checking && !slotMismatch && !price;
  const rateLabel = price
    ? `${money.meter(price)} ${money.unit}`
    : checking
      ? "Checking…"
      : slotMismatch
        ? `Slot #${slotMismatch.slot} live`
        : "Unavailable";
  const latest = vouchers.at(-1);
  const lastTurn = turns.at(-1);
  const lastReceipt = useMemo(
    () => [...turns].reverse().find((t) => !!t.receipt && !t.free)?.receipt,
    [turns],
  );
  const total = billedSoFar(turns, vouchers);
  const spent = fromVault ? chatCost(chat) : BigInt(total) * price;
  const remaining = fromVault ? deposit : deposit - spent;
  const tampered = turns.find(
    (t) => t.receipt?.bait_and_switch_tampered && !t.free && !t.dispute?.result,
  )?.receipt;
  const refused = !!channel && !!refusedHost(config.opmlWorkerUrl);
  // A channel's last reply, left before its final cost was in. Settling gets that first.
  const left = channel && !refused && !streamId && isLeft(turns) ? lastTurn : undefined;
  const canSettle = Boolean(tampered || lastReceipt || left);
  const open = channel
    ? !settlement && !chat.expiredRefund && !chat.recovery
    : vaultChat
      ? !vaultNotice
      : !!free || turns.length > 0;
  // Only a funded vault may pay without another confirmation, and not for what was free so far.
  const needsReview =
    !channel && !(free ? trustsHost : fromVault && vault.ready && trusted && !wasFree);
  const gatewayCap =
    info?.max_new_tokens_cap &&
    Number.isInteger(info.max_new_tokens_cap) &&
    info.max_new_tokens_cap > 0
      ? info.max_new_tokens_cap
      : 2048;
  const relayOutputCap =
    selectedRelaySpec?.max_output_tokens &&
    Number.isInteger(selectedRelaySpec.max_output_tokens) &&
    selectedRelaySpec.max_output_tokens > 0
      ? selectedRelaySpec.max_output_tokens
      : undefined;
  const maxTokensCap = Math.min(
    gatewayCap,
    relayOutputCap ?? gatewayCap,
    free?.limit.tokens || gatewayCap,
  );
  // Keep what was chosen: this host's cap may still be loading, and the next host's may be higher.
  const settings = { ...chosen, maxTokens: Math.min(chosen.maxTokens, maxTokensCap) };
  const systemPrompt = useMemo(
    () =>
      resolveSystemPrompt(settings.systemPromptMode, settings.customSystemPrompt, {
        modelId: isRelay ? selectedRelayModel : activeModel.modelId,
        modelName: activeModel.name,
        provider: isRelay ? selectedRelaySpec?.provider : undefined,
      }),
    [
      settings.systemPromptMode,
      settings.customSystemPrompt,
      isRelay,
      selectedRelayModel,
      selectedRelaySpec?.provider,
      activeModel.modelId,
      activeModel.name,
    ],
  );
  const composedDraft = useMemo(
    () => composeUserMessage(draft, attachments),
    [draft, attachments],
  );
  const hasUserInput = Boolean(draft.trim() || attachments.length);
  const messages = useMemo(() => {
    const history: MppChatMessage[] = [];
    if (systemPrompt) history.push({ role: "system", content: systemPrompt });
    for (const turn of transcript(chat)) {
      history.push(
        { role: "user", content: turn.prompt },
        { role: "assistant", content: turn.answer },
      );
    }
    return [...history, { role: "user" as const, content: composedDraft }];
  }, [systemPrompt, turns, chat.context, composedDraft]);
  const findings = useMemo(
    () => (busy ? [] : scanPromptForSecrets(messages.map((m) => m.content).join("\n"))),
    [messages, busy],
  );
  const sensitiveAttachmentIds = useMemo(
    () =>
      busy
        ? []
        : attachments
            .filter((file) => scanPromptForSecrets(file.text).length > 0)
            .map((file) => file.id),
    [attachments, busy],
  );
  const draftHasSecrets = useMemo(
    () => (busy ? false : scanPromptForSecrets(draft).length > 0),
    [draft, busy],
  );
  const inHistory = useMemo(
    () =>
      !!findings.length &&
      !!scanPromptForSecrets(
        messages
          .slice(0, -1)
          .map((m) => m.content)
          .join("\n"),
      ).length,
    [findings, messages],
  );
  const guarded = !!findings.length && !override;
  useEffect(() => setOverride(false), [quoteKey]);
  const maxLayers = Math.max(1, activeModel.numLayers);
  const maxDim = Math.max(1, activeModel.dModel);
  useEffect(() => {
    if (isRelay && settings.fraud) {
      patch((c) => ({ settings: { ...c.settings, fraud: false } }));
    }
  }, [isRelay, settings.fraud]);
  useEffect(() => {
    if (channel) return;
    const clampedLayer = Math.min(settings.layer, maxLayers - 1);
    const clampedRow = Math.min(settings.row, maxDim - 1);
    if (clampedLayer !== settings.layer || clampedRow !== settings.row) {
      patch((c) => ({ settings: { ...c.settings, layer: clampedLayer, row: clampedRow } }));
    }
  }, [channel, maxLayers, maxDim, settings.layer, settings.row]);
  const available =
    storage.ready &&
    !storage.blocked &&
    !chat.recovery &&
    !busy &&
    !vault.busy &&
    !wallet.busy &&
    (free
      ? !free.blocked
      : (!fromVault || (vault.loaded && !vaultNotice)) &&
        (!quote || quote.reviewed) &&
        remaining >= price) &&
    !settlement &&
    !chat.expiredRefund &&
    !chat.syncPending &&
    !offline &&
    !slotMismatch &&
    !checking &&
    Number.isInteger(settings.maxTokens) &&
    settings.maxTokens >= 1 &&
    (!settings.fraud ||
      (!isRelay &&
        Number.isInteger(settings.layer) &&
        settings.layer >= 0 &&
        settings.layer < maxLayers &&
        Number.isInteger(settings.row) &&
        settings.row >= 0 &&
        settings.row < maxDim));

  const canSend = available && !guarded && hasUserInput;
  const canQuickFollowup =
    available &&
    !needsReview &&
    !!free &&
    !free.blocked &&
    free.left !== 0 &&
    !inHistory;
  const canRepeat =
    available &&
    !needsReview &&
    !!(channel || vaultChat || free) &&
    !!lastTurn?.receipt &&
    !!lastTurn.answer &&
    !settings.fraud &&
    !inHistory;
  const warnOnExit =
    busy || !!vault.busy || unsettled > 0 || (storage.unavailable && vault.funded);
  useEffect(() => {
    if (!warnOnExit) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [warnOnExit]);

  function patch(changes: Partial<Conversation> | ((c: Conversation) => Partial<Conversation>)) {
    setChats((prev) =>
      prev.map((c) => {
        if (c.id !== chat.id) return c;
        const next = typeof changes === "function" ? changes(c) : changes;
        const touchesContent =
          "turns" in next ||
          "settlement" in next ||
          "expiredRefund" in next ||
          ("draft" in next && Boolean(next.draft?.trim()));
        return {
          ...c,
          ...next,
          ...(touchesContent && !("updatedAt" in next) ? { updatedAt: Date.now() } : {}),
        };
      }),
    );
  }
  const modelId = isRelay ? selectedRelayModel : activeModel.modelId;
  const agreedPrice = useMemo(() => {
    for (const c of chats)
      for (const { payment } of [...c.turns].reverse())
        if (payment?.workerUrl === config.opmlWorkerUrl && payment.model.modelId === modelId)
          return payment.price;
    return undefined;
  }, [chats, config.opmlWorkerUrl, modelId]);
  function edit(draft: string) {
    setOverride(false);
    patch({ draft, error: "", retry: false, contextExceeded: false, searchError: undefined });
  }
  function setWebSearch(enabled: boolean) {
    if (!free || !webSearchInfo || searchExhausted) {
      setWebSearchState(false);
      return;
    }
    setWebSearchState(enabled);
    patch({ searchError: undefined });
  }
  function attachFiles(files: AttachedFile[]) {
    if (!files.length) return;
    setOverride(false);
    patch((c) => ({
      attachments: [...(c.attachments ?? []), ...files],
      error: "",
      retry: false,
      contextExceeded: false,
    }));
  }
  function removeAttachment(id: string) {
    setOverride(false);
    patch((c) => ({
      attachments: (c.attachments ?? []).filter((f) => f.id !== id),
      error: "",
      retry: false,
      contextExceeded: false,
    }));
  }
  function clearComposer() {
    setOverride(false);
    patch({ draft: "", attachments: [], error: "", retry: false, contextExceeded: false });
  }
  function removeSensitiveItems() {
    const bad = new Set(sensitiveAttachmentIds);
    const cleanedDraft = draftHasSecrets ? removeSensitiveText(draft) : draft;
    setOverride(false);
    patch((c) => ({
      draft: cleanedDraft,
      attachments: (c.attachments ?? []).filter((f) => !bad.has(f.id)),
      error: "",
      retry: false,
      contextExceeded: false,
    }));
  }
  useEffect(() => {
    if (chat.recovery !== "check" || !channel) return;
    let cancelled = false;
    const check = async () => {
      await checkRecoveredChannel(channel, settlement);
      return storage.store?.reclaim(chat);
    };
    void check().then(
      (missed) => {
        if (!cancelled) patch({ ...missed, recovery: undefined });
      },
      () => {
        if (!cancelled) patch({ recovery: "failed" });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [chat.id, chat.recovery, channel, settlement]);
  function change(fields: Partial<TurnSettings>) {
    patch((c) => ({ settings: { ...c.settings, ...fields } }));
  }
  function patchChat(id: number, changes: (c: Conversation) => Partial<Conversation>) {
    setChats((prev) => prev.map((c) => (c.id === id ? { ...c, ...changes(c) } : c)));
  }
  function noteVoucher(v: MppSignedVoucher) {
    patch((c) => ({ vouchers: withVoucher(c.vouchers, v) }));
  }
  function setSettlement(settlement: Settlement) {
    patch({ settlement });
  }
  function selectChat(id: number) {
    const found = chats.find((c) => c.id === id);
    if (locked.current || !found || found === chat) return;
    setOverride(false);
    setWebSearchState(false);
    setChats((prev) => [found, ...prev.filter((c) => c.id !== id)]);
  }
  const newChat = useCallback(() => {
    if (locked.current) return;
    const id = nextId.current++;
    setOverride(false);
    setWebSearchState(false);
    setChats((prev) => {
      const empty = prev.find(
        (c) =>
          !c.channel &&
          !c.turns.length &&
          !c.context.length &&
          !c.draft.trim() &&
          !(c.attachments?.length) &&
          !c.name,
      );
      if (!empty) return [blank(id), ...prev];
      return [empty, ...prev.filter((c) => c.id !== empty.id)];
    });
  }, []);
  function branch(through: number) {
    if (locked.current || through < 1 || through > turns.length) return;
    const next = blank(nextId.current++);
    next.updatedAt = Date.now();
    next.context = transcript(chat, through);
    next.source = chatTitle(chat);
    next.settings = { ...chosen, fraud: false };
    setOverride(false);
    setWebSearchState(false);
    setChats((prev) => [next, ...prev]);
  }
  function selectModel(slot: number) {
    if (locked.current) return;
    onSelectModel(slot);
  }
  function setModelEndpoint(slot: number, url: string) {
    if (locked.current) return;
    onSetModelEndpoint(slot, url);
  }
  function newChatWithModel(slot: number) {
    if (locked.current) return;
    onSelectModel(slot);
    newChat();
  }
  function branchWithModel(slot: number) {
    if (locked.current) return;
    onSelectModel(slot);
    if (turns.length > 0) branch(turns.length);
  }
  function selectRelayModel(modelId: string) {
    if (locked.current) return;
    // What went wrong with a free reply was about the model it came from.
    if (free && modelId !== selectedRelayModel)
      patch({ error: "", retry: false, contextExceeded: false });
    onSelectRelayModel(modelId);
  }
  function newChatWithRelayModel(modelId: string) {
    if (locked.current) return;
    onSelectRelayModel(modelId);
    newChat();
  }
  function branchWithRelayModel(modelId: string) {
    if (locked.current) return;
    onSelectRelayModel(modelId);
    if (turns.length > 0) branch(turns.length);
  }
  function removeChat(id: number) {
    const removed = chats.find((c) => c.id === id);
    if (locked.current || !removed || hasOpenChannel(removed)) return;
    readingPositions.current.delete(removed.uid);
    setOverride(false);
    const rest = chats.filter((c) => c.id !== id);
    setChats(rest.length ? rest : [blank(nextId.current++)]);
  }
  function renameChat(id: number, name: string) {
    setChats((prev) =>
      prev.map((c) =>
        c.id === id ? { ...c, name: name.trim().slice(0, 80), updatedAt: Date.now() } : c,
      ),
    );
  }

  const log: LogTx = (contract, method, meta, summary, context) => {
    const entry: TxLogEntry = {
      ...meta,
      channelId: channel?.channelId,
      ...context,
      id: meta.txHash ?? crypto.randomUUID(),
      contract,
      method,
      summary,
      contractId:
        contract === "opml-judge"
          ? config.opmlJudgeId
          : contract === "mpp-vault"
            ? (config.mppVaultId ?? "")
            : config.mppChannelId,
      status: meta.mode === "simulate" ? "SIMULATED" : "SUCCESS",
    };
    onLogTx(entry);
    if (meta.txHash) patch((c) => ({ transactions: [...c.transactions, entry] }));
  };

  async function run(action: () => Promise<void>) {
    if (locked.current || wallet.busy || chat.recovery || storage.blocked) return false;
    locked.current = true;
    setBusy(true);
    patch({
      error: "",
      chargeError: false,
      contextExceeded: false,
      searchError: undefined,
      fundsNeeded: undefined,
    });
    try {
      await action();
      return true;
    } catch (e) {
      if (e instanceof PaymentBalanceError) {
        patch({ error: e.message, fundsNeeded: e.neededUnits });
        return false;
      }
      if (e instanceof PriceChange) {
        patch({ quote: { provider: quoteKey, change: e, reviewed: false, advertised } });
        if (fromVault) props.onReprobeAll();
        return false;
      }
      if (e instanceof ContextLengthError) {
        patch({ contextExceeded: true, error: e.message });
        return false;
      }
      if (free && e instanceof StreamRejected) {
        if (e.code === "free_search_quota_exceeded" || e.code === "web_search_unavailable") {
          free.note(e.freeQuota);
          setWebSearchState(false);
          patch({
            searchError: { code: e.code, detail: e.message },
            error: "",
            retry: false,
          });
          return false;
        }
        // The notice for a used-up allowance says all there is to say about that.
        const quota = free.note(e.freeQuota);
        patch({ error: quota && !quota.left[quota.mode] ? "" : e.message });
        if (!quota) props.onReprobeAll();
        return false;
      }
      const refused = e instanceof StreamRejected ? chargeRejection(e.code) : undefined;
      if (refused) {
        patch({ error: refused, chargeError: true });
        // The next message reads the host's rates afresh.
        props.onReprobeAll();
        return false;
      }
      const message = e instanceof Error ? e.message : String(e);
      patch({
        chargeError: e instanceof ChargeError,
        error:
          message === "Failed to fetch" || message === "Load failed"
            ? "Connection failed. Check the provider and Stellar RPC in Settings, then retry."
            : message,
      });
      return false;
    } finally {
      locked.current = false;
      activeStream.current = "";
      streamAbortRef.current = null;
      setBusy(false);
      setStatus("");
      setStreamId("");
      setStopping("");
      setPending(undefined);
    }
  }

  const settleUnpaid: typeof payUnpaid = (refusal, ...rest) =>
    payUnpaid(refusal, ...rest).finally(() =>
      storage.store?.releaseDebt(refusal.unpaid?.streamId),
    );

  /**
   * Pays, or declines, the earlier reply a relay says still owes its final charge, checked against
   * what was written down about it. Returns this chat's replies as they now stand, and its requests
   * without an answer less the one just refused, which didn't run. Throws when the message can't be
   * sent again.
   */
  async function payUnpaid(
    refusal: StreamRejected,
    here: Pick<Conversation, "turns" | "asked"> & Partial<Pick<Conversation, "channel">>,
    hereQueue?: ReturnType<typeof voucherQueue>,
    workerUrl = normalizeWorkerUrl(config.opmlWorkerUrl),
    stopped?: () => boolean,
  ): Promise<Pick<Conversation, "turns" | "asked">> {
    const { streamId: unpaid, amount } = refusal.unpaid ?? {};
    const owes = `This relay says an earlier reply still owes ${
      Number.isSafeInteger(amount) ? `${usdc(BigInt(amount!))} USDC` : "a final charge"
    }`;
    const nothing = "Nothing was signed. Choose another provider.";
    if (!unpaid) throw new ChargeError(`${owes}, but didn’t say for which reply. ${nothing}`);
    const lost = new ChargeError(
      `${owes}, but this tab doesn’t have what it needs to check that reply. Nothing was signed. If you sent it from another open tab, send a message there, or choose another provider.`,
    );
    // The key is shared, so the reply may belong to another chat. One that hasn't been checked since
    // a reload can be behind its channel's row, so that is paid from instead.
    const all = chats
      .filter((c) => !c.recovery)
      .map((c) => (c.id === chat.id ? { ...c, ...here } : c));
    const isUnpaid = (t: ChatTurn) => t.open?.streamId === unpaid;
    const known = all.find((c) => c.turns.some(isUnpaid));
    // A reply that no chat or lease knows may be one whose response was lost before its id arrived.
    // Its receipt says which channel or lease it was charged to.
    const unknown = !all.some((c) => c.turns.some((t) => t.streamId === unpaid));
    let answer: ReturnType<typeof fetchMppReceipt> | undefined;
    // No way out waits for this host. What is signed by then is saved, and handed over again later.
    const signal = streamAbortRef.current?.signal;
    const charged = () => (answer ??= fetchMppReceipt(workerUrl, unpaid, undefined, signal));
    const waiting = unknown
      ? all.filter(
          (c) => c.asked && normalizeWorkerUrl(c.channel!.config.opmlWorkerUrl) === workerUrl,
        )
      : [];
    const paidFor = waiting.length ? (await charged())?.channel_id : undefined;
    const unanswered = waiting.find((c) => Number(c.channel!.channelId) === paidFor);
    const owner = known ?? unanswered;
    const turn =
      known?.turns.find(isUnpaid) ??
      (unanswered && {
        ...unanswered.asked!,
        streamId: unpaid,
        open: { ...named(unanswered.asked!.open!, unpaid), text: "" },
      });
    const payment = turn?.payment;
    if (turn) {
      const paidFrom = payment?.workerUrl ?? owner!.channel?.config.opmlWorkerUrl ?? "";
      if (normalizeWorkerUrl(paidFrom) !== workerUrl) throw lost;
    }
    // A vault reply is also written down on its lease. That is all there is once the tab that asked
    // for it has closed, or has reloaded without saving a sensitive reply.
    const saved =
      turn && !payment
        ? undefined
        : await vault.claimReply(unpaid, workerUrl, unknown ? charged : undefined);
    const lease =
      saved?.lease ?? (payment && vault.replyLease(payment, turn!.open!.vaultContractId));
    // The same for a channel whose chat is gone.
    const debt =
      turn || lease
        ? undefined
        : await storage.store?.claimDebt(
            unpaid,
            workerUrl,
            wallets!,
            all,
            unknown ? charged : undefined,
          );
    const channel = debt?.channel ?? (payment ? undefined : owner?.channel);
    const numbers = saved?.open ?? (debt && savedCharge(debt.current(), unpaid));
    let open: OpenReply | undefined = turn?.open ?? (numbers && { ...numbers, text: "" });
    if (!open || (!lease && !channel)) throw lost;
    const paidBy = lease?.current();
    // A host that reuses an id must not get one lease's numbers signed on another.
    if (
      payment &&
      paidBy &&
      (paidBy.contractId !== turn!.open!.vaultContractId ||
        paidBy.vaultId !== payment.vaultId ||
        paidBy.provider !== payment.provider ||
        paidBy.leaseId !== payment.leaseId)
    )
      throw lost;
    const provider = payment?.provider ?? paidBy?.provider;
    // The total of a final voucher already signed for this reply, accepted or not. `final` is the
    // one that paid a charge, which leases saved by earlier builds hold without `signed`.
    const final = paidBy?.final?.streamId === unpaid ? paidBy.final : undefined;
    const fixed =
      open.signed ??
      (paidBy && savedCharge(paidBy, unpaid)?.signed) ??
      final?.cumulativeAmount;
    // With no text here, what arrived is only known from what was signed on the lease. A final
    // voucher also counts the charge, so it says nothing about the pieces.
    const arrived =
      turn?.tokens ??
      (fixed !== undefined || !paidBy ? 0 : Number((paidBy.spent - open.priorAmount) / open.price));

    setStatus("Settling an earlier reply…");
    const checked = await checkOpenReply(
      workerUrl,
      open,
      arrived,
      paidBy
        ? { vaultId: Number(paidBy.vaultId), leaseId: Number(paidBy.leaseId) }
        : { channelId: Number(channel!.channelId) },
      signal,
    );
    if (stopped?.()) throw lost;
    // Where the numbers are kept when no chat here has them.
    const book = lease ?? debt;
    if (!checked.ok) {
      if (checked.block) {
        lease?.retire();
        if (book) saveCharge(book, unpaid);
        stopPaying(checked.reason, workerUrl, provider);
      }
      throw new ChargeError(`${owes}. ${checked.reason} Nothing was signed.`);
    }
    const { receipt, tokens, units, declined, total } = checked;
    open = checked.open;
    // Vouchers only ever go up. One already signed for more means this record is out of date.
    const vouchers = owner?.vouchers ?? [];
    const signed = lease
      ? lease.current().spent
      : vouchers.reduce(
          (most, v) => (v.cumulativeAmountStroops > most ? v.cumulativeAmountStroops : most),
          0n,
        );
    // A final voucher already signed for this reply fixes its total, whether or not it arrived.
    const changed = book
      ? fixed !== undefined && total !== fixed
      : vouchers.some(
          (v) => v.isFinal && v.streamId === unpaid && v.cumulativeAmountStroops !== total,
        );
    if (changed)
      throw new ChargeError(
        `${owes}. Its receipt for that reply has changed since it was signed. Nothing was signed.`,
      );
    if (signed > total) throw lost;
    if (declined) {
      lease?.retire();
      if (book) saveCharge(book, unpaid);
      stopPaying(declined, workerUrl, provider);
      // Without the text, even the piece count is only the host's word, and this host overcharged.
      if (!open.text) throw new ChargeError(`${owes}. ${declined} Nothing was signed.`);
    }
    const reply = new StreamTextAccumulator().finalize(receipt);
    const finished: ChatTurn | undefined = turn && {
      ...turn,
      open,
      tokens,
      receipt,
      charge: declined ? { units: 0, declined } : units ? { units } : undefined,
      answer: reply.answer,
      thinking: reply.thinking || undefined,
      isThinking: false,
      rate: receipt.tok_per_sec,
    };
    const place = (turns: ChatTurn[], next: ChatTurn) =>
      turns.some((t) => t.streamId === unpaid)
        ? turns.map((t) => (t.streamId === unpaid ? next : t))
        : [...turns, next];
    // The reply's error goes with it: the composer would show it again once a receipt is there.
    const show = (next: ChatTurn) =>
      patchChat(owner!.id, (c) => ({
        turns: place(c.turns, next),
        // Until this one is paid, a message asked after it may have run and be owed as well.
        ...(known && next.open ? {} : { asked: undefined }),
        error: "",
        chargeError: false,
      }));
    // A relay takes no payment for a reply once another has run after it on its lease or channel. So
    // when this one is paid, nothing asked there since is owed.
    const allPaid = { openCharge: undefined, asked: undefined };
    let voucher;
    if (lease) {
      const bill = { streamId: unpaid, total, receipt, units };
      if (total > 0n)
        voucher = await unlessAborted(
          payLeaseReply(lease, workerUrl, open.modelSlot, bill),
          signal,
        );
      lease.save(allPaid);
    } else {
      // The closed tab signed at most one voucher per piece after it last saved their number.
      const seq = debt ? debt.current().seq + open.maxNewTokens : lastNumber(owner!);
      const queue =
        (owner?.id === chat.id && hereQueue) ||
        voucherQueue(channel!, seq, (v) =>
          debt
            ? debt.save({
                seq: v.voucherSeq,
                paid: { voucher: v, receipt },
                ...(v.verifiedByServer && allPaid),
              })
            : patchChat(owner!.id, (c) => ({ vouchers: withVoucher(c.vouchers, v) })),
        );
      if (debt) saveCharge(debt, unpaid, { signed: total });
      const delivery = queue.enqueue(
        unpaid,
        open.priorTokens! + tokens + units,
        receipt,
        units > 0,
      );
      // Counted once signed, arrived or not: the next message hands the voucher over again.
      if (finished) show(finished);
      await unlessAborted(delivery, signal);
    }
    // The text of a reply nobody here wrote down stays unsaved: there is no chat to add it to.
    if (!owner || !finished) return { turns: here.turns, asked: chat.asked };
    const ticket = lease?.current();
    const settled: ChatTurn = {
      ...finished,
      open: undefined,
      payment: payment && {
        ...payment,
        lease: ticket && {
          provider: ticket.provider,
          leaseId: ticket.leaseId,
          tier: ticket.tier,
          cap: ticket.cap,
          expiryLedger: ticket.expiryLedger,
          routerPkHex: ticket.routerPkHex,
          routerSigHex: ticket.routerSigHex,
        },
        voucher: voucher ?? payment.voucher,
      },
    };
    show(settled);
    if (declined) throw new ChargeError(refusedHost(workerUrl) ?? declined);
    return owner.id === chat.id
      ? { turns: place(here.turns, settled) }
      : { turns: here.turns, asked: chat.asked };
  }

  const owedFor = (streamId: string) =>
    new StreamRejected("", 402, "final_charge_unpaid", undefined, { streamId });

  /** For the way out of the vault: pays a saved charge without waiting for its relay to ask. */
  async function settleOwed(
    streamId: string,
    workerUrl: string,
    provider: string,
    stopped: () => boolean,
  ) {
    // No relay has claimed a debt here, so only a receipt that carries a charge shows one.
    const receipt = await fetchMppReceipt(workerUrl, streamId);
    if (!receipt) return false;
    if (!receipt.final_charge?.units) return true;
    if (refusedHost(workerUrl, provider)) return false;
    try {
      await settleUnpaid(owedFor(streamId), chat, undefined, workerUrl, stopped);
      return true;
    } finally {
      setStatus("");
    }
  }

  const knowsReply = (streamId: string) =>
    chats.some((c) => c.turns.some((t) => t.streamId === streamId)) || vault.knowsReply(streamId);

  const owesCharge = (error: unknown): error is StreamRejected =>
    error instanceof StreamRejected && error.code === "final_charge_unpaid";

  /**
   * The same for closing a channel. Returns the receipt of its last reply once that is paid, or
   * `earlier`.
   */
  async function settleLeft(
    { streamId }: ChatTurn,
    queue: ReturnType<typeof voucherQueue>,
    earlier?: MppStreamReceiptEvent,
  ) {
    const workerUrl = normalizeWorkerUrl(config.opmlWorkerUrl);
    const { signal } = (streamAbortRef.current = new AbortController());
    setStatus(EARLIER_COST);
    const receipt = await fetchMppReceipt(workerUrl, streamId, FINAL_COST_WAIT_MS, signal);
    const left =
      !signal.aborted && receipt && !refusedHost(workerUrl)
        ? await settleUnpaid(owedFor(streamId), chat, queue).catch((error) => {
            // Said once when this host is at fault. Otherwise nothing about that reply may keep the
            // channel open, as long as an earlier one can close it.
            if (refusedHost(workerUrl) || (!earlier && !signal.aborted)) throw error;
          })
        : undefined;
    if (signal.aborted) throw new Error("Settlement stopped before anything was sent to Stellar.");
    streamAbortRef.current = null;
    return left?.turns.find((t) => t.streamId === streamId)?.receipt ?? earlier;
  }

  /** What a message waits for. A relay answers none while it still bills a reply that ended early. */
  function awaited() {
    const relay = normalizeWorkerUrl(config.opmlWorkerUrl);
    const recent = Date.now() - ended.current.at < FINAL_COST_WAIT_MS;
    const billing = chats.some((c) =>
      c.turns.some(
        ({ streamId, payment }, i) =>
          isLeft(c.turns, i) &&
          (c.id === chat.id || (recent && streamId === ended.current.streamId)) &&
          normalizeWorkerUrl(payment?.workerUrl ?? c.channel!.config.opmlWorkerUrl) === relay,
      ),
    );
    if (billing) return EARLIER_COST;
    return isRelay ? "Waiting for relay…" : "Waiting for the GPU…";
  }

  /** What a reply agrees to when its relay can charge for input and hidden thinking. */
  function finalChargeOffer(relayTurn: boolean, rate = price) {
    if (!relayTurn) return {};
    const published =
      selectedRelaySpec?.usage_rates ??
      endpointInfo?.models?.find(
        (m) => m.id === selectedRelayModel || m.alias === selectedRelayModel,
      )?.usage_rates;
    return chargeOffer(info?.final_charge, published, rate);
  }

  function nextMessage(action?: ChatTurn["action"]) {
    const prompt =
      action === "regenerate"
        ? lastTurn!.prompt
        : action === "continue"
          ? continuePrompt
          : composedDraft;
    const displayPrompt =
      action === "regenerate"
        ? lastTurn!.displayPrompt
        : action === "continue"
          ? undefined
          : attachments.length
            ? draft.trim()
            : undefined;
    const attachmentsMeta: AttachmentMeta[] | undefined =
      action === "regenerate"
        ? lastTurn!.attachments
        : action === "continue"
          ? undefined
          : attachments.length
            ? toAttachmentMeta(attachments)
            : undefined;
    const outgoing = action
      ? [
          ...messages.slice(0, action === "regenerate" ? -3 : -1),
          { role: "user" as const, content: prompt },
        ]
      : messages;
    return { prompt, displayPrompt, attachmentsMeta, outgoing };
  }

  /** The longest next reply that fits in `available`, and the most it can cost with its input. */
  function replyLimits(
    maxTokens: number,
    available: bigint,
    { rate = price, action }: { rate?: bigint; action?: ChatTurn["action"] } = {},
  ) {
    const cost = replyCap(maxTokens, rate, available);
    const { rates } = finalChargeOffer(isRelay, rate);
    if (!cost || !rates) return { tokens: cost ? cost / rate : 0n, cost };
    const bytes = sentBytes(nextMessage(action).outgoing);
    const room = replyRoom(rates, bytes, available, rate);
    const tokens = room < BigInt(maxTokens) ? room : BigInt(maxTokens);
    if (!tokens) return { tokens, cost: 0n };
    const most = mostFor(rates, bytes, tokens, rate);
    return { tokens, cost: most < available ? most : available };
  }

  function send(
    approvedPrice?: bigint,
    action?: ChatTurn["action"],
    options?: { skipSearch?: boolean },
  ) {
    // A follow-up can never implicitly authorize a new deposit.
    if (
      action
        ? !canRepeat || !lastTurn
        : !canSend || (needsReview && approvedPrice !== price)
    )
      return;
    // A vault has no fixed rate per chat. Never accept a higher one without asking.
    const accepted = lastQuote?.reviewed ? lastQuote.change.current : agreedPrice;
    if (!free && fromVault && !needsReview && accepted && price > accepted) {
      const change = new PriceChange(accepted, price);
      patch({ quote: { provider: quoteKey, change, reviewed: false, advertised } });
      return;
    }
    const { prompt, displayPrompt, attachmentsMeta, outgoing } = nextMessage(action);
    const sentAttachments = action ? [] : attachments;
    const turnMeta = {
      ...(displayPrompt !== undefined ? { displayPrompt } : {}),
      ...(attachmentsMeta?.length ? { attachments: attachmentsMeta } : {}),
    };
    if (action && scanPromptForSecrets(outgoing.map((m) => m.content).join("\n")).length) return;
    const useWebSearch = Boolean(
      !action && free && webSearchInfo && !searchExhausted && webSearch && !options?.skipSearch,
    );
    // Web search is strictly per-message and resets to OFF after each send.
    if (webSearch) setWebSearchState(false);
    void run(async () => {
      patch({ retry: false, contextExceeded: false, searchError: undefined });
      setPending({ prompt, ...turnMeta, action });
      if (free) {
        return replyForFree(free, outgoing, action, {
          turnMeta,
          sentAttachments,
          useWebSearch,
        });
      }
      offeredFree.current.delete(quoteKey);
      const declinedHost = refusedHost(
        normalizeWorkerUrl(config.opmlWorkerUrl),
        fromVault ? host?.provider : undefined,
      );
      if (declinedHost) throw new ChargeError(declinedHost);
      if (fromVault) return replyFromVault(outgoing, action, turnMeta);
      const offer = finalChargeOffer(
        channel ? channel.channelTier === "UnverifiedRelay" : isRelay,
      );
      // Said before any deposit: the host would refuse the message.
      if (offer.refuse) throw new ChargeError(offer.refuse);
      let active = channel;
      if (!active) {
        active = await openChatChannel({
          config,
          deposit,
          expectedPrice: price,
          maxTokens: settings.maxTokens,
          selectedModel: isRelay ? selectedRelayModel : undefined,
          bedrockRegion: isRelay ? (selectedRelaySpec?.region ?? endpointInfo?.bedrock_region) : undefined,
          provider,
          key: getVoucherKeypair().keypair,
          getSignerOrAutoFund,
          status: setStatus,
          infoToken: info?.token_contract_id,
          mockHost: info?.mock_mode,
        });
        patch({ channel: active });
        log(
          "mpp-stream-channel",
          active.channelTier === "UnverifiedRelay" ? "open_relay_channel" : "open_channel",
          active.opening,
          `${usdc(deposit)} USDC deposited${active.channelTier === "UnverifiedRelay" ? " · UnverifiedRelay" : ""}`,
          {
            channelId: active.channelId,
          },
        );
        onBalanceRefresh();
      }
      // Settling an earlier reply changes these, so the retry reads them from here.
      let replies = turns;
      let signedVouchers = vouchers;
      let asked = chat.asked;
      const queue = voucherQueue(active, lastNumber(chat), (v) => {
        signedVouchers = withVoucher(signedVouchers, v);
        noteVoucher(v);
      });
      const abortController = new AbortController();
      streamAbortRef.current = abortController;
      setStatus(awaited());
      let started = false;
      const attempt = () => {
        const prior = billedSoFar(replies, signedVouchers);
        const latestFinalVoucher =
          prior > 0
            ? [...signedVouchers]
                .reverse()
                .find(
                  (v) =>
                    (v.verifiedByServer || v.paysCharge) &&
                    v.isFinal &&
                    v.cumulativeTokens > 0 &&
                    v.traceRootHex !== ZERO_HASH_32_HEX &&
                    v.responseHashHex !== ZERO_HASH_32_HEX,
                )
            : undefined;
        const priorVoucher: MppPriorVoucherPayload | undefined = latestFinalVoucher
          ? {
              voucher_seq: latestFinalVoucher.voucherSeq,
              cumulative_tokens: latestFinalVoucher.cumulativeTokens,
              cumulative_amount_stroops: Number(latestFinalVoucher.cumulativeAmountStroops),
              trace_root_hex: latestFinalVoucher.traceRootHex,
              response_hash_hex: latestFinalVoucher.responseHashHex,
              client_sig_hex: latestFinalVoucher.clientSigHex,
              ...(latestFinalVoucher.voucherVersion === 2 ? { voucher_version: 2 as const } : {}),
            }
          : undefined;
        return streamTurn({
          channel: active,
          settings,
          messages: outgoing,
          prior,
          priorVoucher,
          usageRates: offer.rates,
          asked,
          knows: knowsReply,
          signal: abortController.signal,
          queue,
          status: setStatus,
          async saveAsked(turn) {
            asked = turn && { action, ...turn };
            patch({ asked });
            const now = { ...chat, channel: active, turns: replies, vouchers: signedVouchers, asked };
            // A failure shows up where the chat itself is saved.
            await storage.store?.noteDebt(now)?.catch(() => undefined);
          },
          onLost,
          update(turn) {
            if (!started) {
              started = true;
              setPending(undefined);
              if (!action) clearComposer();
              activeStream.current = turn.streamId;
              setStreamId(turn.streamId);
              change({ fraud: false });
            }
            if (turn.receipt) {
              activeStream.current = "";
              setStreamId("");
            }
            patch({ turns: [...replies, { ...turn, ...turnMeta, action }], asked: undefined });
          },
        });
      };
      try {
        await attempt().catch(async (error) => {
          if (started || !owesCharge(error)) throw error;
          const before = replies.length;
          ({ turns: replies, asked } = await settleUnpaid(
            error,
            { channel: active, turns: replies, asked },
            queue,
          ));
          // The reply that got lost can be the one being asked for again. It is here now, unless
          // losing the connection cut it short.
          const found = replies[before];
          if (found?.prompt !== prompt || found.action !== action || found.receipt?.stopped)
            await attempt();
          else if (!action) clearComposer();
        });
      } catch (error) {
        if (!started && !action) patch({ retry: true });
        throw error;
      } finally {
        if (streamAbortRef.current === abortController) streamAbortRef.current = null;
        // A reply that isn't waited for has only running totals on the way, which later ones replace.
        if (!abortController.signal.aborted) await queue.drain();
      }
    });
  }

  /** Sends a quick follow-up prompt as a normal free message without touching any draft. */
  function sendPrompt(customPrompt: string) {
    const prompt = customPrompt.trim();
    if (!prompt || !canQuickFollowup || !free) return;
    const outgoing = [
      ...messages.slice(0, -1),
      { role: "user" as const, content: prompt },
    ];
    if (scanPromptForSecrets(outgoing.map((m) => m.content).join("\n")).length) return;
    void run(async () => {
      patch({ retry: false, contextExceeded: false, searchError: undefined });
      setPending({ prompt });
      return replyForFree(free, outgoing, undefined, { keepDraft: true });
    });
  }

  /** The relay pays. Nothing is opened, signed or counted here but the proof of a key's allowance. */
  async function replyForFree(
    allowance: FreeTier,
    outgoing: MppChatMessage[],
    action?: ChatTurn["action"],
    options?: {
      keepDraft?: boolean;
      turnMeta?: Pick<ChatTurn, "displayPrompt" | "attachments">;
      sentAttachments?: AttachedFile[];
      useWebSearch?: boolean;
    },
  ) {
    const keepDraft = Boolean(options?.keepDraft);
    const turnMeta = options?.turnMeta;
    const sentAttachments = options?.sentAttachments ?? [];
    const useWebSearch = Boolean(options?.useWebSearch);
    setMayMessage(true);
    const abortController = new AbortController();
    streamAbortRef.current = abortController;
    setStatus(useWebSearch ? "Searching the web…" : "Waiting for relay…");
    let started = false;
    let latest: ChatTurn | undefined;
    try {
      await streamFreeTurn({
        workerUrl: activeWorkerUrl,
        model: selectedRelayModel!,
        modelLabel: activeModel.name,
        modelSlot: activeModel.slot,
        mode: allowance.mode,
        proof: allowance.prove(),
        maxTokens: settings.maxTokens,
        effort: settings.reasoningEffort,
        webSearch: useWebSearch || undefined,
        messages: outgoing,
        signal: abortController.signal,
        onQuota: allowance.note,
        update(turn) {
          latest = turn;
          if (!started) {
            started = true;
            setPending(undefined);
            if (!action && !keepDraft) clearComposer();
            activeStream.current = turn.streamId;
            setStreamId(turn.streamId);
          }
          if (turn.receipt) {
            activeStream.current = "";
            setStreamId("");
          }
          patch({ turns: [...turns, { ...turn, ...turnMeta, action }] });
        },
      });
    } catch (error) {
      // A chat that is too long for the model stays too long.
      const retry = !(error instanceof ContextLengthError);
      if (!started && !action && !keepDraft) patch({ retry });
      // Without a word there is no reply to keep. The message goes back where it was written, unless
      // the next one is there by now.
      const { streamId, tokens, prompt } = latest ?? {};
      if (streamId && !tokens)
        patch((c) => {
          if (!action && !keepDraft && (c.draft.trim() || c.attachments?.length)) return {};
          const kept = c.turns.filter((turn) => turn.streamId !== streamId);
          return {
            turns: kept,
            ...(!action &&
              !keepDraft && {
                draft: turnMeta?.displayPrompt ?? prompt,
                attachments: sentAttachments,
                retry,
              }),
          };
        });
      throw error;
    } finally {
      if (streamAbortRef.current === abortController) streamAbortRef.current = null;
    }
  }

  async function vaultModel(): Promise<OpmlModelConfig> {
    if (isRelay)
      return {
        modelSlot: info!.model_slot,
        modelId: selectedRelayModel ?? info!.model_id,
        modelWeightsRootHex: info!.weights_root,
        numLayers: 0,
        dModel: 0,
        quantScheme: 0,
        minStakeStroops: 100_000_000n,
        minStakeUsdc: "10.0000",
      };
    const model =
      opmlProbe.slotModels?.[selectedSlot] ??
      (await probeOpmlJudgeConfig(config, wallet.address, selectedSlot));
    if (
      model.modelSlot !== info!.model_slot ||
      model.modelWeightsRootHex.toLowerCase() !== info!.weights_root.toLowerCase() ||
      model.numLayers < 1 ||
      model.dModel < 1 ||
      model.quantScheme !== 1
    )
      throw new Error("Provider weights or dimensions differ from the on-chain model.");
    return model;
  }

  /** Funds the vault if this is its first message. After that it needs no wallet or transaction. */
  async function replyFromVault(
    outgoing: MppChatMessage[],
    action?: ChatTurn["action"],
    turnMeta?: Pick<ChatTurn, "displayPrompt" | "attachments">,
  ) {
    if (!host || !info) throw new Error("This provider doesn’t accept vault payments.");
    assertHostPaymentToken(
      formatHostLabel(config.opmlWorkerUrl),
      [info.token_contract_id],
      props.config.tokenContractId,
      props.config.assetCode,
    );
    const offer = finalChargeOffer(host.tier === "UnverifiedRelay");
    if (offer.refuse) throw new ChargeError(offer.refuse);
    const need = offer.rates && leaseNeed(offer.rates, sentBytes(outgoing), price);
    const model = await vaultModel();
    if (!vault.ready) await vault.openVault(deposit, setStatus);
    setTrusted(true);
    const abortController = new AbortController();
    streamAbortRef.current = abortController;
    setStatus(awaited());
    let started = false;
    // Settling an earlier reply changes these, so the retry reads them from here.
    let replies = turns;
    let undo = () => {};
    const attempt = async () => {
      const handle = await unlessAborted(
        vault.ensureHostLease(host.provider, host.tier, config.opmlWorkerUrl, {
          price: need?.price ?? price,
          tokens: settings.maxTokens,
          reserve: need?.reserve,
        }),
        abortController.signal,
      );
      const { asked } = handle.current();
      undo = () => void (handle.current().asked && handle.save({ asked }));
      return streamVaultTurn({
        handle,
        knows: knowsReply,
        config,
        model,
        modelLabel: activeModel.name,
        relayModelId: isRelay ? selectedRelayModel : undefined,
        price,
        settings,
        messages: outgoing,
        usageRates: offer.rates,
        signal: abortController.signal,
        status: setStatus,
        onLost,
        update(turn) {
          if (!started) {
            started = true;
            setPending(undefined);
            if (!action) clearComposer();
            activeStream.current = turn.streamId;
            setStreamId(turn.streamId);
            change({ fraud: false });
          }
          if (turn.receipt) {
            activeStream.current = "";
            setStreamId("");
          }
          patch({ turns: [...replies, { ...turn, ...turnMeta, action }] });
        },
      });
    };
    const onALease = () =>
      attempt().catch((error) => {
        if (started || !needsNewLease(error)) throw error;
        return attempt();
      });
    try {
      await onALease().catch(async (error) => {
        if (started || !owesCharge(error)) throw error;
        ({ turns: replies } = await settleUnpaid(error, { turns: replies }));
        // Refused over that other reply, this message didn't run.
        undo();
        await onALease();
      });
    } catch (error) {
      if (!started && !action) patch({ retry: true });
      throw error;
    } finally {
      if (streamAbortRef.current === abortController) streamAbortRef.current = null;
    }
  }

  function disputeReply(receipt: MppStreamReceiptEvent) {
    const turn = turns.find((t) => t.streamId === receipt.stream_id);
    if (!turn?.payment || turn.dispute?.result) return;
    return run(async () => {
      const signer = await getSignerOrAutoFund(setStatus);
      await disputeLeaseReply({
        config,
        turn,
        buyer: signer,
        worker:
          props.providerKeypair && provider.address === turn.payment!.provider
            ? provider
            : undefined,
        save: (dispute) =>
          patch((c) => ({
            turns: c.turns.map((t) => (t.streamId === turn.streamId ? { ...t, dispute } : t)),
          })),
        status: setStatus,
        log,
      });
      await vault.refresh().catch(() => undefined);
      onBalanceRefresh();
    });
  }

  function end(how: "stopped" | "lost") {
    ended.current = { streamId: activeStream.current, at: Date.now() };
    setStopping((now) => now || how);
  }
  const onLost = () => end("lost");

  /**
   * Asks the host to stop, and waits for the receipt. Pressed again, it stops waiting and signs
   * nothing more: what the reply still costs is paid with the next message.
   */
  async function stop() {
    if (!streamId) return;
    if (stopping) return streamAbortRef.current?.abort();
    end("stopped");
    try {
      await stopMppStream(config.opmlWorkerUrl, streamId);
    } catch (e) {
      // A late stop response must not replace a completed turn or affect the next one.
      if (activeStream.current !== streamId) return;
      streamAbortRef.current?.abort();
      setStopping("");
      patch({ error: String(e) });
    }
  }

  async function confirmBalance(active: ChatChannel) {
    setStatus("Syncing the provider balance…");
    const sync = await syncMppTopUp(
      config.opmlWorkerUrl,
      active.channelId,
      active.deposit,
      getKeypairEd25519PkHex(active.key),
    );
    if (sync === null) {
      // Gateway has no active in-memory record for this channel yet (e.g. after restart
      // or before Turn 1); the next stream request sends the updated deposit_stroops.
      patch({ syncPending: false });
      return;
    }
    // The provider already counts a reply that this chat has yet to settle.
    const unsettled = !!chat.asked || turns.some((t) => t.open);
    const expected = active.deposit - spent;
    if (
      !Number.isSafeInteger(sync.remaining_stroops) ||
      (unsettled
        ? BigInt(sync.remaining_stroops) > expected
        : BigInt(sync.remaining_stroops) !== expected)
    )
      throw new Error("The provider balance still differs from Stellar.");
    patch({ syncPending: false });
  }

  // Only a host's answer is due, and nothing gets lost by not waiting for it.
  const waiting =
    !leaving && (vault.waiting || (!!streamAbortRef.current && (!streamId || !!stopping)));

  /** Gives up that wait, so that no way out has to sit through it. */
  async function stopWaiting() {
    setLeaving(true);
    streamAbortRef.current?.abort();
    await vault.stopWaiting();
    while (locked.current) await new Promise((next) => window.setTimeout(next, 50));
    setLeaving(false);
  }

  async function emergencyRefund() {
    if (!channel || !open) return;
    if (waiting) await stopWaiting();
    return run(async () => {
      setStatus("Claiming emergency refund on Stellar Testnet…");
      const { channel: record, meta } = await invokeMppEmergencyRefund({
        config,
        channelId: channel.channelId,
        signer: channel.buyer,
      });
      log(
        "mpp-stream-channel",
        "emergency_refund",
        meta,
        `${money.meter(record.depositStroops)} ${money.unit} refunded`,
      );
      const after = await balances(config, channel.buyer, channel.provider);
      patch({ expiredRefund: { result: record, after }, syncPending: false });
      onBalanceRefresh();
      props.onReprobeAll();
    });
  }

  function syncBalance() {
    if (!channel || !open || !chat.syncPending) return;
    return run(() => confirmBalance(channel));
  }

  function topUp() {
    if (
      !channel ||
      !open ||
      chat.syncPending ||
      channel.deposit + TOP_UP > BigInt(Number.MAX_SAFE_INTEGER)
    )
      return;
    return run(async () => {
      const declinedHost = refusedHost(normalizeWorkerUrl(channel.config.opmlWorkerUrl));
      if (declinedHost) throw new ChargeError(declinedHost);
      // `config` is the channel's own here; the payment token to compare with is the app's setting.
      const paying = props.config;
      if (channel.config.tokenContractId !== paying.tokenContractId)
        throw new Error(
          "This channel was opened in another token than the payment token in Settings. Settle it instead of adding to it.",
        );
      setStatus("Checking the provider’s payment token…");
      const hostInfo = await fetchMppInfo(channel.config.opmlWorkerUrl);
      assertHostPaymentToken(
        formatHostLabel(channel.config.opmlWorkerUrl),
        [hostInfo.token_contract_id],
        paying.tokenContractId,
        paying.assetCode,
      );
      await ensureSpendable({
        config,
        signer: channel.buyer,
        neededUnits: TOP_UP,
        purpose: "This top-up",
        status: setStatus,
      });
      setStatus("Adding 2 USDC on Stellar Testnet…");
      const { meta } = await invokeMppTopUp({
        config,
        channelId: channel.channelId,
        extraDepositStroops: TOP_UP,
        signer: channel.buyer,
      });
      const next = { ...channel, deposit: deposit + TOP_UP };
      // The payment is final even if the gateway times out. Only repeat the
      // balance check until the gateway acknowledges this exact deposit.
      patch({ channel: next, syncPending: true });
      log("mpp-stream-channel", "top_up", meta, `${usdc(next.deposit)} USDC in total`);
      onBalanceRefresh();
      await confirmBalance(next);
    });
  }

  function verify() {
    if (!latest || !channel || !open) return;
    void run(async () => {
      setStatus("Verifying the latest voucher on Stellar…");
      const { valid, meta } = await invokeMppVerifyVoucherReadonly({
        config,
        ...latest,
        sourceAddress: channel.buyer.address,
      });
      noteVoucher({ ...latest, verifiedOnChainReadonly: valid });
      log(
        "mpp-stream-channel",
        "verify_voucher_readonly",
        meta,
        `Read-only · Signature ${valid ? "valid" : "invalid"}`,
        { signatureCheck: { voucherSeq: latest.voucherSeq, valid } },
      );
      if (!valid) throw new Error("Voucher failed on-chain verification.");
    });
  }

  function settle(
    selected: MppStreamReceiptEvent | undefined,
    options?: { cooperative?: boolean },
  ) {
    if (!channel || closed || (tampered && !selected?.bait_and_switch_tampered)) return;
    void run(async () => {
      let start = settlement;
      if (!start) {
        let signed = vouchers;
        const queue = voucherQueue(channel, lastNumber(chat), (v) => {
          signed = withVoucher(signed, v);
          noteVoucher(v);
        });
        const receipt = left ? await settleLeft(left, queue, selected) : selected;
        if (!receipt)
          throw new ChargeError(
            "The provider sent no final cost for this reply, so the channel can’t settle yet. Send another message, or use the emergency refund once the channel expires.",
          );
        setStatus("Checking the selected receipt…");
        const bundle = receipt.bait_and_switch_tampered
          ? await disputeEvidence(channel, receipt)
          : undefined;
        const maxVerifiedTokens = signed.reduce(
          (m, v) => (v.verifiedByServer ? Math.max(m, v.cumulativeTokens) : m),
          0,
        );
        const settlementTokens = Math.max(receipt.channel_cumulative_tokens, maxVerifiedTokens);
        let voucher = [...signed]
          .reverse()
          .find(
            (v) =>
              v.verifiedByServer &&
              v.isFinal &&
              v.streamId === receipt.stream_id &&
              v.cumulativeTokens === settlementTokens &&
              v.traceRootHex === receipt.trace_root &&
              v.responseHashHex === receipt.response_hash,
          );
        if (!voucher) {
          const fallbackVoucher = [...signed]
            .reverse()
            .find(
              (v) =>
                v.verifiedByServer &&
                v.isFinal &&
                v.streamId === receipt.stream_id &&
                v.cumulativeTokens >= receipt.channel_cumulative_tokens &&
                v.traceRootHex === receipt.trace_root &&
                v.responseHashHex === receipt.response_hash,
            );
          try {
            // Commit the full signed conversation cost to the selected (possibly earlier) trace.
            voucher = await queue.enqueue(receipt.stream_id, settlementTokens, receipt);
          } catch (err) {
            if (fallbackVoucher) {
              voucher = fallbackVoucher;
            } else {
              throw err;
            }
          }
        }
        start = { receipt, voucher, bundle, history: [], rounds: [] };
        setSettlement(start);
        props.onSettlement();
      }
      await settleChat(channel, start, setSettlement, setStatus, log, {
        cooperative: options?.cooperative,
        providerKeypair: props.providerKeypair,
      });
      onBalanceRefresh();
      props.onReprobeAll();
    });
  }

  const vaultPayout = fromVault ? host?.provider : undefined;
  const externalProvider = channel
    ? Boolean(channel.externalProvider)
    : vaultPayout
      ? vaultPayout !== provider.address
      : isExternalProviderMode(config);
  const payoutAddress =
    channel?.provider.address ??
    vaultPayout ??
    (externalProvider ? config.providerAddress : provider.address);

  return {
    current: { ...chat, settings },
    readingPositions,
    storage,
    urlOverrides: props.urlOverrides,
    externalProvider,
    payoutAddress,
    clearActivity: () => {
      vault.clearTransactions();
      setChats((prev) =>
        prev.map((c) =>
          c.transactions.length ? { ...c, activityStart: c.transactions.length } : c,
        ),
      );
    },
    recheck: () => patch({ recovery: "check" }),
    chats,
    unsettled,
    vault,
    /** A vault lease pays for the next message, instead of a channel for this chat alone. */
    fromVault,
    vaultChat,
    vaultHost: host,
    /** False when this provider would refuse a channel for one chat. */
    takesChannels:
      isExternalProviderMode(config) || !info || !refusesChannel(info, provider.address),
    vaultNotice,
    /** The relay pays for the next message, up to today's allowance. No vault or channel is used. */
    free,
    freeMode,
    /** Opt-in web search metadata when the relay enables search for free replies. */
    webSearchInfo,
    webSearch: Boolean(free && webSearchInfo && !searchExhausted && webSearch),
    searchExhausted,
    setWebSearch,
    sendWithoutSearch: () => {
      setWebSearchState(false);
      patch({ searchError: undefined, error: "" });
      send(needsReview ? price : undefined, undefined, { skipSearch: true });
    },
    clearSearchError: () => patch({ searchError: undefined }),
    /** Free replies that this chat could have, but pays instead. */
    freeInstead: pays ? freeTier : undefined,
    payInstead: (paid: boolean) => patch({ paid, error: "", retry: false }),
    needsReview,
    /** False until the user approves settings that came from a link. */
    trusted,
    trustOverrides: () => setTrusted(true),
    /** Like `trusted`, but enough for a free message or a free-reply proof only, and never for money. */
    trustsHost,
    trustHost: () => setMayMessage(true),
    selectChat,
    newChat,
    branch,
    removeChat,
    renameChat,
    provider,
    config,
    selectedSlot,
    activeWorkerUrl,
    activeModel,
    isRelay,
    relayModels,
    selectedRelayModel,
    selectedRelaySpec,
    supportsEffort: Boolean(isRelay && selectedRelaySpec?.supports_reasoning_effort),
    maxTokensCap,
    slotMismatch,
    modelOptions,
    otherProviders,
    selectModel,
    selectRelayModel,
    setModelEndpoint,
    newChatWithModel,
    branchWithModel,
    newChatWithRelayModel,
    branchWithRelayModel,
    info,
    price,
    rateLabel,
    /** The token this chat's channel holds, for every amount shown about it. */
    money,
    /** The app's settings; `config` is the open channel's own. */
    appConfig: props.config,
    deposit,
    nextDeposit,
    total,
    spent,
    remaining,
    latest,
    lastTurn,
    lastReceipt,
    tampered,
    canSettle,
    /** Settling first adds the final cost of the last reply. */
    addsCost: !!left,
    /** Settling can't add what a message without an answer may have cost. Only the next one can. */
    missesCost: !!chat.asked && !refused,
    closed,
    open,
    canSend,
    canQuickFollowup,
    canRepeat,
    guarded,
    findings,
    inHistory,
    attachments,
    hasUserInput,
    sensitiveAttachmentIds,
    draftHasSecrets,
    attachFiles,
    removeAttachment,
    removeSensitiveItems,
    checking,
    offline,
    refresh: props.onReprobeAll,
    priceChange: !free && quote && !quote.reviewed ? quote.change : undefined,
    replyLimits,
    /** What a relay charges for input and hidden thinking, when it does. */
    usageRates: finalChargeOffer(isRelay).rates,
    acknowledgePrice: () => quote && patch({ quote: { ...quote, reviewed: true } }),
    override,
    setOverride,
    edit,
    change,
    busy: busy || !!vault.busy,
    status: status || vault.busy,
    pendingPrompt: pending?.prompt ?? "",
    pendingDisplayPrompt: pending?.displayPrompt,
    pendingAttachments: pending?.attachments,
    pendingAction: pending?.action,
    streamId,
    stopping,
    waiting,
    stopWaiting,
    send,
    sendPrompt,
    stop,
    topUp,
    syncBalance,
    emergencyRefund,
    verify,
    settle,
    disputeReply,
    depositInput: fromVault ? vaultDeposit : depositInput,
    setDeposit: (value: string) =>
      fromVault ? setVaultDeposit(value) : patch({ depositInput: value }),
    clearError: () =>
      patch({ error: "", chargeError: false, contextExceeded: false, fundsNeeded: undefined }),
    /** After a connected wallet came up short: buy what it needs, with the user's approval. */
    getTestUsdc: () => {
      const needed = chat.fundsNeeded;
      if (!needed) return;
      return run(() => props.onGetTestUsdc(needed, setStatus));
    },
  };
}
export type ChatController = ReturnType<typeof useChats>;
