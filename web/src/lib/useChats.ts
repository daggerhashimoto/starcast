import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Keypair } from "@stellar/stellar-sdk";
import { formatStroopsToXlm as xlm } from "../config/contracts";
import {
  MODEL_CATALOG,
  describeGatewayInfo,
  describeModel,
  describeOnChainModel,
  normalizeWorkerUrl,
  resolveModelWorkerUrl,
  type ModelDescriptor,
} from "../config/models";
import { providerRate, scanPromptForSecrets, stopMppStream, syncMppTopUp } from "./mpp";
import {
  openChatChannel,
  parseDeposit,
  PriceChange,
  streamTurn,
  voucherQueue,
  type ChatChannel,
  type ChatTurn,
  type TurnSettings,
} from "./mppChat";
import { disputeEvidence, settleChat, type Settlement, type LogTx } from "./mppSettlement";
import { invokeMppTopUp, invokeMppVerifyVoucherReadonly } from "./stellar";
import { createSessionSigner, getOrCreateProviderDemoKeypair } from "./wallet";
import { checkRecoveredChannel, type RecoveryWallets } from "./chatStorage";
import { useChatRecovery } from "./useChatRecovery";
import type {
  ContractConfig,
  MppChatMessage,
  MppInfoResponse,
  MppProbeState,
  MppSignedVoucher,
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
  wallet: WalletState;
  mppProbe: MppProbeState;
  opmlProbe: OpmlProbeState;
  onSelectModel: (slot: number) => void;
  onSetModelEndpoint: (slot: number, url: string) => void;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  getVoucherKeypair: () => { keypair: Keypair; label: string };
  recoveryKeys: Omit<RecoveryWallets, "provider">;
  onRestore: (buyer: WalletSigner | undefined, entries: TxLogEntry[]) => void;
  onBalanceRefresh: () => void;
  onLogTx: (entry: TxLogEntry) => void;
  onReprobeAll: () => void;
  onSettlement: () => void;
}

const TOP_UP = 20_000_000n;
const initialSettings = { maxTokens: 512, cadence: 8, fraud: false, layer: 29, row: 412 };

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
  depositInput: string;
  settings: TurnSettings;
  draft: string;
  retry: boolean;
  syncPending: boolean;
  quote?: { provider: string; change: PriceChange; reviewed: boolean };
  error: string;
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
    onSetModelEndpoint,
    onLogTx,
    onBalanceRefresh,
    getSignerOrAutoFund,
    getVoucherKeypair,
  } = props;
  const [provider] = useState(() => createSessionSigner(getOrCreateProviderDemoKeypair()));
  // The first entry is the selected chat. Each stream retains its own running totals.
  const [chats, setChats] = useState<Conversation[]>(() => [blank(1)]);
  const nextId = useRef(2);
  const readingPositions = useRef(new Map<string, number>());
  const storage = useChatRecovery(chats, (store) => {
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
  });
  const chat = chats[0];
  const { channel, depositInput, settings, draft, turns, vouchers, settlement } = chat;
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [streamId, setStreamId] = useState("");
  const [stopping, setStopping] = useState(false);
  const [pending, setPending] = useState<Pick<ChatTurn, "prompt" | "action">>();
  const locked = useRef(false);
  const activeStream = useRef("");
  const unsettled = chats.filter((c) => c.channel && !c.settlement?.result).length;
  const closed = !!settlement?.result;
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
        }
      : undefined);
  const endpointInfo = activeEndpointProbe?.info ?? null;
  const endpointSlot =
    Number.isInteger(endpointInfo?.model_slot) && (endpointInfo?.model_slot ?? 0) > 0
      ? endpointInfo!.model_slot
      : null;
  const endpointMatchesSlot =
    !!endpointInfo?.ready && (endpointSlot === null || endpointSlot === selectedSlot);
  const info = endpointMatchesSlot ? endpointInfo : null;
  const slotMismatch =
    !closed && endpointInfo?.ready && endpointSlot !== null && endpointSlot !== selectedSlot
      ? describeGatewayInfo(endpointInfo)
      : null;

  const activeModel = useMemo<ModelDescriptor>(() => {
    if (channel) return describeOnChainModel(channel.model);
    if (info && endpointSlot !== null) return describeGatewayInfo(info);
    const onChain = opmlProbe.slotModels?.[selectedSlot];
    if (onChain) return describeOnChainModel(onChain);
    return describeModel({ slot: selectedSlot });
  }, [channel, info, endpointSlot, opmlProbe.slotModels, selectedSlot]);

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
        ? describeOnChainModel(channel!.model)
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
  const advertised = providerRate(info);
  const quoteKey = `${config.opmlWorkerUrl}#${selectedSlot}`;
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
  const total = turns.reduce((n, t) => n + t.tokens, 0);
  const spent = BigInt(total) * price;
  const remaining = deposit - spent;
  const tampered = turns.find((t) => t.receipt?.bait_and_switch_tampered)?.receipt;
  const open = !!channel && !settlement && !chat.recovery;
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
    if (channel) return;
    const clampedLayer = Math.min(settings.layer, maxLayers - 1);
    const clampedRow = Math.min(settings.row, maxDim - 1);
    if (clampedLayer !== settings.layer || clampedRow !== settings.row) {
      patch((c) => ({
        settings: { ...c.settings, layer: clampedLayer, row: clampedRow },
      }));
    }
  }, [channel, maxLayers, maxDim, settings.layer, settings.row]);
  const available =
    storage.ready &&
    !storage.blocked &&
    !chat.recovery &&
    !busy &&
    !wallet.busy &&
    !settlement &&
    !chat.syncPending &&
    (!quote || quote.reviewed) &&
    !offline &&
    !slotMismatch &&
    !checking &&
    remaining >= price &&
    Number.isInteger(settings.maxTokens) &&
    settings.maxTokens >= 1 &&
    settings.maxTokens <= 2048 &&
    (!settings.fraud ||
      (Number.isInteger(settings.layer) &&
        settings.layer >= 0 &&
        settings.layer < maxLayers &&
        Number.isInteger(settings.row) &&
        settings.row >= 0 &&
        settings.row < maxDim));

  const canSend = available && !guarded && !!draft.trim();
  const canRepeat =
    available && !!lastTurn?.receipt && !!lastTurn.answer && !settings.fraud && !inHistory;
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
    patch({ draft, error: "", retry: false });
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
    setChats((prev) => {
      const empty = prev.find((c) => !c.channel && !c.context.length && !c.draft.trim() && !c.name);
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
  function removeChat(id: number) {
    const removed = chats.find((c) => c.id === id);
    if (locked.current || !removed || (removed.channel && !removed.settlement?.result)) return;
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
    patch({ error: "" });
    try {
      await action();
      return true;
    } catch (e) {
      if (e instanceof PriceChange) {
        patch({ quote: { provider: quoteKey, change: e, reviewed: false } });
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
      setBusy(false);
      setStatus("");
      setStreamId("");
      setStopping(false);
      setPending(undefined);
    }
  }

  function send(approvedPrice?: bigint, action?: ChatTurn["action"]) {
    // A follow-up can never implicitly authorize a new deposit.
    if (
      action
        ? !canRepeat || !channel || !lastTurn
        : !canSend || (!channel && approvedPrice !== price)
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
      patch({ retry: false });
      setPending({ prompt, action });
      let active = channel;
      if (!active) {
        active = await openChatChannel({
          config,
          deposit,
          expectedPrice: price,
          maxTokens: settings.maxTokens,
          provider,
          key: getVoucherKeypair().keypair,
          getSignerOrAutoFund,
          status: setStatus,
        });
        patch({ channel: active });
        log("mpp-stream-channel", "open_channel", active.opening, `${xlm(deposit)} XLM deposited`, {
          channelId: active.channelId,
        });
        onBalanceRefresh();
      }
      setStatus("Waiting for the GPU…");
      const queue = voucherQueue(active, vouchers.length, noteVoucher);
      let started = false;
      try {
        await streamTurn({
          channel: active,
          settings,
          messages: outgoing,
          prior: total,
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
        await queue.drain();
      }
    });
  }

  async function stop() {
    if (!streamId || stopping) return;
    setStopping(true);
    try {
      await stopMppStream(config.opmlWorkerUrl, streamId);
    } catch (e) {
      // A late stop response must not replace a completed turn or affect the next one.
      if (activeStream.current !== streamId) return;
      setStopping(false);
      patch({ error: String(e) });
    }
  }

  async function confirmBalance(active: ChatChannel) {
    setStatus("Syncing the provider balance…");
    const sync = await syncMppTopUp(config.opmlWorkerUrl, active.channelId, active.deposit);
    if (
      !Number.isSafeInteger(sync.remaining_stroops) ||
      BigInt(sync.remaining_stroops) !== active.deposit - spent
    )
      throw new Error("The provider balance still differs from Stellar.");
    patch({ syncPending: false });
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

  function settle(receipt: MppStreamReceiptEvent) {
    if (!channel || closed || (tampered && !receipt.bait_and_switch_tampered)) return;
    void run(async () => {
      let start = settlement;
      if (!start) {
        setStatus("Checking the selected receipt…");
        const bundle = receipt.bait_and_switch_tampered
          ? await disputeEvidence(channel, receipt)
          : undefined;
        let voucher = latest;
        if (
          !voucher?.verifiedByServer ||
          !voucher.isFinal ||
          voucher.streamId !== receipt.stream_id ||
          voucher.cumulativeTokens !== total ||
          voucher.traceRootHex !== receipt.trace_root ||
          voucher.responseHashHex !== receipt.response_hash
        ) {
          // Commit the full conversation cost to the selected (possibly earlier) trace.
          voucher = await voucherQueue(channel, vouchers.length, noteVoucher).enqueue(
            receipt.stream_id,
            total,
            receipt,
          );
        }
        start = { receipt, voucher, bundle, history: [], rounds: [] };
        setSettlement(start);
        props.onSettlement();
      }
      await settleChat(channel, start, setSettlement, setStatus, log);
      onBalanceRefresh();
      props.onReprobeAll();
    });
  }

  return {
    current: chat,
    readingPositions,
    storage,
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
    slotMismatch,
    modelOptions,
    selectModel,
    setModelEndpoint,
    newChatWithModel,
    branchWithModel,
    info,
    price,
    rateLabel,
    deposit,
    total,
    spent,
    remaining,
    latest,
    lastTurn,
    tampered,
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
    verify,
    settle,
    setDeposit: (depositInput: string) => patch({ depositInput }),
    clearError: () => patch({ error: "" }),
  };
}
export type ChatController = ReturnType<typeof useChats>;
