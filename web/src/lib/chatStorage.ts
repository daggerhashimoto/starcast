import type { Keypair } from "@stellar/stellar-sdk";
import type { Conversation } from "./useChats";
import type { ChatChannel } from "./mppChat";
import type { WalletMode, WalletSigner } from "../types/soroban";
import { scanPromptForSecrets, getKeypairEd25519PkHex } from "./mpp";
import { createFreighterSigner, createSessionSigner } from "./wallet";
import { DEFAULT_NETWORK_PASSPHRASE, openedToken } from "../config/contracts";
import { invokeMppGetChannel } from "./stellar";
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

/** A tab holds a lock under its own name for as long as it is open. */
export async function tabIsOpen(id: string) {
  const { held = [] } = await navigator.locks.query();
  return held.some((lock) => lock.name === tabLock(id));
}

// Browsers can copy a tab's sessionStorage into a duplicate window. Only one
// document may use that tab's voucher sequence, even with the same wallet.
async function ownTab() {
  if (!navigator.locks) throw new Error("Cannot verify tab ownership.");
  const claim = (id: string) =>
    new Promise<(() => void) | undefined>((resolve, reject) => {
      void navigator.locks
        .request(tabLock(id), { ifAvailable: true }, (lock) => {
          if (!lock) return resolve(undefined);
          return new Promise<void>((release) => resolve(release));
        })
        .catch(reject);
    });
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
type LibraryItem = Pick<Conversation, "uid" | "name" | "draft" | "context" | "source">;
type Sealed = { iv: Uint8Array<ArrayBuffer>; data: ArrayBuffer };
export type RecoveryWallets = { session: Keypair; extension: Keypair; provider: WalletSigner };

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

function snapshot(chat: Conversation): Snapshot {
  const { channel, name, draft, turns, context, settlement, settings, source } = chat;
  const clean = (text: string) => (protectedText(text) ? hidden : text);
  // Receipts also contain copies of the model output. They are unnecessary
  // for signing or settlement, which use the original hashes.
  const receipt = <T extends { full_text: string }>(r: T) => ({
    ...r,
    full_text: "",
    think_text: "",
    answer_text: "",
  });
  return {
    id: chat.id,
    uid: chat.uid,
    depositInput: chat.depositInput,
    channel: channel && serializeChannel(channel),
    name: clean(name),
    draft: protectedText(draft) ? "" : draft,
    source: source && clean(source),
    context: context.map((t) => ({
      prompt: clean(t.prompt),
      answer: clean(t.answer),
      ...(t.thinking ? { thinking: clean(t.thinking) } : {}),
      ...(t.thinkingMs !== undefined ? { thinkingMs: t.thinkingMs } : {}),
      ...(t.modelSlot !== undefined ? { modelSlot: t.modelSlot } : {}),
      ...(t.modelLabel ? { modelLabel: t.modelLabel } : {}),
    })),
    turns: turns.map((t) => ({
      ...t,
      prompt: clean(t.prompt),
      answer: clean(t.answer),
      ...(t.thinking ? { thinking: clean(t.thinking) } : {}),
      isThinking: false,
      receipt: t.receipt && receipt(t.receipt),
      // A later receipt is checked against the text that arrived. Without it, nothing is signed.
      ...(t.open && protectedText(t.open.text) ? { open: undefined } : {}),
    })),
    transactions: chat.transactions,
    activityStart: chat.activityStart,
    vouchers: chat.vouchers,
    settlement: settlement && { ...settlement, receipt: receipt(settlement.receipt) },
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
  if (chat.channel && !chat.settlement?.result && !chat.expiredRefund) return;
  const { uid, name, draft, source } = chat;
  const context = [...chat.context];
  for (const { prompt, answer, thinking, thinkingMs, action, modelSlot, modelLabel } of chat.turns) {
    if (action === "regenerate" && context.at(-1)?.prompt === prompt) context.pop();
    context.push({
      prompt,
      answer,
      ...(thinking ? { thinking } : {}),
      ...(thinkingMs !== undefined ? { thinkingMs } : {}),
      ...(modelSlot !== undefined ? { modelSlot } : {}),
      ...(modelLabel ? { modelLabel } : {}),
    });
  }
  if (!context.length && !draft.trim()) return;
  return { uid, name, draft, context, source };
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

export async function openChatStore(onErase: () => void) {
  const owner = await ownTab();
  let db: IDBDatabase | undefined;
  try {
    db = await openDatabase();
    const store = await load(db, onErase);
    return {
      ...store,
      vaults: { ...store.vaults, tab: owner.id },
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

async function load(db: IDBDatabase, onErase: () => void) {
  // Generate outside the transaction, then get-or-create atomically across tabs.
  const candidate = await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, [
    "encrypt",
    "decrypt",
  ]);
  const settings = db.transaction("settings", "readwrite").objectStore("settings");
  const existing = await request<CryptoKey | undefined>(settings.get("key"));
  const key = existing ?? candidate;
  if (!existing) await request(settings.add(key, "key"));
  let remember = !!(await request(
    db.transaction("settings").objectStore("settings").get("remember"),
  ));

  async function encrypt(value: unknown, scope: string): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const json = JSON.stringify(value, (_, v) =>
      typeof v === "bigint" ? { $integer: String(v) } : v,
    );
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

  function restore(wallets: RecoveryWallets, blank: (id: number) => Conversation) {
    const chats: Conversation[] = tab.map((c, i) => {
      const isClosed = Boolean(c.settlement?.result || c.expiredRefund);
      const channel = c.channel && bindChannel(c.channel, wallets, isClosed);
      return {
        ...c,
        id: i + 1,
        channel,
        error: "",
        recovery: channel && !isClosed ? "check" : undefined,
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
    if (event.data !== "erased") return;
    remember = false;
    last.clear();
    onErase();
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
      snapshots.some((c) => c.channel || c.turns.length || c.context.length || c.draft || c.name)
    ) {
      const { iv, data } = await encrypt(snapshots, sessionKey);
      if (revision !== version) return;
      sessionStorage.setItem(sessionKey, toBase64(iv.buffer) + "." + toBase64(data));
    } else sessionStorage.removeItem(sessionKey);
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
      !(await request(tx.objectStore("settings").get("remember"))) ||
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
    if (!enabled) notifications?.postMessage("erased");
  }

  // A vault outlives its tab. Rows hold public facts and signed totals, never a private key.
  // One row per lease means that tabs never overwrite each other's voucher sequence.
  let writes = Promise.resolve();
  const vaults = {
    async load() {
      const store = db.transaction("settings").objectStore("settings");
      const range = IDBKeyRange.bound("vault:", "vault:\uffff");
      const [ids, rows] = await Promise.all([
        request(store.getAllKeys(range)),
        request<Sealed[]>(store.getAll(range)),
      ]);
      const records: VaultRecord[] = [];
      const leases: VaultLease[] = [];
      const opens: PendingVaultOpen[] = [];
      for (const [i, row] of rows.entries()) {
        const id = String(ids[i]);
        const value = await decrypt<VaultRecord & VaultLease & PendingVaultOpen>(row, id).catch(() => null);
        if (!value) continue;
        const kind = id.startsWith("vault:lease:") ? leases : id.startsWith("vault:open:") ? opens : records;
        kind.push(value);
      }
      return { records, leases, opens };
    },
    put(id: string, value: VaultRecord | VaultLease | PendingVaultOpen | null) {
      const key = "vault:" + id;
      const write = writes.then(async () => {
        const row = value && (await encrypt(value, key));
        const store = db.transaction("settings", "readwrite").objectStore("settings");
        await (row ? request(store.put(row, key)) : request(store.delete(key)));
      });
      writes = write.catch(() => undefined);
      return write;
    },
  };
  return {
    restore,
    save,
    persist,
    vaults,
    remember,
    close() {
      ++version;
      notifications?.close();
      db.close();
    },
  };
}

export type VaultStore = Awaited<ReturnType<typeof openChatStore>>["vaults"];
