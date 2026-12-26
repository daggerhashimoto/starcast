import type { Keypair } from "@stellar/stellar-sdk";
import type { Conversation } from "./useChats";
import { lastNumber, withVoucher, type ChatChannel, type ChatTurn } from "./mppChat";
import type {
  MppSignedVoucher,
  MppStreamReceiptEvent,
  WalletMode,
  WalletSigner,
} from "../types/soroban";
import { fetchMppReceipt, scanPromptForSecrets, getKeypairEd25519PkHex } from "./mpp";
import { sanitizeWebSearchSources } from "./freeTier";
import { createFreighterSigner, createSessionSigner } from "./wallet";
import { DEFAULT_NETWORK_PASSPHRASE, openedToken } from "../config/contracts";
import { normalizeWorkerUrl } from "../config/models";
import { invokeMppGetChannel, sha256Hex } from "./stellar";
import { StreamTextAccumulator } from "./thinking";
import { named, savedCharge, type LeaseCharge, type OpenReply } from "./unpaid";
import type { PendingVaultOpen, VaultLease, VaultRecord } from "./useVault";

const sessionKey = "starcast.tab.v1";
const ownerKey = "starcast.owner.v1";
export function hasSnapshot() {
  try {
    return !!sessionStorage.getItem(sessionKey);
  } catch {
    return false;
  }
}

const tabLock = (id: string) => "starcast.chat." + id;

async function heldLocks() {
  const { held = [] } = await navigator.locks.query();
  return new Set(held.map((lock) => lock.name));
}
/** A tab holds a lock under its own name for as long as it is open. */
export const tabIsOpen = async (id: string) => (await heldLocks()).has(tabLock(id));

/** Takes a lock and returns how to let go of it, or nothing if it was only wanted when free. */
const hold = (name: string, options: LockOptions) =>
  new Promise<(() => void) | undefined>((resolve, reject) => {
    void navigator.locks
      .request(name, options, (lock) => {
        if (!lock) return resolve(undefined);
        return new Promise<void>((release) => resolve(release));
      })
      .catch(reject);
  });

// Browsers can copy a tab's sessionStorage into a duplicate window. Only one
// document may use that tab's voucher sequence, even with the same wallet.
async function ownTab() {
  if (!navigator.locks) throw new Error("Cannot verify tab ownership.");
  const claim = (id: string) => hold(tabLock(id), { ifAvailable: true });
  const existing = sessionStorage.getItem(ownerKey);
  const id = existing ?? crypto.randomUUID();
  const release = await claim(id);
  if (release) {
    try {
      sessionStorage.setItem(ownerKey, id);
    } catch (error) {
      release();
      throw error;
    }
    return { id, duplicate: false, release };
  }
  const next = crypto.randomUUID();
  sessionStorage.removeItem(sessionKey);
  sessionStorage.setItem(ownerKey, next);
  const fresh = await claim(next);
  if (!fresh) throw new Error("Cannot verify tab ownership.");
  return { id: next, duplicate: true, release: fresh };
}
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const protectedText = (text: string) => !!scanPromptForSecrets(text).length;
const hidden = "[Sensitive text omitted]";

type SavedChannel = Omit<ChatChannel, "key" | "buyer" | "provider"> & {
  buyer: string;
  mode: WalletMode;
  provider: string;
  voucherKey: string;
};
type Snapshot = Omit<
  Conversation,
  "channel" | "quote" | "error" | "recovery" | "contextExceeded"
> & {
  channel: SavedChannel | null;
};
/**
 * Where a channel stands, and what it may still owe its relay. The chat stays in its tab, but a relay
 * that is owed refuses the key in every tab, and only this can tell whether what it asks for is right.
 */
interface ChannelDebt {
  channel: SavedChannel;
  /** Only this tab may sign on the channel while it is open. */
  tab: string;
  /** The highest voucher number used when this was saved. */
  seq: number;
  /** As on a `VaultLease`. */
  openCharge?: LeaseCharge;
  asked?: LeaseCharge;
  /** What was signed for the last reply, here or by another tab: a chat that returns goes on from it. */
  paid?: { voucher: MppSignedVoucher; receipt: MppStreamReceiptEvent };
}
/** Rows kept for tabs that may still come back. */
const MOST_DEBTS = 50;
/** Longer than a payment can take, so that a tab only gives up on one that hangs. */
const RECLAIM_MS = 30_000;
const debtKey = ({ config, channelId }: Pick<SavedChannel, "config" | "channelId">) =>
  `channel:${config.mppChannelId}:${channelId}`;

// Receipts also contain copies of the model output. They are unnecessary
// for signing or settlement, which use the original hashes.
const withoutText = <T extends { full_text: string; sources?: unknown }>(receipt: T) => {
  const safeSources = receipt.sources ? sanitizeWebSearchSources(receipt.sources) : [];
  return {
    ...receipt,
    full_text: "",
    think_text: "",
    answer_text: "",
    ...(receipt.sources !== undefined ? { sources: safeSources } : {}),
  };
};

type LibraryItem = Pick<Conversation, "uid" | "name" | "draft" | "context" | "source" | "updatedAt">;
type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
export type RecoveryWallets = { session: Keypair; extension: Keypair; provider: WalletSigner };

/**
 * Cross-session history holds prose only and saves paid chats only after they settle
 * (never with vouchers, keys, or open channels/unsettled vault charges).
 */
export function canSaveChatToHistory(
  chat: Pick<Conversation, "settlement" | "expiredRefund" | "turns"> & { channel: unknown },
): boolean {
  if (chat.channel && !chat.settlement?.result && !chat.expiredRefund) return false;
  if (chat.turns.some((t) => t.payment && (!t.receipt || t.open))) return false;
  return true;
}

function serializeChannel(channel: ChatChannel): SavedChannel {
  const { key, buyer, provider, ...facts } = channel;
  return {
    ...facts,
    buyer: buyer.address,
    mode: buyer.mode,
    provider: provider.address,
    voucherKey: key.publicKey(),
  };
}

// Only public identities are recorded. Always bind the live signers again.
function bindChannel(saved: SavedChannel, wallets: RecoveryWallets, closed: boolean): ChatChannel {
  const { mode, voucherKey, buyer, provider, ...facts } = saved;
  const key = mode === "session" ? wallets.session : wallets.extension;
  const signer = mode === "session" ? createSessionSigner(key) : createFreighterSigner(buyer);
  const providerMatches = facts.externalProvider ? true : wallets.provider.address === provider;
  if (
    !closed &&
    (signer.address !== buyer ||
      !providerMatches ||
      key.publicKey() !== voucherKey ||
      facts.config.networkPassphrase !== DEFAULT_NETWORK_PASSPHRASE)
  ) {
    throw new Error("The original wallet is unavailable.");
  }
  const boundProvider: WalletSigner = facts.externalProvider
    ? {
        mode: "session",
        address: provider,
        signTransactionXdr: async () => {
          throw new Error(
            "External provider payouts are settled by the provider gateway. The browser cannot sign on behalf of an external provider.",
          );
        },
      }
    : { ...wallets.provider, address: provider };
  return {
    ...facts,
    buyer: { ...signer, address: buyer },
    provider: boundProvider,
    key,
  };
}

export async function checkRecoveredChannel(
  channel: ChatChannel,
  settlement: Conversation["settlement"],
) {
  const { channel: record } = await invokeMppGetChannel({
    channelId: channel.channelId,
    sourceAddress: channel.buyer.address,
    config: channel.config,
  });
  const isRelayTier =
    channel.channelTier === "UnverifiedRelay" || record?.tier === "UnverifiedRelay";
  if (
    !record ||
    record.channelId !== channel.channelId ||
    record.client !== channel.buyer.address ||
    record.clientEd25519PkHex !== getKeypairEd25519PkHex(channel.key) ||
    record.provider !== channel.provider.address ||
    record.pricePerTokenStroops !== channel.price ||
    record.depositStroops !== channel.deposit ||
    record.modelSlot !== channel.model.modelSlot ||
    record.token !== openedToken(channel.config) ||
    record.status === "ExpiredRefunded" ||
    (record.status === "Open"
      ? settlement?.closing
      : isRelayTier
        ? !settlement ||
          record.opmlJobId !== 0n ||
          record.voucherSeq !== BigInt(settlement.voucher.voucherSeq) ||
          record.claimedTokens !== BigInt(settlement.voucher.cumulativeTokens) ||
          record.claimedAmountStroops !== settlement.voucher.cumulativeAmountStroops
        : !settlement?.jobId ||
          record.opmlJobId !== settlement.jobId ||
          record.voucherSeq !== BigInt(settlement.voucher.voucherSeq) ||
          record.claimedTokens !== BigInt(settlement.voucher.cumulativeTokens) ||
          record.claimedAmountStroops !== settlement.voucher.cumulativeAmountStroops)
  ) {
    throw new Error(
      "Channel details have changed. Check the original wallet and Stellar connection.",
    );
  }
}

/** Stand in for a message and a reply that only their channel's row tells of. */
const unsaved = "[This reply’s text wasn’t saved]";
const lost: ChatTurn = {
  prompt: "[This message wasn’t saved]",
  streamId: "",
  answer: "",
  tokens: 0,
  rate: 0,
};

/** Rows hold no text. For a reply that didn't all arrive here, its host may still have it. */
async function textOf({ stream_id, response_hash }: MppStreamReceiptEvent, workerUrl: string) {
  const found = await fetchMppReceipt(workerUrl, stream_id, 3_000);
  if (!found || (await sha256Hex(String(found.full_text))) !== response_hash) return;
  const { answer, thinking } = new StreamTextAccumulator().finalize(found);
  return { answer, thinking: thinking || undefined };
}

/**
 * What a restored chat lacks of its channel's row. Another tab may have paid for its last reply
 * since, and a browser that crashed can bring back an older copy of the chat.
 */
async function catchUp(chat: Conversation, row?: ChannelDebt): Promise<Partial<Conversation>> {
  let { turns, vouchers, asked } = chat;
  let answered: ChatTurn | undefined;
  const { paid, openCharge, asked: waiting } = row ?? {};
  const find = (streamId: string) => turns.find((t) => t.streamId === streamId);
  // A reply that is news here is to the request without an answer, if there is one.
  const add = (reply: Partial<ChatTurn>) => {
    turns = [...turns, { ...(asked ?? lost), ...reply }];
    answered ??= asked;
    asked = undefined;
  };
  if (paid) {
    const { voucher, receipt } = paid;
    const known = find(receipt.stream_id);
    if (!known?.receipt || known.open) {
      const { tokens, answer, thinking } = known ?? lost;
      const owed = savedCharge(row!, receipt.stream_id);
      const units =
        voucher.cumulativeTokens - receipt.prior_channel_tokens - receipt.turn_tokens;
      const reply: Partial<ChatTurn> = {
        ...(tokens < receipt.turn_tokens &&
          ((await textOf(receipt, chat.channel!.config.opmlWorkerUrl)) ??
            (!answer && !thinking && { answer: unsaved }))),
        streamId: receipt.stream_id,
        modelSlot: receipt.model_slot,
        tokens: receipt.turn_tokens,
        rate: receipt.tok_per_sec,
        isThinking: false,
        receipt,
        charge: units ? { units } : undefined,
        open: owed && { ...owed, text: known?.open?.text ?? "" },
      };
      if (known) turns = turns.map((t) => (t === known ? { ...t, ...reply } : t));
      else add(reply);
      vouchers = withVoucher(vouchers, voucher);
      // Until this one is paid, a message asked after it may have run and be owed as well.
      if (!owed) asked = undefined;
    }
  }
  if (openCharge && !find(openCharge.streamId))
    add({
      streamId: openCharge.streamId,
      modelSlot: openCharge.modelSlot,
      answer: unsaved,
      open: { ...openCharge, text: "" },
    });
  if (waiting && waiting.streamId !== paid?.receipt.stream_id)
    asked = { ...(asked ?? lost), open: { ...waiting, text: "" } };
  const seq = Math.max(lastNumber({ vouchers, usedSeq: chat.usedSeq }), row?.seq ?? 0);
  const unpaid = turns.at(-1)?.open ?? asked?.open;
  return {
    turns,
    vouchers,
    asked,
    // A reply that isn't paid can have been signed for since: once per piece and once at its end.
    usedSeq:
      paid && !unpaid ? seq : seq + (unpaid?.maxNewTokens ?? chat.settings.maxTokens) + 1,
    ...(answered && {
      retry: false,
      draft: chat.draft.trim() === answered.prompt ? "" : chat.draft,
    }),
  };
}

const isClosed = (chat: Pick<Conversation, "settlement" | "expiredRefund">) =>
  Boolean(chat.settlement?.result || chat.expiredRefund);

function snapshot(chat: Conversation): Snapshot {
  const { channel, name, draft, attachments, turns, context, settlement, settings, source } = chat;
  const clean = (text: string) => (protectedText(text) ? hidden : text);
  const safeAttachments = (attachments ?? []).some((file) => protectedText(file.text))
    ? []
    : (attachments ?? []);
  const turn = (t: ChatTurn): ChatTurn => {
    const promptHidden = protectedText(t.prompt);
    const safeSources = t.sources ? sanitizeWebSearchSources(t.sources) : [];
    return {
      ...t,
      prompt: promptHidden ? hidden : t.prompt,
      ...(t.displayPrompt !== undefined
        ? { displayPrompt: promptHidden ? hidden : clean(t.displayPrompt) }
        : {}),
      ...(t.attachments?.length && !promptHidden ? { attachments: t.attachments } : { attachments: undefined }),
      answer: clean(t.answer),
      ...(t.thinking ? { thinking: clean(t.thinking) } : {}),
      isThinking: false,
      searching: undefined,
      sources: safeSources.length ? safeSources : undefined,
      receipt: t.receipt && withoutText(t.receipt),
      // Without the text that arrived, a later receipt is checked on its numbers alone.
      ...(t.open && protectedText(t.open.text) ? { open: { ...t.open, text: "" } } : {}),
    };
  };
  return {
    id: chat.id,
    uid: chat.uid,
    updatedAt: chat.updatedAt,
    depositInput: chat.depositInput,
    paid: chat.paid,
    channel: channel && serializeChannel(channel),
    name: clean(name),
    draft: protectedText(draft) ? "" : draft,
    attachments: safeAttachments,
    source: source && clean(source),
    context: context.map((t) => {
      const promptHidden = protectedText(t.prompt);
      const safeSources = t.sources ? sanitizeWebSearchSources(t.sources) : [];
      return {
        prompt: promptHidden ? hidden : t.prompt,
        ...(t.displayPrompt !== undefined
          ? { displayPrompt: promptHidden ? hidden : clean(t.displayPrompt) }
          : {}),
        ...(t.attachments?.length && !promptHidden ? { attachments: t.attachments } : {}),
        answer: clean(t.answer),
        ...(t.thinking ? { thinking: clean(t.thinking) } : {}),
        ...(t.thinkingMs !== undefined ? { thinkingMs: t.thinkingMs } : {}),
        ...(t.modelSlot !== undefined ? { modelSlot: t.modelSlot } : {}),
        ...(t.modelLabel ? { modelLabel: t.modelLabel } : {}),
        ...(safeSources.length ? { sources: safeSources } : {}),
      };
    }),
    turns: turns.map(turn),
    asked: chat.asked && turn(chat.asked),
    transactions: chat.transactions,
    activityStart: chat.activityStart,
    vouchers: chat.vouchers,
    usedSeq: chat.usedSeq,
    settlement: settlement && { ...settlement, receipt: withoutText(settlement.receipt) },
    expiredRefund: chat.expiredRefund,
    retry: chat.retry,
    syncPending: chat.syncPending,
    settings: {
      ...settings,
      fraud: false,
      ...(settings.customSystemPrompt
        ? { customSystemPrompt: clean(settings.customSystemPrompt) }
        : {}),
    },
  };
}

function libraryItem(chat: Snapshot): LibraryItem | undefined {
  // Cross-session history holds prose only. Never expose another tab's
  // channel, settlement or signed authorizations to a second conversation.
  if (!canSaveChatToHistory(chat)) return;
  const { uid, name, draft, source, updatedAt } = chat;
  const context = [...chat.context];
  for (const {
    prompt,
    displayPrompt,
    attachments,
    answer,
    thinking,
    thinkingMs,
    action,
    modelSlot,
    modelLabel,
    sources,
  } of chat.turns) {
    if (action === "regenerate" && context.at(-1)?.prompt === prompt) context.pop();
    const safeSources = sources ? sanitizeWebSearchSources(sources) : [];
    context.push({
      prompt,
      ...(displayPrompt !== undefined ? { displayPrompt } : {}),
      ...(attachments?.length ? { attachments } : {}),
      answer,
      ...(thinking ? { thinking } : {}),
      ...(thinkingMs !== undefined ? { thinkingMs } : {}),
      ...(modelSlot !== undefined ? { modelSlot } : {}),
      ...(modelLabel ? { modelLabel } : {}),
      ...(safeSources.length ? { sources: safeSources } : {}),
    });
  }
  if (!context.length && !draft.trim()) return;
  return { uid, name, draft, context, source, ...(updatedAt ? { updatedAt } : {}) };
}

function request<T>(r: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function openDatabase() {
  const open = indexedDB.open("starcast.chat", 1);
  open.onupgradeneeded = () => {
    open.result.createObjectStore("settings");
    open.result.createObjectStore("history");
  };
  const db = await request(open);
  db.onversionchange = () => db.close();
  return db;
}

function toBase64(data: ArrayBuffer) {
  const bytes = new Uint8Array(data);
  let result = "";
  for (let i = 0; i < bytes.length; i += 16384)
    result += String.fromCharCode(...bytes.subarray(i, i + 16384));
  return btoa(result);
}
function bytes(text: string) {
  return Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
}

export async function openChatStore(onHistoryChange: (remember: boolean) => void) {
  const owner = await ownTab();
  let db: IDBDatabase | undefined;
  try {
    db = await openDatabase();
    const store = await load(db, owner.id, onHistoryChange);
    return {
      ...store,
      duplicate: owner.duplicate,
      close() {
        store.close();
        owner.release();
      },
    };
  } catch (error) {
    db?.close();
    owner.release();
    throw error;
  }
}

async function load(db: IDBDatabase, owner: string, onHistoryChange: (remember: boolean) => void) {
  // Generate outside the transaction, then get-or-create atomically across tabs.
  const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const settings = db.transaction("settings", "readwrite").objectStore("settings");
  const existing = await request<CryptoKey | undefined>(settings.get("key"));
  const key = existing ?? candidate;
  if (!existing) await request(settings.add(key, "key"));
  const storedRemember = await request<boolean | undefined>(
    db.transaction("settings").objectStore("settings").get("remember"),
  );
  // On unless turned off here: a browser that never chose has no stored setting.
  let remember = storedRemember !== false;

  const toJson = (value: unknown) =>
    JSON.stringify(value, (_, v) => (typeof v === "bigint" ? { $integer: String(v) } : v));
  async function encrypt(value: unknown, scope: string): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const json = toJson(value);
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(scope) },
      key,
      encoder.encode(json),
    );
    return { iv, data };
  }
  async function decrypt<T>({ iv, data }: Sealed, scope: string): Promise<T> {
    const json = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData: encoder.encode(scope) },
      key,
      data,
    );
    return JSON.parse(decoder.decode(json), (_, v) =>
      v && typeof v.$integer === "string" ? BigInt(v.$integer) : v,
    );
  }

  const stored = sessionStorage.getItem(sessionKey);
  let tab: Snapshot[] = [];
  if (stored) {
    const dot = stored.indexOf(".");
    if (dot <= 0 || dot >= stored.length - 1 || stored.indexOf(".", dot + 1) !== -1) {
      throw new Error("Malformed encrypted tab snapshot.");
    }
    const nonce = stored.slice(0, dot);
    const text = stored.slice(dot + 1);
    tab = await decrypt<Snapshot[]>({ iv: bytes(nonce), data: bytes(text).buffer }, sessionKey);
  }
  const known = new Set(tab.map((c) => c.uid));
  const history = db.transaction("history").objectStore("history");
  const [ids, rows] = remember
    ? await Promise.all([request(history.getAllKeys()), request<Sealed[]>(history.getAll())])
    : [[], []];
  const historyResults = await Promise.allSettled(
    rows.map((row, i) => decrypt<LibraryItem>(row, String(ids[i]))),
  );
  const saved: LibraryItem[] = [];
  for (const res of historyResults) {
    if (res.status === "fulfilled" && res.value) saved.push(res.value);
  }
  saved.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));

  function restore(wallets: RecoveryWallets, blank: (id: number) => Conversation) {
    const chats: Conversation[] = tab.map((c, i) => {
      const closed = isClosed(c);
      const channel = c.channel && bindChannel(c.channel, wallets, closed);
      return {
        ...c,
        attachments: Array.isArray(c.attachments) ? c.attachments : [],
        id: i + 1,
        channel,
        error: "",
        recovery: channel && !closed ? "check" : undefined,
      };
    });
    if (!chats.length) chats.push(blank(1));
    for (const item of saved) {
      if (!known.has(item.uid)) {
        const savedChat = { ...blank(chats.length + 1), ...item };
        chats.push(savedChat);
        last.set(savedChat.uid, savedChat);
      }
    }
    return chats;
  }

  let version = 0;
  let last = new Map<string, Conversation>();
  const cache = new WeakMap<Conversation, Snapshot>();
  const notifications =
    typeof BroadcastChannel === "function" ? new BroadcastChannel("starcast.history") : null;
  notifications?.addEventListener("message", (event) => {
    if (event.data === "erased") {
      remember = false;
      last.clear();
      onHistoryChange(false);
    } else if (event.data === "remembered") {
      remember = true;
      onHistoryChange(true);
    }
  });
  async function save(chats: Conversation[]) {
    const revision = ++version;
    const snapshots = chats.map((c) => {
      const cached = cache.get(c);
      if (cached) return cached;
      const value = snapshot(c);
      cache.set(c, value);
      return value;
    });
    if (
      snapshots.some(
        (c) =>
          c.channel ||
          c.turns.length ||
          c.context.length ||
          c.draft ||
          c.attachments?.length ||
          c.name,
      )
    ) {
      const { iv, data } = await encrypt(snapshots, sessionKey);
      if (revision !== version) return;
      sessionStorage.setItem(sessionKey, toBase64(iv.buffer) + "." + toBase64(data));
    } else sessionStorage.removeItem(sessionKey);
    await Promise.all(chats.map(noteDebt));
    if (!remember) return;
    const changes = await Promise.all(
      snapshots.map(async (c, i) => {
        if (last.get(c.uid) === chats[i]) return;
        const item = libraryItem(c);
        return { uid: c.uid, row: item && (await encrypt(item, c.uid)) };
      }),
    );
    if (revision !== version || !remember) return;
    const tx = db.transaction(["settings", "history"], "readwrite");
    if (
      (await request(tx.objectStore("settings").get("remember"))) === false ||
      !remember ||
      revision !== version
    )
      return;
    const store = tx.objectStore("history");
    const current = new Map(chats.map((c) => [c.uid, c]));
    const writes: Promise<unknown>[] = [];
    for (const change of changes)
      if (change) {
        writes.push(
          change.row
            ? request(store.put(change.row, change.uid))
            : request(store.delete(change.uid)),
        );
      }
    for (const id of last.keys()) if (!current.has(id)) writes.push(request(store.delete(id)));
    await Promise.all(writes);
    last = current;
  }

  async function persist(enabled: boolean) {
    const tx = db.transaction(["settings", "history"], "readwrite");
    const setting = request(tx.objectStore("settings").put(enabled, "remember"));
    if (!enabled) await request(tx.objectStore("history").clear());
    await setting;
    remember = enabled;
    last.clear();
    notifications?.postMessage(enabled ? "remembered" : "erased");
  }

  /** The rows whose key starts with `prefix`, without those that can't be read. */
  async function rowsUnder<T>(prefix: string) {
    const store = db.transaction("settings").objectStore("settings");
    const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
    const [ids, rows] = await Promise.all([
      request(store.getAllKeys(range)),
      request<Sealed[]>(store.getAll(range)),
    ]);
    const found: { id: string; value: T }[] = [];
    for (const [i, row] of rows.entries()) {
      const id = String(ids[i]);
      const value = await decrypt<T>(row, id).catch(() => null);
      if (value) found.push({ id, value });
    }
    return found;
  }
  let writes = Promise.resolve();
  function put(key: string, value: unknown) {
    const write = writes.then(async () => {
      const row = value ? await encrypt(value, key) : null;
      const store = db.transaction("settings", "readwrite").objectStore("settings");
      await (row ? request(store.put(row, key)) : request(store.delete(key)));
    });
    writes = write.catch(() => undefined);
    return write;
  }

  // A vault outlives its tab. Rows hold public facts and signed totals, never a private key.
  // One row per lease means that tabs never overwrite each other's voucher sequence.
  const vaults = {
    tab: owner,
    async load() {
      const records: VaultRecord[] = [];
      const leases: VaultLease[] = [];
      const opens: PendingVaultOpen[] = [];
      for (const { id, value } of await rowsUnder<VaultRecord & VaultLease & PendingVaultOpen>("vault:")) {
        const kind = id.startsWith("vault:lease:") ? leases : id.startsWith("vault:open:") ? opens : records;
        kind.push(value);
      }
      return { records, leases, opens };
    },
    put: (id: string, value: VaultRecord | VaultLease | PendingVaultOpen | null) =>
      put("vault:" + id, value),
  };

  const noted = new Map<string, string>();
  /** Saves where this chat's channel stands, until it is closed and owes nothing. */
  function noteDebt(chat: Conversation) {
    const { channel, turns, asked, vouchers } = chat;
    // Until `reclaim`, the row may be another tab's.
    if (!channel || chat.recovery) return;
    const numbers = (open?: OpenReply) => {
      if (!open) return;
      const { text: _, ...charge } = open;
      const final = vouchers.find((v) => v.isFinal && v.streamId === open.streamId);
      return { ...charge, signed: open.signed ?? final?.cumulativeAmountStroops };
    };
    // A relay starts no reply for a key that owes it, so only the last one can be unpaid.
    const last = turns.at(-1);
    const openCharge = numbers(last?.open);
    const waiting = numbers(asked?.open);
    const voucher = vouchers.filter((v) => v.isFinal && v.streamId === last?.streamId).at(-1);
    const debt: ChannelDebt | undefined =
      openCharge || waiting || !isClosed(chat)
        ? {
            channel: serializeChannel(channel),
            tab: owner,
            seq: lastNumber(chat),
            openCharge,
            asked: waiting,
            paid: last?.receipt && voucher && { voucher, receipt: withoutText(last.receipt) },
          }
        : undefined;
    const key = debtKey(channel);
    const next = toJson(debt);
    // A row this page didn't write may be newer than its chat, so it is never dropped unread.
    if (noted.get(key) === next) return;
    noted.set(key, next);
    return put(key, debt).catch((error) => {
      // The next save tries again.
      noted.delete(key);
      throw error;
    });
  }

  /**
   * What a channel owes for the reply `streamId`, if this tab may pay it: once the channel's own tab
   * has closed, or here when its chat is gone or not checked yet. Keeps others off the channel until
   * `releaseDebt`. For `charged`, see `claimReply`, which does the same for leases.
   */
  function claimDebt(
    streamId: string,
    workerUrl: string,
    wallets: RecoveryWallets,
    chats: Conversation[],
    charged?: () => Promise<MppStreamReceiptEvent | null>,
  ) {
    const here = new Set(chats.map((c) => c.channel && debtKey(c.channel)));
    const find = async (matches: (debt: ChannelDebt) => boolean) => {
      // Looked up before the rows are read: a tab that has closed can't change its row any more.
      const open = await heldLocks();
      for (const { id, value } of await rowsUnder<ChannelDebt>("channel:")) {
        const channel = bindChannel(value.channel, wallets, true);
        if (
          (value.tab === owner ? !here.has(id) : !open.has(tabLock(value.tab))) &&
          channel.key.publicKey() === value.channel.voucherKey &&
          normalizeWorkerUrl(channel.config.opmlWorkerUrl) === workerUrl &&
          matches(value)
        )
          return { id, channel, from: value.tab, debt: { ...value, tab: owner } };
      }
    };
    return navigator.locks.request("starcast.vault.claim", async () => {
      let found = await find((d) => !!savedCharge(d, streamId));
      const unanswered = (d: ChannelDebt) => d.asked?.streamId === "";
      if (!found && charged && (await find(unanswered))) {
        const receipt = await charged();
        found = await find((d) => unanswered(d) && Number(d.channel.channelId) === receipt?.channel_id);
        if (found) found.debt.asked = named(found.debt.asked!, streamId);
      }
      if (!found) return;
      const { id, channel, from } = found;
      const release = await hold(id, { ifAvailable: true });
      if (!release) return;
      let paying = true;
      claims.set(streamId, () => {
        paying = false;
        void writes.then(release);
      });
      // Its own tab may be back since then, and takes the channel back under this lock.
      if (from !== owner && (await tabIsOpen(from))) return;
      let { debt } = found;
      const save = async (changes: Partial<ChannelDebt>) => {
        debt = { ...debt, ...changes };
        const { paid } = debt;
        if (paying)
          await put(id, {
            ...debt,
            paid: paid && { ...paid, receipt: withoutText(paid.receipt) },
          });
      };
      // Saved before anything is signed, so that the next tab to look sees an open owner.
      await save({});
      return { channel, current: () => debt, save };
    });
  }
  const claims = new Map<string, () => void>();
  /** Gives back what `claimDebt` took for this reply, once all of it is written down. */
  function releaseDebt(streamId = "") {
    claims.get(streamId)?.();
    claims.delete(streamId);
  }

  /**
   * Takes a restored chat's channel back, once no other tab is paying on it. Returns what the chat
   * has missed.
   */
  async function reclaim(chat: Conversation) {
    const id = debtKey(chat.channel!);
    const release = await hold(id, { signal: AbortSignal.timeout(RECLAIM_MS) });
    let debt: ChannelDebt | undefined;
    try {
      debt = (await rowsUnder<ChannelDebt>(id)).find((row) => row.id === id)?.value;
      if (debt) await put(id, { ...debt, tab: owner });
      // It has been read now, so the chat's next save may replace or drop it.
      noted.set(id, "");
    } finally {
      release?.();
    }
    return catchUp(chat, debt);
  }

  /** Rows of tabs that never come back would pile up. Paid ones go first, then the oldest. */
  async function trimDebts() {
    const open = await heldLocks();
    const here = new Set(tab.map((c) => c.channel && debtKey(c.channel)));
    const rows = (await rowsUnder<ChannelDebt>("channel:")).filter(
      ({ id, value }) => !here.has(id) && !open.has(tabLock(value.tab)),
    );
    const owed = ({ openCharge, asked }: ChannelDebt) => Number(!!(openCharge || asked));
    const opened = ({ channel }: ChannelDebt) => channel.opening.timestampIso;
    rows.sort(
      ({ value: a }, { value: b }) =>
        owed(b) - owed(a) || opened(b).localeCompare(opened(a)),
    );
    await Promise.all(rows.slice(MOST_DEBTS).map(({ id }) => put(id, null)));
  }
  void trimDebts().catch(() => undefined);

  return {
    restore,
    save,
    persist,
    vaults,
    noteDebt,
    claimDebt,
    releaseDebt,
    reclaim,
    remember,
    close() {
      ++version;
      notifications?.close();
      db.close();
    },
  };
}

export type VaultStore = Awaited<ReturnType<typeof openChatStore>>["vaults"];
