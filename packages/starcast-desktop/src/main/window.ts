/** The one window, and the rules that keep its page in its place. Lane A adds the tray and the menus. */

import { BrowserWindow, type Session, shell } from "electron";
import { APP_ORIGIN } from "../shared/origin.js";

/** Where links may lead, each opened in the user's own browser. */
const LINK_HOSTS = ["stellar.expert", "faucet.circle.com", "github.com", "0ai.run"];

export function createWindow(page: Session, preload: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 380,
    minHeight: 560,
    show: false,
    backgroundColor: "#0b0b10",
    webPreferences: {
      session: page,
      preload,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      spellcheck: false,
    },
  });
  const { webContents } = window;
  webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedLink(url)) void shell.openExternal(url);
    return { action: "deny" };
  });
  webContents.on("will-navigate", (event) => {
    if (!isAppUrl(event.url)) event.preventDefault();
  });
  webContents.on("will-redirect", (event) => event.preventDefault());
  webContents.on("will-attach-webview", (event) => event.preventDefault());
  return window;
}

/** Nothing on this page needs the camera, the location or a notification. Copying is the exception. */
export function denyPermissions(page: Session): void {
  const allowed = "clipboard-sanitized-write";
  page.setPermissionRequestHandler((_contents, permission, answer) => answer(permission === allowed));
  page.setPermissionCheckHandler((_contents, permission) => permission === allowed);
  page.setDevicePermissionHandler(() => false);
}

/** `URL.origin` is "null" for schemes that it does not know, so the parts are compared. */
export function isAppUrl(raw: string): boolean {
  const url = URL.parse(raw);
  return url !== null && `${url.protocol}//${url.host}` === APP_ORIGIN;
}

export function isAllowedLink(raw: string): boolean {
  const url = URL.parse(raw);
  return url?.protocol === "https:" && !url.username && !url.port && LINK_HOSTS.includes(url.hostname);
}
