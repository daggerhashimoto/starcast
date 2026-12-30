/**
 * Keeps the chats of this browser, encrypted. What is written to `localStorage` can only be read with
 * an AES key in IndexedDB that no script can take out, so a copy of the storage tells nothing.
 *
 * The chat engine reads and writes at once, and WebCrypto takes a moment. So everything is here in the
 * clear for as long as the page is open, and is sealed on its way to the storage. Nothing is ever
 * stored in plain text instead: if this browser cannot seal it, it is not saved, and `isSaved` says so.
 */

import { fromBase64, randomBytes, subtle, toBase64, utf8 } from "./bytes.js";
import { getOrAdd, settled, useDatabase } from "./database.js";
import { type KeyValueStorage, browserStorage } from "./storage.js";
import { Store } from "./store.js";

export const CHAT_PREFIX = "starcast.v2.chat.";
export const ACTIVITY_PREFIX = "starcast.v2.activity.";
const PRIVATE_PREFIXES = [CHAT_PREFIX, ACTIVITY_PREFIX];
/** `off` if the user wants no history. */
const HISTORY_ITEM = "starcast.v2.history";
const SEALED_PREFIX = "enc.chat.v1.";
const AES_NONCE_LEN = 12;

export interface ChatKeys {
  /** Null if this browser has never sealed a chat, or lost the key. */
  get(): Promise<CryptoKey | null>;
  getOrCreate(): Promise<CryptoKey>;
}

const STORE = "chat-history";
const KEY_ENTRY = "key";

export const databaseChatKeys: ChatKeys = {
  get: () => useDatabase(STORE, "readonly", async (store) => (await settled<CryptoKey | undefined>(store.get(KEY_ENTRY))) ?? null),
  async getOrCreate() {
    // Made first, since a transaction ends as soon as it waits for anything but its own requests.
    const candidate = await subtle().generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
    return getOrAdd(STORE, KEY_ENTRY, candidate);
  },
};

export interface ChatHistoryState {
  /** Chats are kept after the page is closed. */
  isEnabled: boolean;
  /** False if this browser did not take the last change, for example because it is full. */
  isSaved: boolean;
}

export class ChatHistory extends Store<ChatHistoryState> implements KeyValueStorage {
  readonly #storage: KeyValueStorage;
  readonly #keys: ChatKeys;
  /** All chats of this page, as the engine wrote them. */
  readonly #plain = new Map<string, string>();
  /** Those that the storage does not have as they are now. All of them are in `#plain` too. */
  readonly #unsaved = new Set<string>();
  #saving: Promise<void> | null = null;
  #key: CryptoKey | null = null;

  constructor(storage: KeyValueStorage = browserStorage, keys: ChatKeys = databaseChatKeys) {
    super({ isEnabled: true, isSaved: true });
    this.#storage = storage;
    this.#keys = keys;
    this.set({ isEnabled: this.#readIsEnabled() });
  }

  // --- For the chat engine ---------------------------------------------------

  getItem(key: string): string | null {
    return this.#plain.get(key) ?? null;
  }

  keys(prefix: string): string[] {
    return [...this.#plain.keys()].filter((key) => key.startsWith(prefix));
  }

  setItem(key: string, value: string): void {
    this.#plain.set(key, value);
    this.#queue(key);
  }

  removeItem(key: string): void {
    this.#plain.delete(key);
    this.#unsaved.delete(key);
    this.#storage.removeItem(key);
  }

  // --- For the page ----------------------------------------------------------

  /** Reads what was saved. Chats from before there was encryption are sealed right away. */
  async open(): Promise<void> {
    if (!this.state.isEnabled) return this.#removeSaved();
    let keys: string[] = [];
    try {
      keys = PRIVATE_PREFIXES.flatMap(prefix => this.#storage.keys(prefix));
    } catch {
      // This browser keeps nothing.
    }
    for (const key of keys) await this.#load(key);
  }

  /** Takes what another tab wrote. Resolves to the key that changed, null for all, or undefined for none. */
  async onStorage(key: string | null): Promise<string | null | undefined> {
    if (key === null) {
      this.#plain.clear();
      await this.open();
      return null;
    }
    if (key === HISTORY_ITEM) {
      const isEnabled = this.#readIsEnabled();
      if (isEnabled !== this.state.isEnabled) this.#switch(isEnabled);
      return undefined;
    }
    // Without a history, a chat that is gone from the storage is still open here.
    if (!PRIVATE_PREFIXES.some(prefix => key.startsWith(prefix)) || !this.state.isEnabled) return undefined;
    return (await this.#load(key)) ? key : undefined;
  }

  /** Off removes everything that was saved, and the chats stay until the page is closed. On saves them again. */
  setEnabled(isEnabled: boolean): void {
    try {
      if (isEnabled) this.#storage.removeItem(HISTORY_ITEM);
      // First, so that other tabs hear of it before their chats disappear from the storage.
      else this.#storage.setItem(HISTORY_ITEM, "off");
    } catch {
      // It still holds for this page.
    }
    this.#switch(isEnabled);
    if (!isEnabled) this.#removeSaved();
  }

  /** Resolves once everything that was written so far is in the storage, or was refused. */
  async flush(): Promise<void> {
    while (this.#saving) await this.#saving;
  }

  #switch(isEnabled: boolean): void {
    this.set({ isEnabled, isSaved: true });
    if (isEnabled) for (const key of this.#plain.keys()) this.#queue(key);
    else this.#unsaved.clear();
  }

  #readIsEnabled(): boolean {
    try {
      return this.#storage.getItem(HISTORY_ITEM) !== "off";
    } catch {
      return true;
    }
  }

  #removeSaved(): void {
    try {
      for (const prefix of PRIVATE_PREFIXES) {
        for (const key of this.#storage.keys(prefix)) this.#storage.removeItem(key);
      }
    } catch {
      // A browser that has no storage has saved nothing either.
    }
  }

  /** False if the chat cannot be read, or if it changed again meanwhile. */
  async #load(key: string): Promise<boolean> {
    let stored: string | null;
    try {
      stored = this.#storage.getItem(key);
    } catch {
      return false;
    }
    if (stored === null) {
      this.#unsaved.delete(key);
      return this.#plain.delete(key);
    }
    const isSealed = stored.startsWith(SEALED_PREFIX);
    // Legacy plaintext existed only for chats. No unsealed attempt or tool proof is admissible.
    if (!isSealed && key.startsWith(ACTIVITY_PREFIX)) return false;
    const value = isSealed ? await this.#unseal(key, stored) : stored;
    // What was written here in the meantime is newer.
    if (value === null || this.#unsaved.has(key) || this.#storage.getItem(key) !== stored) return false;
    this.#plain.set(key, value);
    if (!isSealed) this.#queue(key);
    return true;
  }

  #queue(key: string): void {
    if (!this.state.isEnabled) return;
    this.#unsaved.add(key);
    this.#saving ??= this.#save();
  }

  /** One chat after the other, and always its latest version. What was refused is tried again with the next change. */
  async #save(): Promise<void> {
    await null;
    const refused = new Set<string>();
    for (;;) {
      const key = [...this.#unsaved].find((name) => !refused.has(name));
      if (key === undefined) break;
      const value = this.#plain.get(key)!;
      try {
        const sealed = await this.#seal(key, value);
        // It may have been deleted while it was sealed, or the history turned off.
        if (!this.#unsaved.has(key)) continue;
        this.#storage.setItem(key, sealed);
        if (this.#plain.get(key) === value) this.#unsaved.delete(key);
      } catch {
        refused.add(key);
      }
    }
    this.#saving = null;
    const isSaved = refused.size === 0 || !this.state.isEnabled;
    if (isSaved !== this.state.isSaved) this.set({ isSaved });
  }

  async #seal(key: string, value: string): Promise<string> {
    this.#key ??= await this.#keys.getOrCreate();
    const nonce = randomBytes(AES_NONCE_LEN);
    const sealed = await subtle().encrypt(aesGcm(nonce, key), this.#key, utf8(value));
    return `${SEALED_PREFIX}${toBase64(nonce)}.${toBase64(new Uint8Array(sealed))}`;
  }

  async #unseal(key: string, sealed: string): Promise<string | null> {
    try {
      const [nonce, data] = sealed.slice(SEALED_PREFIX.length).split(".").map(fromBase64);
      this.#key ??= await this.#keys.get();
      if (!nonce || !data || !this.#key) return null;
      return new TextDecoder("utf-8", { fatal: true }).decode(await subtle().decrypt(aesGcm(nonce, key), this.#key, data));
    } catch {
      return null;
    }
  }
}

/** Bound to the chat it belongs to, so that one cannot be put in the place of another. */
const aesGcm = (iv: Uint8Array, key: string) => ({ name: "AES-GCM", iv, additionalData: utf8(key) });
