/**
 * Chats: what was said, kept in this browser, and the one reply that may be on its way. Only messages
 * and their public route choices are stored. No signing key, signature or wallet authority is kept.
 */

import { nanodollarsToNumber } from "./amounts.js";
import type { BillingObserver } from "./activity.js";
import { type Attachment, composeMessage, readAttachments } from "./attachments.js";
import { utf8Length } from "./bytes.js";
import type { TurnEvent, TurnRequest } from "./channel.js";
import { CHAT_PREFIX as THREAD_PREFIX } from "./chat_history.js";
import type { DirectoryOffering } from "./directory.js";
import { E2eeError } from "./e2ee.js";
import {
  InsufficientFundsError,
  NetworkError,
  ReceiptError,
  ReplyError,
  SellerResponseError,
  WalletSetupError,
} from "./errors.js";
import type { FreeProof, FreeQuota, RelayEvent, RelayModel, RelayRequest } from "./free_relay.js";
import type { OfferingSpec } from "./manifest.js";
import { processorPath } from "./market.js";
import { FILTERS, type Filter } from "./navigation.js";
import { type Usage, estimateInputTokens, readUsage } from "./metering.js";
import {
  type CanonicalMessage,
  FINISH_REASONS,
  type FinishReason,
  REASONING_EFFORTS,
  type ReasoningEffort,
  type SignedReceipt,
  receiptHashHex,
} from "./protocol.js";
import type { BuyOptions, SettleResult } from "./session.js";
import { LedgerError } from "./soroban.js";
import { type KeyValueStorage, browserStorage } from "./storage.js";
import { Store } from "./store.js";
import {
  type JsonRecord,
  errorText,
  optional,
  readArray,
  readBoolean,
  readFinite,
  readHex,
  readInteger,
  readOneOf,
  readRecord,
  readString,
  readText,
} from "./validate.js";
import { type SearchProgress, type WebSource, readWebSources } from "./web_search.js";

/** The bill of one reply. The seller signed it, this browser checked it, and it is paid. */
export interface TurnReceipt {
  turnCostUsdc: number;
  usage: Usage;
  /** SHA-256 of the signed receipt. The voucher that pays it names this hash. */
  receiptHash: string;
  sellerAddress: string;
  channelId: string;
}

/** What the free relay said about its reply. It signs nothing, and there is nothing to pay. */
export interface RelayNote {
  /** As the relay counts them, thoughts included. */
  tokens: number;
  tokensPerSec: number | null;
  /** SHA-256 of the whole reply, which this browser checked. Null until the reply has ended. */
  responseHash: string | null;
}

export interface ChatError {
  /**
   * For the UI to choose what to offer: `no_deposit`, `session_key_not_authorized`,
   * `module_not_approved`, `insufficient_funds`, `price_changed`, `encryption_refused`, `wrong_bill`,
   * `offline`, `message_too_long`, or a seller's own code such as `overloaded`.
   */
  code: string;
  message: string;
  /** The same message may work later. */
  retryable: boolean;
}

export type MessageStatus = "streaming" | "complete" | "stopped" | "error";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  /** What the model thought before it answered, if it shows that. */
  reasoning: string;
  createdAt: number;
  status: MessageStatus;
  /** Why the model ended its reply. With `length` it had more to say. */
  finishReason: FinishReason | null;
  error: ChatError | null;
  /** Null for a reply without a bill so far. One that was stopped is billed along with the next message. */
  receipt: TurnReceipt | null;
  /** It went from this browser to the seller, or back, end-to-end encrypted. */
  encrypted: boolean;
  /** The model that was asked, by its `service_id`. */
  model: string;
  /** A boundary for reusing history. Older messages with unknown recipients stay local. */
  recipient?: string;
  /** Earlier messages that were left out because the model could not have read them all. */
  omittedMessages: number;
  // The others are missing where they do not apply.
  /** Files that went along with a question. */
  attachments?: Attachment[];
  /** Pages that the reply was written from. */
  sources?: WebSource[];
  /** What the relay is looking up right now. Gone once it answers, and not read back from the storage. */
  search?: SearchProgress;
  /** Set on every reply of the free relay, and on no other. */
  relay?: RelayNote;
  /** Earlier messages that were encrypted for a seller, and so stayed out of a request that was not. */
  withheldMessages?: number;
}

export interface ChatThread {
  id: string;
  /** The beginning of the first message. */
  title: string;
  createdAt: number;
  updatedAt: number;
  /** `DirectoryOffering.id` or `RelayModel.id` of the model in use, or null for the default. */
  offeringId: string | null;
  /** Last reviewed public seller terms, without the manifest signature or any signing authority. */
  selection?: { terms: string; filters: Filter[]; outputLimit?: number };
  /** How long the model is to think, or null for its own setting. Only models that reason are told. */
  effort: ReasoningEffort | null;
  messages: ChatMessage[];
}

export interface ChatSnapshot {
  /** Newest first. */
  threads: ChatThread[];
  /** Null for a new chat that nobody has written in yet. */
  activeThreadId: string | null;
  /** The model picked for a new chat, which becomes its own with the first message. */
  newChatOfferingId: string | null;
  newChatEffort: ReasoningEffort | null;
  /** The chat that a reply is on its way to. Only one at a time is. */
  streamingThreadId: string | null;
  isSettling: boolean;
  /** False if this browser refused to store the last change, for example because it is full. */
  isSaved: boolean;
}

/** `BuyerSession`, as far as chats need it. */
export interface TurnSource {
  infer(target: DirectoryOffering, request: TurnRequest, options: BuyOptions): AsyncGenerator<TurnEvent>;
  settleAll(signal?: AbortSignal): Promise<SettleResult[]>;
}

const MAX_MESSAGES = 2_000;
const MAX_TEXT_LENGTH = 2_000_000;
const TITLE_LENGTH = 60;
/**
 * A reply longer than this is rare in a chat, and the reserve has to cover all of it. Thoughts count as
 * output too, so a model that is to think longer gets more, or nothing would be left for its answer.
 */
const MAX_OUTPUT_TOKENS: Record<ReasoningEffort, number> = { low: 4_096, medium: 4_096, high: 8_192, max: 16_384 };
/** Left free for the model's chat template. */
const TEMPLATE_TOKENS = 256;
/** Bytes that JSON puts around each message. */
const MESSAGE_WRAPPER_BYTES = 80;
/** A reply comes in many small pieces, and nobody sees more than this many of them a second. */
const SHOW_EVERY_MS = 33;
const SAVE_EVERY_MS = 2_000;

/** `FreeRelay`, as far as chats need it. */
export interface RelaySource {
  infer(request: RelayRequest, signal: AbortSignal): AsyncGenerator<RelayEvent>;
}

export interface FreeTurnOptions {
  observe?: BillingObserver;
  attachments?: readonly Attachment[];
  /** Ignored while the chat has files in it, whose words could end up in a search. */
  search?: boolean;
  /** Counts the reply by a key. Null counts it by network address. */
  proof?: FreeProof | null;
  onQuota?: (quota: FreeQuota) => void;
}

/** What one turn needs, whoever answers it. */
interface Turn {
  threadId: string;
  messageId: string;
  history: ChatMessage[];
  /** The new message with its files. */
  content: string;
  effort: ReasoningEffort | null;
  signal: AbortSignal;
  update: (change: Partial<ChatMessage>) => void;
}

export interface ChatEngineOptions {
  storage?: KeyValueStorage;
  now?: () => number;
  newId?: () => string;
}

export class ChatEngine extends Store<ChatSnapshot> {
  readonly #storage: KeyValueStorage;
  readonly #now: () => number;
  readonly #newId: () => string;
  #running: { abort: AbortController; ended: Promise<void> } | null = null;

  constructor(options: ChatEngineOptions = {}) {
    super({
      threads: [],
      activeThreadId: null,
      newChatOfferingId: null,
      newChatEffort: null,
      streamingThreadId: null,
      isSettling: false,
      isSaved: true,
    });
    this.#storage = options.storage ?? browserStorage;
    this.#now = options.now ?? Date.now;
    this.#newId = options.newId ?? (() => globalThis.crypto.randomUUID());
    this.reload();
  }

  /**
   * Reads the chats again. `changed` is the key of a `storage` event, by which the browser tells that
   * another tab wrote something: then it reads only that chat, or none. Null means all of them.
   */
  reload(changed: string | null = null): void {
    if (changed !== null && !changed.startsWith(THREAD_PREFIX)) return;
    const { streamingThreadId, activeThreadId, threads } = this.state;
    let keys: string[];
    try {
      keys = changed === null ? this.#storage.keys(THREAD_PREFIX) : [changed];
    } catch {
      return;
    }
    // The chat that is being written to is newer here.
    const isKept = ({ id }: ChatThread) => id === streamingThreadId || (changed !== null && THREAD_PREFIX + id !== changed);
    const kept = threads.filter(isKept);
    const read = keys.flatMap((key) => this.#read(key)).filter((thread) => !kept.some(({ id }) => id === thread.id));
    const all = [...kept, ...read];
    this.set({
      threads: sortThreads(all),
      activeThreadId: all.some((thread) => thread.id === activeThreadId) ? activeThreadId : null,
    });
  }

  // --- Chats ---------------------------------------------------------------

  newChat(): void {
    this.set({ activeThreadId: null });
  }

  selectChat(id: string): void {
    if (this.#thread(id)) this.set({ activeThreadId: id });
  }

  deleteChat(id: string): void {
    if (this.state.streamingThreadId === id) this.stopGeneration();
    this.set({
      threads: this.state.threads.filter((thread) => thread.id !== id),
      activeThreadId: this.state.activeThreadId === id ? null : this.state.activeThreadId,
    });
    this.#save(id);
  }

  /** Switching the route starts a separate chat. The earlier one keeps its original recipient. */
  selectOffering(offeringId: string | null): void {
    const { activeThreadId } = this.state;
    const same = activeThreadId !== null && this.#thread(activeThreadId)?.offeringId === offeringId;
    this.set({ newChatOfferingId: offeringId, activeThreadId: same ? activeThreadId : null });
  }

  /** For the chat on show, and for new ones. */
  selectEffort(effort: ReasoningEffort | null): void {
    const { activeThreadId } = this.state;
    this.set({ newChatEffort: effort });
    if (activeThreadId === null) return;
    this.#changeThread(activeThreadId, (thread) => ({ ...thread, effort }));
    this.#save(activeThreadId);
  }

  // --- Turns ---------------------------------------------------------------

  /**
   * Adds a message to the chat on show and streams the reply into it. The promise resolves when the
   * reply has ended, also if that was an error: then the reply's `error` says why.
   */
  sendMessage(
    source: TurnSource,
    target: DirectoryOffering,
    text: string,
    { attachments, outputLimit, ...options }: BuyOptions & { attachments?: readonly Attachment[]; outputLimit?: number } = {},
  ): Promise<void> {
    const approval = options.approval;
    const about = { offeringId: target.id, model: target.offering.service_id, encrypted: target.supportsE2ee,
      recipient: recipientOf(target), ...(approval ? { selection: { terms: approval.terms, filters: approval.filters ?? [],
        ...(outputLimit !== undefined ? { outputLimit } : {}) } } : {}) };
    return this.#send(about, text, attachments, async ({ history, content, effort, signal, update, threadId, messageId }) => {
      const { request, omitted, withheld } = prepareRequest(target, history, content, effort, outputLimit);
      update({ omittedMessages: omitted, ...(withheld ? { withheldMessages: withheld } : {}) });
      let [said, thought] = ["", ""];
      for await (const event of source.infer(target, request, { ...options, signal, threadId, messageId })) {
        if (event.type === "delta" && "text" in event) update({ text: (said += event.text) });
        else if (event.type === "delta" && "reasoning" in event) update({ reasoning: (thought += event.reasoning) });
        else if (event.type === "done") update({ finishReason: event.finish_reason });
        else if (event.type === "receipt") update({ receipt: await toTurnReceipt(event.receipt, target) });
      }
    });
  }

  /** The same, answered by the free relay: not encrypted end to end, and without a bill. */
  sendFreeMessage(source: RelaySource, model: RelayModel, text: string, options: FreeTurnOptions = {}): Promise<void> {
    const { attachments, search = false, proof = null, onQuota } = options;
    const relay: RelayNote = { tokens: 0, tokensPerSec: null, responseHash: null };
    const about = { offeringId: model.id, model: model.name, encrypted: false, relay, recipient: `relay:${model.id}` };
    return this.#send(about, text, attachments, async ({ history, content, effort, signal, update, threadId, messageId }) => {
      const allowance = proof ? model.wallet : model.guest;
      if (!allowance) throw new ReplyError("wallet_needed", `Connect a wallet to use ${model.name} for free.`);
      const maxTokens = Math.min(allowance.maxTokens, Math.ceil(model.contextTokens / 2));
      const { turns: open, withheld } = turnsFor(history, false, about.recipient);
      const { messages, kept } = fitContext(open, content, model.contextTokens - maxTokens);
      // Also files that no longer fit into what is sent: later replies may still quote them.
      const hasFiles = Boolean(attachments?.length) || history.some((m) => m.attachments?.length && !m.encrypted);
      update({ omittedMessages: 2 * (open.length - kept.length), ...(withheld ? { withheldMessages: withheld } : {}) });
      const request: RelayRequest = {
        model,
        messages: messages.map(([role, words]) => ({ role, content: words })),
        maxTokens,
        effort,
        search: search && model.canSearch && !hasFiles,
        proof,
      };
      let [said, thought] = ["", ""];
      const requestId = messageId;
      await options.observe?.({ stage: "submitted", requestId, serviceId: model.name, encrypted: false,
        processors: "Starcast relay and upstream provider", startedAt: this.#now(), threadId, messageId });
      let complete = false;
      try {
        for await (const event of source.infer(request, signal)) {
          if (event.type === "started" || event.type === "done") {
            if (event.quota) onQuota?.(event.quota);
          }
          if (event.type === "delta") {
            if (event.isThought) thought += event.text;
            else said += event.text;
            relay.tokens = event.tokens;
            update({ ...splitThoughts(thought, said), relay: { ...relay }, search: undefined });
          } else if (event.type === "search") update({ search: event.progress ?? undefined });
          else if (event.type === "sources") update({ search: undefined, ...(event.sources.length ? { sources: event.sources } : {}) });
          else if (event.type === "done") {
            const { finishReason, responseHash, tokensPerSec } = event;
            update({ finishReason, relay: { ...relay, responseHash, tokensPerSec } });
            complete = true;
          }
        }
      } finally {
        await options.observe?.({ stage: complete ? "free" : "interrupted", requestId });
      }
    });
  }

  async #send(
    about: Pick<ChatMessage, "model" | "encrypted" | "relay" | "recipient"> & Pick<ChatThread, "selection"> & { offeringId: string },
    text: string,
    attachments: readonly Attachment[] = [],
    run: (turn: Turn) => Promise<void>,
  ): Promise<void> {
    const written = text.trim();
    const content = composeMessage(written, attachments);
    if (content === "" || this.#running) return;
    const abort = new AbortController();
    const threadId = this.state.activeThreadId ?? this.#newId();
    const createdAt = this.#now();
    const message = (role: ChatMessage["role"], change: Partial<ChatMessage>): ChatMessage => ({
      id: this.#newId(),
      role,
      text: "",
      reasoning: "",
      createdAt,
      status: "complete",
      finishReason: null,
      error: null,
      receipt: null,
      encrypted: about.encrypted,
      recipient: about.recipient,
      model: about.model,
      omittedMessages: 0,
      ...change,
    });
    const earlier = this.#thread(threadId);
    const history = [...(earlier?.messages ?? [])];
    const question = message("user", { text: written, ...(attachments.length ? { attachments: [...attachments] } : {}) });
    const reply = message("assistant", { status: "streaming", ...(about.relay ? { relay: { ...about.relay } } : {}) });
    const thread: ChatThread = {
      id: threadId,
      title: earlier?.title ?? titleOf(written || attachments[0]!.name),
      createdAt: earlier?.createdAt ?? createdAt,
      updatedAt: createdAt,
      offeringId: about.offeringId,
      ...(about.selection ? { selection: about.selection } : {}),
      effort: earlier ? earlier.effort : this.state.newChatEffort,
      messages: [...history, question, reply],
    };
    const ended = this.#runTurn(thread, reply, abort.signal, (update) =>
      run({ history, content, effort: thread.effort, signal: abort.signal, update, threadId, messageId: reply.id }));
    this.#running = { abort, ended };
    await ended;
  }

  async #runTurn(
    thread: ChatThread,
    reply: ChatMessage,
    signal: AbortSignal,
    run: (update: Turn["update"]) => Promise<void>,
  ): Promise<void> {
    this.set({
      threads: sortThreads([thread, ...this.state.threads.filter((other) => other.id !== thread.id)]),
      activeThreadId: thread.id,
      streamingThreadId: thread.id,
    });
    this.#save(thread.id);

    let current = reply;
    let shownAt = 0;
    let savedAt = this.#now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const show = () => {
      clearTimeout(timer);
      timer = undefined;
      shownAt = Date.now();
      this.#changeThread(thread.id, (t) => ({
        ...t,
        updatedAt: this.#now(),
        messages: t.messages.map((m) => (m.id === current.id ? current : m)),
      }));
      if (this.#now() - savedAt < SAVE_EVERY_MS) return;
      savedAt = this.#now();
      this.#save(thread.id);
    };
    const update = (change: Partial<ChatMessage>) => {
      current = { ...current, ...change };
      timer ??= setTimeout(show, Math.max(shownAt + SHOW_EVERY_MS - Date.now(), 0));
    };

    try {
      await run(update);
      update({ status: "complete" });
    } catch (err) {
      // Whatever else went wrong because of it, the user wanted it to stop.
      if (signal.aborted && !(err instanceof ReceiptError)) update({ status: "stopped" });
      else update({ status: "error", error: toChatError(err) });
    }
    delete current.search;
    show();
    this.#running = null;
    this.set({ streamingThreadId: null });
    this.#save(thread.id);
  }

  /** Ends the reply where it is. The seller bills what it wrote so far along with the next message. */
  stopGeneration(): void {
    this.#running?.abort.abort();
  }

  /** Stops a reply, if there is one, and has every seller settle. */
  async settleOpenChannels(source: TurnSource): Promise<SettleResult[]> {
    this.set({ isSettling: true });
    try {
      this.stopGeneration();
      await this.#running?.ended;
      return await source.settleAll();
    } finally {
      this.set({ isSettling: false });
    }
  }

  async settleChannel(source: { settleChannel(id: string): Promise<SettleResult | null> }, id: string) {
    if (this.state.isSettling || this.#running) return null;
    this.set({ isSettling: true });
    try { return await source.settleChannel(id); }
    finally { this.set({ isSettling: false }); }
  }

  // --- State and storage ---------------------------------------------------

  #thread(id: string): ChatThread | undefined {
    return this.state.threads.find((thread) => thread.id === id);
  }

  #changeThread(id: string, change: (thread: ChatThread) => ChatThread): void {
    this.set({ threads: this.state.threads.map((thread) => (thread.id === id ? change(thread) : thread)) });
  }

  /** Empty for a chat that is gone or cannot be read. */
  #read(key: string): ChatThread[] {
    try {
      const thread = readThread(JSON.parse(this.#storage.getItem(key) ?? "null"));
      return THREAD_PREFIX + thread.id === key ? [thread] : [];
    } catch {
      return [];
    }
  }

  /** Writes one chat, or removes it if it is gone here. */
  #save(id: string): void {
    const thread = this.#thread(id);
    try {
      if (thread) this.#storage.setItem(THREAD_PREFIX + id, JSON.stringify(thread));
      else this.#storage.removeItem(THREAD_PREFIX + id);
      if (!this.state.isSaved) this.set({ isSaved: true });
    } catch {
      this.set({ isSaved: false });
    }
  }
}

function sortThreads(threads: ChatThread[]): ChatThread[] {
  return [...threads].sort((a, b) => b.updatedAt - a.updatedAt);
}

function titleOf(text: string): string {
  const line = text.replace(/\s+/g, " ");
  const letters = [...line];
  return letters.length > TITLE_LENGTH ? `${letters.slice(0, TITLE_LENGTH - 1).join("")}…` : line;
}

export function recipientOf(target: DirectoryOffering): string {
  return JSON.stringify([target.id, target.supportsE2ee, ...processorPath(target.offering)]);
}

/** Shared by the quote and the actual send, so the quote includes the same history and file text. */
export function prepareRequest(target: DirectoryOffering, history: readonly ChatMessage[], content: string,
  effort: ReasoningEffort | null, outputLimit?: number) {
  const { turns, withheld } = turnsFor(history, target.supportsE2ee, recipientOf(target));
  return { ...buildRequest(target.offering, turns.flat(), content, effort, outputLimit), withheld };
}

/** As much of the chat as the model can read, newest first, and always the new message. */
export function buildRequest(
  offering: OfferingSpec,
  history: readonly ChatMessage[],
  content: string,
  wanted: ReasoningEffort | null = null,
  outputLimit?: number,
): { request: TurnRequest; omitted: number } {
  const effort = offering.supports_reasoning ? wanted : null;
  const maxOutput = outputLimit ?? Math.min(offering.max_output_tokens, MAX_OUTPUT_TOKENS[effort ?? "medium"], Math.ceil(offering.context_length / 2));
  if (!Number.isSafeInteger(maxOutput) || maxOutput < 1 || maxOutput > offering.max_output_tokens ||
      maxOutput + TEMPLATE_TOKENS >= offering.context_length) throw new ReplyError("output_limit", "Choose a smaller output limit");
  const turns = answeredTurns(history);
  const { messages, kept } = fitContext(turns, content, offering.context_length - maxOutput);
  return {
    request: {
      service_id: offering.service_id,
      messages: messages.map(([role, text]): CanonicalMessage => ({ role, content: [{ type: "text", text }] })),
      max_output_tokens: maxOutput,
      ...(effort ? { reasoning_effort: effort } : {}),
    },
    omitted: 2 * (turns.length - kept.length),
  };
}

type AnsweredTurn = [question: ChatMessage, answer: ChatMessage];

/** `inputTokens` is what the model can read besides its own reply. */
function fitContext(turns: readonly AnsweredTurn[], content: string, inputTokens: number) {
  const room = inputTokens - TEMPLATE_TOKENS;
  const size = (text: string) => estimateInputTokens(utf8Length(JSON.stringify(text)) + MESSAGE_WRAPPER_BYTES);
  let used = size(content);
  if (used > room) {
    throw new ReplyError("message_too_long", "This message is too long for the model. Shorten it and try again.");
  }
  const messages: [role: "user" | "assistant", text: string][] = [["user", content]];
  let first = turns.length;
  for (; first > 0; first--) {
    const [question, answer] = turns[first - 1]!;
    const asked = composeMessage(question.text, question.attachments);
    used += size(asked) + size(answer.text);
    if (used > room) break;
    messages.unshift(["user", asked], ["assistant", answer.text]);
  }
  return { messages, kept: turns.slice(first) };
}

/** Some models write their thoughts into the answer, between two tags. */
function splitThoughts(thought: string, said: string): Pick<ChatMessage, "text" | "reasoning"> {
  const start = said.trimStart();
  const [open, close] = ["<think>", "</think>"];
  if (thought || !start.startsWith(open)) return { reasoning: thought.replace(/<\/?think>/g, "").trimStart(), text: said.trimStart() };
  const end = start.indexOf(close);
  if (end < 0) return { reasoning: start.slice(open.length).trimStart(), text: "" };
  return { reasoning: start.slice(open.length, end).trim(), text: start.slice(end + close.length).trimStart() };
}

/** A question without any answer is left out: most models expect the two sides to take turns. */
function answeredTurns(history: readonly ChatMessage[]): AnsweredTurn[] {
  return history.flatMap((answer, i): AnsweredTurn[] => {
    const question = history[i - 1];
    if (answer.role !== "assistant" || question?.role !== "user" || answer.text.trim() === "") return [];
    return [[question, answer]];
  });
}

/**
 * The turns that the next model may read. One that was encrypted for a seller never goes out in plain text:
 * not to the relay, and not to a seller without a key.
 */
function turnsFor(history: readonly ChatMessage[], isEncrypted: boolean, recipient: string) {
  const all = answeredTurns(history);
  const turns = all.filter(pair => pair.every(message => message.recipient === recipient && (isEncrypted || !message.encrypted)));
  return { turns, withheld: 2 * (all.length - turns.length) };
}

async function toTurnReceipt(receipt: SignedReceipt, target: DirectoryOffering): Promise<TurnReceipt> {
  return {
    turnCostUsdc: nanodollarsToNumber(BigInt(receipt.turn_nusd)),
    usage: receipt.usage,
    receiptHash: await receiptHashHex(receipt),
    sellerAddress: target.sellerAddress,
    channelId: receipt.channel_id,
  };
}

export function toChatError(err: unknown): ChatError {
  const as = (code: string, retryable = false): ChatError => ({ code, message: errorText(err), retryable });
  if (err instanceof WalletSetupError) return as(err.reason);
  if (err instanceof InsufficientFundsError) return as("insufficient_funds");
  if (err instanceof E2eeError) {
    const message = err.reason === "bad_message"
      ? "Couldn’t verify the reply. Try another model."
      : "Couldn’t verify the connection. Choose another model.";
    return { code: "encryption_refused", message, retryable: false };
  }
  if (err instanceof ReceiptError) return as("wrong_bill");
  if (err instanceof NetworkError) return as("offline", true);
  if (err instanceof SellerResponseError || err instanceof ReplyError || err instanceof LedgerError) {
    return as(err.code, err.retryable);
  }
  return as("unknown");
}

// ---------------------------------------------------------------------------
// Reading what was stored
// ---------------------------------------------------------------------------

function readThread(value: unknown): ChatThread {
  const raw = readRecord(value, "chat");
  const choice = optional(raw.selection, value => readRecord(value, "chat.selection"));
  return {
    id: readString(raw.id, "chat.id", 64),
    title: readText(raw.title, "chat.title").slice(0, TITLE_LENGTH),
    createdAt: readInteger(raw.createdAt, "chat.createdAt"),
    updatedAt: readInteger(raw.updatedAt, "chat.updatedAt"),
    offeringId: optional(raw.offeringId, (v) => readString(v, "chat.offeringId", 256)) ?? null,
    ...(choice ? { selection: {
      terms: readString(choice.terms, "chat.selection.terms", 65_536),
      filters: readArray(choice.filters, "chat.selection.filters", FILTERS.length)
        .map(v => readOneOf(v, "chat.selection.filter", FILTERS)),
      ...(choice.outputLimit === undefined ? {} : { outputLimit: readInteger(choice.outputLimit, "chat.selection.outputLimit", 1) }),
    } } : {}),
    effort: optional(raw.effort, (v) => readOneOf(v, "chat.effort", REASONING_EFFORTS)) ?? null,
    messages: readArray(raw.messages, "chat.messages", Number.MAX_SAFE_INTEGER)
      .slice(-MAX_MESSAGES)
      .map((m) => readMessage(readRecord(m, "message"))),
  };
}

function readMessage(raw: JsonRecord): ChatMessage {
  const status = readOneOf(raw.status, "message.status", ["streaming", "complete", "stopped", "error"]);
  const sources = readWebSources(raw.sources);
  const attachments = optional(raw.attachments, readAttachments);
  const withheld = optional(raw.withheldMessages, (v) => readInteger(v, "message.withheldMessages"));
  const relay = optional(raw.relay, (v): RelayNote => {
    const note = readRecord(v, "message.relay");
    return {
      tokens: readInteger(note.tokens, "relay.tokens"),
      tokensPerSec: optional(note.tokensPerSec, (n) => readFinite(n, "relay.tokensPerSec", 0, 1_000_000)) ?? null,
      responseHash: optional(note.responseHash, (n) => readHex(n, "relay.responseHash", 32)) ?? null,
    };
  });
  return {
    id: readString(raw.id, "message.id", 64),
    role: readOneOf(raw.role, "message.role", ["user", "assistant"]),
    text: readText(raw.text, "message.text").slice(0, MAX_TEXT_LENGTH),
    reasoning: readText(raw.reasoning, "message.reasoning").slice(0, MAX_TEXT_LENGTH),
    createdAt: readInteger(raw.createdAt, "message.createdAt"),
    // The page was closed in the middle of it.
    status: status === "streaming" ? "stopped" : status,
    finishReason: optional(raw.finishReason, (v) => readOneOf(v, "message.finishReason", FINISH_REASONS)) ?? null,
    error: optional(raw.error, (v) => {
      const error = readRecord(v, "message.error");
      return {
        code: readString(error.code, "error.code", 128),
        message: readText(error.message, "error.message"),
        retryable: readBoolean(error.retryable, "error.retryable"),
      };
    }) ?? null,
    receipt: optional(raw.receipt, (v) => {
      const receipt = readRecord(v, "message.receipt");
      return {
        turnCostUsdc: readFinite(receipt.turnCostUsdc, "receipt.turnCostUsdc", 0, Number.MAX_SAFE_INTEGER),
        usage: readUsage(receipt.usage),
        receiptHash: readHex(receipt.receiptHash, "receipt.receiptHash", 32),
        sellerAddress: readString(receipt.sellerAddress, "receipt.sellerAddress", 64),
        channelId: readHex(receipt.channelId, "receipt.channelId", 32),
      };
    }) ?? null,
    encrypted: readBoolean(raw.encrypted, "message.encrypted") && !relay,
    ...(typeof raw.recipient === "string" && raw.recipient.length <= 512 ? { recipient: raw.recipient } : {}),
    model: readString(raw.model, "message.model", 128),
    omittedMessages: readInteger(raw.omittedMessages, "message.omittedMessages"),
    ...(attachments?.length ? { attachments } : {}),
    ...(sources.length ? { sources } : {}),
    ...(relay ? { relay } : {}),
    ...(withheld ? { withheldMessages: withheld } : {}),
  };
}
