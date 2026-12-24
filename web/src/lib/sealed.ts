/** Secrets that a browser may keep: encrypted with a key that never leaves it. */

const KEY_DB_NAME = "starcast.keys";
const KEY_STORE_NAME = "keys";
const WRAP_KEY_ID = "wrap";
/** How every encrypted secret begins. */
export const ENC_PREFIX = "enc.v1.";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function bytesToBase64(data: Uint8Array): string {
  let out = "";
  for (let i = 0; i < data.length; i += 16384) {
    out += String.fromCharCode(...data.subarray(i, i + 16384));
  }
  return btoa(out);
}

function base64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function idbRequest<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** The key that encrypts all others. It lives in IndexedDB, and nobody can read it out, only use it. */
export async function getOrCreateWrapKey(): Promise<CryptoKey> {
  if (typeof indexedDB === "undefined" || !globalThis.crypto?.subtle) {
    throw new Error("Encrypted browser key storage unavailable.");
  }
  const open = indexedDB.open(KEY_DB_NAME, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(KEY_STORE_NAME)) {
      open.result.createObjectStore(KEY_STORE_NAME);
    }
  };
  const db = await idbRequest(open);
  try {
    const candidate = await crypto.subtle.generateKey(
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
    const store = db.transaction(KEY_STORE_NAME, "readwrite").objectStore(KEY_STORE_NAME);
    const existing = await idbRequest<CryptoKey | undefined>(store.get(WRAP_KEY_ID));
    if (existing) return existing;
    await idbRequest(store.add(candidate, WRAP_KEY_ID));
    return candidate;
  } finally {
    db.close();
  }
}

/** Encrypts a secret for one place in the storage. `scope` names the place. */
export async function sealSecret(secret: string, scope: string, wrapKey: CryptoKey): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const cipher = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: textEncoder.encode(scope) },
    wrapKey,
    textEncoder.encode(secret),
  );
  return `${ENC_PREFIX}${bytesToBase64(iv)}.${bytesToBase64(new Uint8Array(cipher))}`;
}

export async function unsealSecret(blob: string, scope: string, wrapKey: CryptoKey): Promise<string> {
  if (!blob.startsWith(ENC_PREFIX)) {
    throw new Error("Not an encrypted key payload");
  }
  const body = blob.slice(ENC_PREFIX.length);
  const dot = body.indexOf(".");
  if (dot <= 0) throw new Error("Malformed encrypted key payload");
  const iv = base64ToBytes(body.slice(0, dot));
  const data = base64ToBytes(body.slice(dot + 1));
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv, additionalData: textEncoder.encode(scope) },
    wrapKey,
    data,
  );
  return textDecoder.decode(plain);
}
