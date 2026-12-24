import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Keypair } from "@stellar/stellar-sdk";
import {
  formatStroopsToXlm as xlm,
  isExternalProviderMode,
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
  ContextLengthError,
  FreeQuotaExceededError,
  ZERO_HASH_32_HEX,
  fetchFreeQuota,
  getKeypairEd25519PkHex,
  providerRate,
  scanPromptForSecrets,
  signFreeQuotaProof,
  stopMppStream,
  syncMppTopUp,
  type FreeQuotaErrorCode,
} from "./mpp";
import {
  balances,
  openChatChannel,
  parseDeposit,
  PriceChange,
  streamFreeTurn,
  streamTurn,
  voucherQueue,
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
} from "./stellar";
import { createSessionSigner } from "./wallet";
import { checkRecoveredChannel, type RecoveryWallets } from "./chatStorage";
import { useChatRecovery } from "./useChatRecovery";
import type {
  ContractConfig,
  MppChatMessage,
  MppFreeQuotaSnapshot,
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
  onLogTx: (entry: TxLogEntry) => void;
  onReprobeAll: () => void;
  onSettlement: () => void;
}

const TOP_UP = 20_000_000n;
const FREE_WALLET_UNLOCK_KEY = "starcast.free_wallet_unlocked.v1";
const initialSettings = { maxTokens: 512, cadence: 8, fraud: false, layer: 29, row: 412 };

function loadFreeWalletUnlocked(): boolean {
  try {
    return window.localStorage.getItem(FREE_WALLET_UNLOCK_KEY) === "1";
  } catch {
    return false;
  }
}

function saveFreeWalletUnlocked(unlocked: boolean): void {
  try {
    if (unlocked) window.localStorage.setItem(FREE_WALLET_UNLOCK_KEY, "1");
    else window.localStorage.removeItem(FREE_WALLET_UNLOCK_KEY);
  } catch {
    // Non-fatal in restricted storage modes
  }
}

export interface Conversation {
  id: number;
  uid: string;
  name: string;
  context: Pick<ChatTurn, "prompt" | "answer" | "modelSlot" | "modelLabel">[];
  source?: string;
  recovery?: "check" | "failed";
  channel: ChatChannel | null;
  turns: ChatTurn[];
  vouchers: MppSignedVoucher[];
  transactions: TxLogEntry[];
  activityStart?: number;
  settlement: Settlement | null;
  expiredRefund?: { result: MppStreamChannelRecord; after?: Balances };
  contextExceeded?: boolean;
  depositInput: string;
  settings: TurnSettings;
  draft: string;
  retry: boolean;
  syncPending: boolean;
  quote?: { provider: string; change: PriceChange; reviewed: boolean };
  error: string;
}

function isChatClosed(chat: Conversation): boolean {
  return Boolean(chat.settlement?.result || chat.expiredRefund);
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
    retry: false,
    syncPending: false,
    error: "",
  };
}

export function channelBalance(chat: Conversation) {
  const { channel, turns } = chat;
  if (!channel) return 0n;
  return channel.deposit - BigInt(turns.reduce((n, t) => n + t.tokens, 0)) * channel.price;
}

export function chatTitle(chat: Conversation) {
  if (chat.name) return chat.name;
  const subject = chat.turns[0]?.prompt ?? (chat.draft || chat.context[0]?.prompt || "");
  if (scanPromptForSecrets(subject).length) return "Private conversation";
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
      answer: turn.answer,
      ...(turn.modelSlot !== undefined ? { modelSlot: turn.modelSlot } : {}),
      ...(turn.modelLabel ? { modelLabel: turn.modelLabel } : {}),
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
  // The first entry is the selected chat. Each stream retains its own running totals.
  const [chats, setChats] = useState<Conversation[]>(() => [blank(1)]);
  const nextId = useRef(2);
  const readingPositions = useRef(new Map<string, number>());
  const storage = useChatRecovery(
    chats,
    (store) => {
      if (!props.recoveryKeys) return;
      const restored = store.restore({ ...props.recoveryKeys, provider }, blank);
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
  const { channel, depositInput, settings, draft, turns, vouchers, settlement } = chat;
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [streamId, setStreamId] = useState("");
  const [stopping, setStopping] = useState(false);
  const [pending, setPending] = useState<Pick<ChatTurn, "prompt" | "action">>();
  const [freeWalletUnlocked, setFreeWalletUnlocked] = useState<boolean>(() =>
    loadFreeWalletUnlocked(),
  );
  const [freeQuota, setFreeQuota] = useState<MppFreeQuotaSnapshot | null>(null);
  const [freeQuotaError, setFreeQuotaError] = useState<{
    code: FreeQuotaErrorCode;
    message: string;
  } | null>(null);
  const [freeUnlockBusy, setFreeUnlockBusy] = useState(false);
  const [forcePaidChannel, setForcePaidChannel] = useState(false);
  const locked = useRef(false);
  const activeStream = useRef("");
  const streamAbortRef = useRef<AbortController | null>(null);
  const unsettled = chats.filter((c) => c.channel && !isChatClosed(c)).length;
  const closed = isChatClosed(chat);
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
    if (fromV1.length > 0) return fromV1;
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
      const liveInfo = epInfo?.ready && (epSlot === null || epSlot === slot) ? epInfo : null;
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
      const priceStroops = boundToChannel ? channel!.price : liveRate > 0n ? liveRate : null;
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
        selected: slot === selectedSlot,
        boundToChannel,
      };
    });
  }, [channel, props.config, mppProbe, opmlProbe.slotModels, selectedSlot]);

  const deposit = channel?.deposit ?? parseDeposit(depositInput);
  const relayAdvertised =
    isRelay &&
    selectedRelaySpec?.price_per_token_stroops &&
    Number.isSafeInteger(selectedRelaySpec.price_per_token_stroops) &&
    selectedRelaySpec.price_per_token_stroops > 0
      ? BigInt(selectedRelaySpec.price_per_token_stroops)
      : 0n;
  const advertised = relayAdvertised > 0n ? relayAdvertised : providerRate(info);
  const quoteKey = `${config.opmlWorkerUrl}#${selectedSlot}${selectedRelayModel ? `#${selectedRelayModel}` : ""}`;
  const quote = chat.quote?.provider === quoteKey ? chat.quote : undefined;
  const checking =
    !channel && (activeEndpointProbe ? activeEndpointProbe.loading : mppProbe.infoLoading);
  const quoted = advertised ? (quote?.change.current ?? advertised) : 0n;
  const price = channel?.price ?? quoted;
  const offline = !channel && !checking && !slotMismatch && !price;
  const rateLabel = price
    ? xlm(price) + " XLM"
    : checking
      ? "Checking…"
      : slotMismatch
        ? `Slot #${slotMismatch.slot} live`
        : "Unavailable";
  const latest = vouchers.at(-1);
  const lastTurn = turns.at(-1);
  const lastReceipt = useMemo(
    () => [...turns].reverse().find((t) => !!t.receipt)?.receipt,
    [turns],
  );
  const total = turns.reduce((n, t) => n + t.tokens, 0);
  const spent = BigInt(total) * price;
  const remaining = deposit - spent;
  const tampered = turns.find((t) => t.receipt?.bait_and_switch_tampered)?.receipt;
  const canSettle = Boolean(tampered || lastReceipt);
  const open = !!channel && !settlement && !chat.expiredRefund && !chat.recovery;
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
  const baseMaxTokensCap = relayOutputCap ? Math.min(gatewayCap, relayOutputCap) : gatewayCap;
  const freeTierConfig = isRelay && info?.free_tier?.enabled ? info.free_tier : null;
  const selectedModelSupportsFree = Boolean(
    freeTierConfig &&
      (selectedRelaySpec
        ? Boolean(selectedRelaySpec.free_tier_enabled)
        : Boolean(
            info?.models?.find(
              (m) => m.id === selectedRelayModel || m.alias === selectedRelayModel,
            )?.free_tier_enabled,
          )),
  );
  const isFreeMode = Boolean(!channel && selectedModelSupportsFree && !forcePaidChannel);
  const activeFreeQuota =
    freeQuota &&
    (!freeQuota.model_id || !selectedRelayModel || freeQuota.model_id === selectedRelayModel)
      ? freeQuota
      : null;
  const freeModelGuestLimit =
    activeFreeQuota?.guest_turns_limit ??
    selectedRelaySpec?.guest_daily_turns ??
    freeTierConfig?.guest_daily_turns ??
    25;
  const freeModelWalletLimit =
    activeFreeQuota?.wallet_turns_limit ??
    selectedRelaySpec?.wallet_daily_turns ??
    freeTierConfig?.wallet_daily_turns ??
    120;
  const freeModelGuestMaxTokens =
    activeFreeQuota?.guest_max_tokens ??
    selectedRelaySpec?.guest_max_tokens ??
    freeTierConfig?.guest_max_tokens ??
    baseMaxTokensCap;
  const freeModelWalletMaxTokens =
    activeFreeQuota?.wallet_max_tokens ??
    selectedRelaySpec?.wallet_max_tokens ??
    freeTierConfig?.wallet_max_tokens ??
    baseMaxTokensCap;
  const freeTurnCap = isFreeMode
    ? freeWalletUnlocked
      ? freeModelWalletMaxTokens
      : freeModelGuestMaxTokens
    : baseMaxTokensCap;
  const maxTokensCap = Math.min(baseMaxTokensCap, freeTurnCap);
  const freeQuotaBlocked = Boolean(
    isFreeMode &&
      (activeFreeQuota?.global_cap_reached ||
        freeTierConfig?.global_cap_reached ||
        freeQuotaError?.code === "free_guest_quota_exceeded" ||
        freeQuotaError?.code === "free_wallet_quota_exceeded" ||
        freeQuotaError?.code === "free_global_cap_reached" ||
        (activeFreeQuota !== null && activeFreeQuota.turns_remaining <= 0)),
  );

  // Fetch live per-model free-tier quota whenever connected to a gateway advertising free models.
  useEffect(() => {
    if (!freeTierConfig || !props.walletsReady) {
      setFreeQuota(null);
      setFreeQuotaError(null);
      return;
    }
    let cancelled = false;
    const proof = freeWalletUnlocked ? signFreeQuotaProof(getVoucherKeypair().keypair) : undefined;
    void fetchFreeQuota(activeWorkerUrl, proof, selectedRelayModel).then(
      (snap) => {
        if (cancelled) return;
        setFreeQuota(snap);
        if (!snap.global_cap_reached && snap.turns_remaining > 0) {
          setFreeQuotaError(null);
        }
      },
      () => {
        // Non-fatal: UI falls back to per-model catalog defaults until next turn.
      },
    );
    return () => {
      cancelled = true;
    };
  }, [
    freeTierConfig,
    activeWorkerUrl,
    selectedRelayModel,
    freeWalletUnlocked,
    props.walletsReady,
    getVoucherKeypair,
  ]);

  const unlockFreeWallet = useCallback(async () => {
    if (!freeTierConfig || !props.walletsReady || freeUnlockBusy) return;
    setFreeUnlockBusy(true);
    try {
      const proof = signFreeQuotaProof(getVoucherKeypair().keypair);
      const snap = await fetchFreeQuota(activeWorkerUrl, proof, selectedRelayModel);
      saveFreeWalletUnlocked(true);
      setFreeWalletUnlocked(true);
      setFreeQuota(snap);
      if (!snap.global_cap_reached && snap.turns_remaining > 0) {
        setFreeQuotaError(null);
      } else if (snap.global_cap_reached) {
        setFreeQuotaError({
          code: "free_global_cap_reached",
          message: "Daily free-tier capacity has been reached for today.",
        });
      } else {
        setFreeQuotaError({
          code: "free_wallet_quota_exceeded",
          message: `Free wallet daily limit reached (${snap.wallet_turns_limit} turns/day).`,
        });
      }
    } catch (err) {
      patch({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      setFreeUnlockBusy(false);
    }
  }, [
    freeTierConfig,
    props.walletsReady,
    freeUnlockBusy,
    getVoucherKeypair,
    activeWorkerUrl,
    selectedRelayModel,
  ]);
  const messages = useMemo(() => {
    const history: MppChatMessage[] = [];
    for (const turn of transcript(chat)) {
      history.push(
        { role: "user", content: turn.prompt },
        { role: "assistant", content: turn.answer },
      );
    }
    return [...history, { role: "user" as const, content: draft.trim() }];
  }, [turns, chat.context, draft]);
  const findings = useMemo(
    () => (busy ? [] : scanPromptForSecrets(messages.map((m) => m.content).join("\n"))),
    [messages, busy],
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
    const clampedMax = settings.maxTokens > maxTokensCap ? maxTokensCap : settings.maxTokens;
    if (
      clampedLayer !== settings.layer ||
      clampedRow !== settings.row ||
      clampedMax !== settings.maxTokens
    ) {
      patch((c) => ({
        settings: { ...c.settings, layer: clampedLayer, row: clampedRow, maxTokens: clampedMax },
      }));
    }
  }, [channel, maxLayers, maxDim, maxTokensCap, settings.layer, settings.row, settings.maxTokens]);
  const available =
    storage.ready &&
    !storage.blocked &&
    !chat.recovery &&
    !busy &&
    !wallet.busy &&
    !settlement &&
    !chat.expiredRefund &&
    !chat.syncPending &&
    (!quote || quote.reviewed) &&
    !offline &&
    !slotMismatch &&
    !checking &&
    (isFreeMode ? !freeQuotaBlocked : remaining >= price) &&
    Number.isInteger(settings.maxTokens) &&
    settings.maxTokens >= 1 &&
    settings.maxTokens <= maxTokensCap &&
    (!settings.fraud ||
      (!isRelay &&
        Number.isInteger(settings.layer) &&
        settings.layer >= 0 &&
        settings.layer < maxLayers &&
        Number.isInteger(settings.row) &&
        settings.row >= 0 &&
        settings.row < maxDim));

  const canSend = available && !guarded && !!draft.trim();
  const canRepeat =
    available &&
    !!lastTurn?.receipt &&
    !!lastTurn.answer &&
    !settings.fraud &&
    !inHistory &&
    (Boolean(channel) || isFreeMode);
  const warnOnExit = busy || unsettled > 0;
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
      prev.map((c) =>
        c.id === chat.id ? { ...c, ...(typeof changes === "function" ? changes(c) : changes) } : c,
      ),
    );
  }
  function edit(draft: string) {
    setOverride(false);
    patch({ draft, error: "", retry: false, contextExceeded: false });
  }
  useEffect(() => {
    if (chat.recovery !== "check" || !channel) return;
    let cancelled = false;
    void checkRecoveredChannel(channel, settlement).then(
      () => {
        if (!cancelled) patch({ recovery: undefined });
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
  function noteVoucher(v: MppSignedVoucher) {
    patch((c) => {
      const vouchers = c.vouchers.slice();
      vouchers[v.voucherSeq - 1] = v;
      return { vouchers };
    });
  }
  function setSettlement(settlement: Settlement) {
    patch({ settlement });
  }
  function selectChat(id: number) {
    const found = chats.find((c) => c.id === id);
    if (locked.current || !found || found === chat) return;
    setOverride(false);
    setChats((prev) => [found, ...prev.filter((c) => c.id !== id)]);
  }
  const newChat = useCallback(() => {
    if (locked.current) return;
    const id = nextId.current++;
    setOverride(false);
    setForcePaidChannel(false);
    setFreeQuotaError(null);
    setChats((prev) => {
      const empty = prev.find(
        (c) => !c.channel && !c.turns.length && !c.context.length && !c.draft.trim() && !c.name,
      );
      if (!empty) return [blank(id), ...prev];
      return [empty, ...prev.filter((c) => c.id !== empty.id)];
    });
  }, []);
  function branch(through: number) {
    if (locked.current || through < 1 || through > turns.length) return;
    const next = blank(nextId.current++);
    next.context = transcript(chat, through);
    next.source = chatTitle(chat);
    next.settings = { ...settings, fraud: false };
    setOverride(false);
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
    setForcePaidChannel(false);
    setFreeQuotaError(null);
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
    if (locked.current || !removed || (removed.channel && !isChatClosed(removed))) return;
    readingPositions.current.delete(removed.uid);
    setOverride(false);
    const rest = chats.filter((c) => c.id !== id);
    setChats(rest.length ? rest : [blank(nextId.current++)]);
  }
  function renameChat(id: number, name: string) {
    setChats((prev) =>
      prev.map((c) => (c.id === id ? { ...c, name: name.trim().slice(0, 80) } : c)),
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
      contractId: contract === "opml-judge" ? config.opmlJudgeId : config.mppChannelId,
      status: meta.mode === "simulate" ? "SIMULATED" : "SUCCESS",
    };
    onLogTx(entry);
    if (meta.txHash) patch((c) => ({ transactions: [...c.transactions, entry] }));
  };

  async function run(action: () => Promise<void>) {
    if (locked.current || wallet.busy || chat.recovery || storage.blocked) return false;
    locked.current = true;
    setBusy(true);
    patch({ error: "", contextExceeded: false });
    try {
      await action();
      return true;
    } catch (e) {
      if (e instanceof PriceChange) {
        patch({ quote: { provider: quoteKey, change: e, reviewed: false } });
        return false;
      }
      if (e instanceof ContextLengthError) {
        patch({ contextExceeded: true, error: e.message });
        return false;
      }
      if (e instanceof FreeQuotaExceededError) {
        if (e.quota) setFreeQuota(e.quota);
        setFreeQuotaError({ code: e.code, message: e.message });
        return false;
      }
      const message = e instanceof Error ? e.message : String(e);
      patch({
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
      setStopping(false);
      setPending(undefined);
    }
  }

  function send(approvedPrice?: bigint, action?: ChatTurn["action"]) {
    const sendFree = !channel && isFreeMode && approvedPrice === undefined;
    // A follow-up can never implicitly authorize a new deposit.
    if (
      action
        ? !canRepeat || (!channel && !sendFree) || !lastTurn
        : !canSend || (!channel && !sendFree && approvedPrice !== price)
    )
      return;
    const prompt =
      action === "regenerate"
        ? lastTurn!.prompt
        : action === "continue"
          ? continuePrompt
          : draft.trim();
    const outgoing = action
      ? [
          ...messages.slice(0, action === "regenerate" ? -3 : -1),
          { role: "user" as const, content: prompt },
        ]
      : messages;
    if (action && scanPromptForSecrets(outgoing.map((m) => m.content).join("\n")).length) return;
    void run(async () => {
      patch({ retry: false, contextExceeded: false });
      setPending({ prompt, action });
      if (sendFree) {
        const walletProof = freeWalletUnlocked
          ? signFreeQuotaProof(getVoucherKeypair().keypair)
          : undefined;
        setStatus(
          walletProof
            ? "Connecting to free wallet tier…"
            : "Connecting to free guest tier…",
        );
        const abortController = new AbortController();
        streamAbortRef.current = abortController;
        let started = false;
        try {
          await streamFreeTurn({
            workerUrl: activeWorkerUrl,
            modelId: selectedRelayModel ?? activeModel.modelId,
            modelLabel: activeModel.name,
            modelSlot: activeModel.slot,
            maxTokens: Math.min(settings.maxTokens, maxTokensCap),
            messages: outgoing,
            walletProof,
            signal: abortController.signal,
            status: setStatus,
            onQuota(snap) {
              setFreeQuota(snap);
              if (!snap.global_cap_reached && snap.turns_remaining > 0) {
                setFreeQuotaError(null);
              }
            },
            update(turn) {
              if (!started) {
                started = true;
                setPending(undefined);
                if (!action) edit("");
                activeStream.current = turn.streamId;
                setStreamId(turn.streamId);
              }
              if (turn.receipt) {
                activeStream.current = "";
                setStreamId("");
              }
              patch({ turns: [...turns, { ...turn, action }] });
            },
          });
        } finally {
          if (streamAbortRef.current === abortController) streamAbortRef.current = null;
        }
        return;
      }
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
        });
        patch({ channel: active });
        log(
          "mpp-stream-channel",
          active.channelTier === "UnverifiedRelay" ? "open_relay_channel" : "open_channel",
          active.opening,
          `${xlm(deposit)} XLM deposited${active.channelTier === "UnverifiedRelay" ? " · UnverifiedRelay" : ""}`,
          {
            channelId: active.channelId,
          },
        );
        onBalanceRefresh();
      }
      setStatus(active.unverifiedRelay ? "Waiting for relay…" : "Waiting for the GPU…");
      const queue = voucherQueue(active, vouchers.length, noteVoucher);
      const latestFinalVoucher =
        total > 0
          ? [...vouchers]
              .reverse()
              .find(
                (v) =>
                  v.verifiedByServer &&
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
      const abortController = new AbortController();
      streamAbortRef.current = abortController;
      let started = false;
      try {
        await streamTurn({
          channel: active,
          settings,
          messages: outgoing,
          prior: total,
          priorVoucher,
          signal: abortController.signal,
          queue,
          status: setStatus,
          update(turn) {
            if (!started) {
              started = true;
              setPending(undefined);
              if (!action) edit("");
              activeStream.current = turn.streamId;
              setStreamId(turn.streamId);
              change({ fraud: false });
            }
            if (turn.receipt) {
              activeStream.current = "";
              setStreamId("");
            }
            patch({ turns: [...turns, { ...turn, action }] });
          },
        });
      } catch (error) {
        if (!started && !action) patch({ retry: true });
        throw error;
      } finally {
        if (streamAbortRef.current === abortController) streamAbortRef.current = null;
        await queue.drain();
      }
    });
  }

  async function stop() {
    if (!streamId) return;
    if (stopping) {
      streamAbortRef.current?.abort();
      return;
    }
    setStopping(true);
    try {
      await stopMppStream(config.opmlWorkerUrl, streamId);
    } catch (e) {
      // A late stop response must not replace a completed turn or affect the next one.
      if (activeStream.current !== streamId) return;
      streamAbortRef.current?.abort();
      setStopping(false);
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
    if (
      !Number.isSafeInteger(sync.remaining_stroops) ||
      BigInt(sync.remaining_stroops) !== active.deposit - spent
    )
      throw new Error("The provider balance still differs from Stellar.");
    patch({ syncPending: false });
  }

  function emergencyRefund() {
    if (!channel || !open) return;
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
        `${xlm(record.depositStroops)} XLM refunded`,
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
      setStatus("Adding 2 XLM on Stellar Testnet…");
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
      log("mpp-stream-channel", "top_up", meta, `${xlm(next.deposit)} XLM in total`);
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

  function settle(receipt: MppStreamReceiptEvent, options?: { cooperative?: boolean }) {
    if (!channel || closed || (tampered && !receipt.bait_and_switch_tampered)) return;
    void run(async () => {
      let start = settlement;
      if (!start) {
        setStatus("Checking the selected receipt…");
        const bundle = receipt.bait_and_switch_tampered
          ? await disputeEvidence(channel, receipt)
          : undefined;
        const maxVerifiedTokens = vouchers.reduce(
          (m, v) => (v.verifiedByServer ? Math.max(m, v.cumulativeTokens) : m),
          0,
        );
        const settlementTokens = Math.max(receipt.channel_cumulative_tokens, maxVerifiedTokens);
        let voucher = [...vouchers]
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
          const fallbackVoucher = [...vouchers]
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
            voucher = await voucherQueue(channel, vouchers.length, noteVoucher).enqueue(
              receipt.stream_id,
              settlementTokens,
              receipt,
            );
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

  const externalProvider = channel ? Boolean(channel.externalProvider) : isExternalProviderMode(config);
  const payoutAddress = channel?.provider.address ?? (externalProvider ? config.providerAddress : provider.address);

  return {
    current: chat,
    readingPositions,
    storage,
    urlOverrides: props.urlOverrides,
    externalProvider,
    payoutAddress,
    clearActivity: () =>
      setChats((prev) =>
        prev.map((c) =>
          c.transactions.length ? { ...c, activityStart: c.transactions.length } : c,
        ),
      ),
    recheck: () => patch({ recovery: "check" }),
    chats,
    unsettled,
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
    freeTierConfig,
    selectedModelSupportsFree,
    isFreeMode,
    freeWalletUnlocked,
    freeQuota: activeFreeQuota,
    freeModelGuestLimit,
    freeModelWalletLimit,
    freeQuotaError,
    freeQuotaBlocked,
    freeUnlockBusy,
    forcePaidChannel,
    unlockFreeWallet,
    setForcePaidChannel,
    clearFreeQuotaError: () => setFreeQuotaError(null),
    maxTokensCap,
    slotMismatch,
    modelOptions,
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
    deposit,
    total,
    spent,
    remaining,
    latest,
    lastTurn,
    lastReceipt,
    tampered,
    canSettle,
    closed,
    open,
    canSend,
    canRepeat,
    guarded,
    findings,
    inHistory,
    checking,
    offline,
    refresh: props.onReprobeAll,
    priceChange: quote && !quote.reviewed ? quote.change : undefined,
    acknowledgePrice: () => quote && patch({ quote: { ...quote, reviewed: true } }),
    override,
    setOverride,
    edit,
    change,
    busy,
    status,
    pendingPrompt: pending?.prompt ?? "",
    pendingAction: pending?.action,
    streamId,
    stopping,
    send,
    stop,
    topUp,
    syncBalance,
    emergencyRefund,
    verify,
    settle,
    setDeposit: (depositInput: string) => patch({ depositInput }),
    clearError: () => patch({ error: "", contextExceeded: false }),
  };
}
export type ChatController = ReturnType<typeof useChats>;
