/**
 * `localStorage`, looked up at each use: some browsers throw as soon as a page mentions it.
 *
 * Tabs see each other's changes only after a moment. To read a list, change it and write it back would
 * undo what another tab has just added, so everything here that can grow has a key for each entry.
 */

export interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  /** All keys that begin with `prefix`. */
  keys(prefix: string): string[];
}

export const browserStorage: KeyValueStorage = {
  getItem: (key) => globalThis.localStorage.getItem(key),
  setItem: (key, value) => globalThis.localStorage.setItem(key, value),
  removeItem: (key) => globalThis.localStorage.removeItem(key),
  keys: (prefix) => Object.keys(globalThis.localStorage).filter((key) => key.startsWith(prefix)),
};
