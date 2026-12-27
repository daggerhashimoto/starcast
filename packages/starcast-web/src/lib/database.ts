/**
 * The IndexedDB of this page. It has the keys that no script can read out, and the claim on the demo
 * wallet. A connection only lives for one transaction, so that it never holds up another tab's upgrade.
 */

const NAME = "starcast-v2";
/** 2 added `chat-history`. */
const VERSION = 2;
const STORES = ["demo-wallet", "chat-history"] as const;
type StoreName = (typeof STORES)[number];

export async function useDatabase<T>(
  name: StoreName,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  let db: IDBDatabase | undefined;
  try {
    const request = indexedDB.open(NAME, VERSION);
    request.onupgradeneeded = () => {
      for (const store of STORES) {
        if (!request.result.objectStoreNames.contains(store)) request.result.createObjectStore(store);
      }
    };
    db = await settled(request);
    const transaction = db.transaction(name, mode);
    const isStored = new Promise<void>((resolve, reject) => {
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error ?? new Error("IndexedDB failed"));
    });
    // Only then is it on the disk: nothing may depend on a key that is not.
    const [result] = await Promise.all([run(transaction.objectStore(name)), isStored]);
    return result;
  } finally {
    db?.close();
  }
}

/** What is stored under `entry`, or else `candidate`, which is then stored. Tabs that ask at once get the same. */
export function getOrAdd<T>(name: StoreName, entry: string, candidate: T): Promise<T> {
  return useDatabase(name, "readwrite", async (store) => {
    const existing = await settled<T | undefined>(store.get(entry));
    if (existing !== undefined) return existing;
    await settled(store.add(candidate, entry));
    return candidate;
  });
}

export function settled<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("IndexedDB failed"));
  });
}
