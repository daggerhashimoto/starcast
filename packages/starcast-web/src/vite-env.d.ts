/// <reference types="vite/client" />

interface Window {
  /** Only in the desktop app, see `starcast-desktop/src/bridge.js`: it waits with closing while busy. */
  starcastDesktop?: { setBusy(isBusy: boolean): void };
}
