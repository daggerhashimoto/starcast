import type { DesktopBridge } from "./bridge.js";

/** The app around this page. */
export const host: DesktopBridge = (() => {
  const { starcastDesktop } = window as { starcastDesktop?: DesktopBridge };
  if (!starcastDesktop) throw new Error("This page only works inside the Starcast app");
  return starcastDesktop;
})();

export const isMac = host.platform === "mac";

/** Such as ` (⌘N)`, for a tooltip. Other systems show their keys in the menus only. */
export const shortcut = (keys: string): string => (isMac ? ` (${keys})` : "");
