import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Keypair } from "@stellar/stellar-sdk";
import { formatStroopsToXlm as xlm } from "../config/contracts";
import { scanPromptForSecrets, stopMppStream, syncMppTopUp } from "./mpp";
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
import type {
  ContractConfig,
  MppChatMessage,
  MppProbeState,
  MppSignedVoucher,
  MppStreamReceiptEvent,
  TxLogEntry,
  WalletSigner,
  WalletState,
} from "../types/soroban";

interface ChatOptions {
  config: ContractConfig;
  wallet: WalletState;
  mppProbe: MppProbeState;
  getSignerOrAutoFund: (onStatus?: (msg: string) => void) => Promise<WalletSigner>;
  getVoucherKeypair: () => { keypair: Keypair; label: string };
  onBalanceRefresh: () => void;
  onLogTx: (entry: TxLogEntry) => void;
  onReprobeAll: () => void;
  onSettlement: () => void;
}

const TOP_UP = 20_000_000n;
const initialSettings = { maxTokens: 512, cadence: 8, fraud: false, layer: 29, row: 412 };

export interface Conversation {
  id: number;
  name: string;
  channel: ChatChannel | null;
  turns: ChatTurn[];
  vouchers: MppSignedVoucher[];
  transactions: TxLogEntry[];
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
    name: "",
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
  const subject = chat.turns[0]?.prompt ?? chat.draft;
  if (scanPromptForSecrets(subject).length) return "Private conversation";
  return (
    subject.trim().replace(/\s+/g, " ").slice(0, 72) ||
    (chat.channel ? "Channel #" + chat.channel.channelId : "New chat")
  );
}

export function useChats(props: ChatOptions) {
  const { wallet, mppProbe, onLogTx, onBalanceRefresh, getSignerOrAutoFund, getVoucherKeypair } =
    props;
  const [provider] = useState(() => createSessionSigner(getOrCreateProviderDemoKeypair()));
  // The first entry is the selected chat. No prompts, signatures or signers
  // are serialized into history. Each stream retains its own running totals.
  const [chats, setChats] = useState<Conversation[]>(() => [blank(1)]);
  const nextId = useRef(2);
  const chat = chats[0];
  const { channel, depositInput, settings, draft, turns, vouchers, settlement } = chat;
  const [override, setOverride] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [streamId, setStreamId] = useState("");
  const [stopping, setStopping] = useState(false);
  const [pendingPrompt, setPendingPrompt] = useState("");
  const locked = useRef(false);
  const activeStream = useRef("");
  const unsettled = chats.filter((c) => c.channel && !c.settlement?.result).length;
  const config = channel?.config ?? props.config;
  const info =
    channel && channel.config.opmlWorkerUrl !== props.config.opmlWorkerUrl
      ? null
      : mppProbe.mppInfo;

  const deposit = channel?.deposit ?? parseDeposit(depositInput);
  const advertised = info?.price_per_token_stroops;
  const quote = chat.quote?.provider === config.opmlWorkerUrl ? chat.quote : undefined;
  const offline = !channel && mppProbe.infoChecked && !mppProbe.infoLoading && !info?.ready;
  const checking = !channel && mppProbe.infoLoading;
  const price =
    channel?.price ??
    quote?.change.current ??
    (advertised && advertised > 0 && Number.isSafeInteger(advertised) ? BigInt(advertised) : 1000n);
  const latest = vouchers.at(-1);
  const lastTurn = turns.at(-1);
  const total = turns.reduce((n, t) => n + t.tokens, 0);
  const spent = BigInt(total) * price;
  const remaining = deposit - spent;
  const tampered = turns.find((t) => t.receipt?.bait_and_switch_tampered)?.receipt;
  const closed = !!settlement?.result;
  const open = !!channel && !settlement;
  const messages = useMemo(() => {
    const history: MppChatMessage[] = [];
    for (const turn of turns) {
      if (!turn.answer.trim()) continue;
      history.push(
        { role: "user", content: turn.prompt },
        { role: "assistant", content: turn.answer },
      );
    }
    return [...history, { role: "user" as const, content: draft.trim() }];
  }, [turns, draft]);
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
  useEffect(() => setOverride(false), [config.opmlWorkerUrl]);
  const canSend =
    !busy &&
    !wallet.busy &&
    !settlement &&
    !guarded &&
    !chat.syncPending &&
    (!quote || quote.reviewed) &&
    !offline &&
    !checking &&
    !!draft.trim() &&
    remaining >= price &&
    Number.isInteger(settings.maxTokens) &&
    settings.maxTokens >= 1 &&
    settings.maxTokens <= 2048 &&
    (!settings.fraud ||
      (Number.isInteger(settings.layer) &&
        settings.layer >= 0 &&
        settings.layer < 48 &&
        Number.isInteger(settings.row) &&
        settings.row >= 0 &&
        settings.row < 2048));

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
      const empty = prev.find((c) => !c.channel && !c.draft.trim() && !c.name);
      if (!empty) return [blank(id), ...prev];
      return [empty, ...prev.filter((c) => c.id !== empty.id)];
    });
  }, []);
  function removeChat(id: number) {
    const removed = chats.find((c) => c.id === id);
    if (locked.current || !removed || (removed.channel && !removed.settlement?.result)) return;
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
    if (locked.current || wallet.busy) return false;
    locked.current = true;
    setBusy(true);
    patch({ error: "" });
    try {
      await action();
      return true;
    } catch (e) {
      if (e instanceof PriceChange) {
        patch({ quote: { provider: config.opmlWorkerUrl, change: e, reviewed: false } });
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
      setPendingPrompt("");
    }
  }

  function send(approvedPrice?: bigint) {
    // A follow-up can never implicitly authorize a new deposit.
    if (!canSend || (!channel && approvedPrice !== price)) return;
    void run(async () => {
      patch({ retry: false });
      setPendingPrompt(draft.trim());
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
          messages,
          prior: total,
          queue,
          status: setStatus,
          update(turn) {
            if (!started) {
              started = true;
              setPendingPrompt("");
              edit("");
              activeStream.current = turn.streamId;
              setStreamId(turn.streamId);
              change({ fraud: false });
            }
            if (turn.receipt) {
              activeStream.current = "";
              setStreamId("");
            }
            patch({ turns: [...turns, turn] });
          },
        });
      } catch (error) {
        if (!started) patch({ retry: true });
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
    chats,
    unsettled,
    selectChat,
    newChat,
    removeChat,
    renameChat,
    provider,
    config,
    info,
    price,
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
    pendingPrompt,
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
