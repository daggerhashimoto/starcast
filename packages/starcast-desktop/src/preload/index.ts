/** The only bridge between the page and the app. It passes messages on and decides nothing. */

import { contextBridge, ipcRenderer } from "electron";
import { CALL_CHANNEL, EVENT_CHANNEL } from "../shared/channels.js";
import { CONTRACT_VERSION, type DesktopBridge, isCallName, isEventName } from "../shared/contract.js";

const listeners = new Map<string, Set<(data: never) => void>>();
ipcRenderer.on(EVENT_CHANNEL, (_event, name: string, data) => {
  for (const listener of listeners.get(name) ?? []) listener(data as never);
});

const bridge: DesktopBridge = {
  contract: CONTRACT_VERSION,
  call: async (name, params) => {
    if (!isCallName(name)) return { ok: false, error: { code: "bad_request", message: "There is no such call." } };
    try {
      return await ipcRenderer.invoke(CALL_CHANNEL, name, params);
    } catch {
      return { ok: false, error: { code: "failed", message: "The app did not answer." } };
    }
  },
  on: (name, listener) => {
    if (!isEventName(name) || typeof listener !== "function") throw new TypeError("There is no such event.");
    const all = listeners.get(name) ?? new Set();
    // Each call gets its own entry, so that ending one subscription does not end another.
    const own = (data: never) => listener(data);
    listeners.set(name, all.add(own));
    return () => void all.delete(own);
  },
};

contextBridge.exposeInMainWorld("starcastDesktop", bridge);
