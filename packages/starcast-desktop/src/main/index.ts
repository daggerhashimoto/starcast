/** Starts the app and wires its parts together. What each part does is in the folder of its lane. */

import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, Menu, protocol, session } from "electron";
import { installNetwork } from "../bridge/network.js";
import { createWallet } from "../bridge/wallet.js";
import { createServices } from "../services/index.js";
import { CONTRACT_VERSION } from "../shared/contract.js";
import type { ModuleContext } from "../shared/modules.js";
import { APP_ID, APP_ORIGIN, APP_PARTITION, APP_SCHEME } from "../shared/origin.js";
import { createUpdates } from "../updates/index.js";
import { answerCalls, sendEvent } from "./ipc.js";
import { createKeyVault } from "./keychain.js";
import { Logs } from "./logs.js";
import { servePage } from "./page.js";
import { Quitter } from "./quit.js";
import { runSmokeTest, smokeTestFile, useOwnFolder } from "./smoke.js";
import { createWindow, denyPermissions } from "./window.js";

const PLATFORMS = { darwin: "mac", win32: "windows" } as Record<string, "mac" | "windows">;

const smokeTest = smokeTestFile(process.argv);
if (smokeTest) useOwnFolder();

protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, codeCache: true } },
]);
app.enableSandbox();
app.setAppUserModelId(APP_ID);

let window: BrowserWindow | null = null;

// Two instances would sign from one wallet without knowing of each other. See "One wallet" in CONTRACT.md.
if (smokeTest || app.requestSingleInstanceLock()) {
  app.on("second-instance", showWindow);
  void app.whenReady().then(start);
} else {
  app.quit();
}

function showWindow(): void {
  if (window?.isMinimized()) window.restore();
  window?.show();
  window?.focus();
}

async function start(): Promise<void> {
  const pageSession = session.fromPartition(APP_PARTITION);
  denyPermissions(pageSession);
  pageSession.protocol.handle(APP_SCHEME, servePage(join(import.meta.dirname, "web")));
  installNetwork(pageSession, session.fromPartition("starcast-network"));

  const page = () => (window && !window.isDestroyed() ? window.webContents : null);
  const logs = new Logs((line) => sendEvent(page(), "log", line));
  const dataDir = join(app.getPath("userData"), "starcast");
  const context: ModuleContext = {
    emit: (name, data) => sendEvent(page(), name, data),
    keys: createKeyVault(dataDir),
    confirm: async ({ title, detail, confirm }) => {
      const question = { type: "warning" as const, message: title, detail, buttons: ["Cancel", confirm], defaultId: 0, cancelId: 0 };
      const { response } = await (window ? dialog.showMessageBox(window, question) : dialog.showMessageBox(question));
      return response === 1;
    },
    dataDir,
    log: (source, line) => logs.add(source, line),
  };
  const services = createServices(context);
  const wallet = createWallet(context, services);
  const updates = createUpdates(context, () => void quitter.quit("update"));
  const quitter = new Quitter({
    emit: (state) => context.emit("quit.state", state),
    hasPage: () => page() !== null,
    uses: (owner) => services.uses(owner),
    stopServices: () => services.stopAll(),
    exit: (reason) => {
      if (reason === "update") updates.installNow();
      app.exit(0);
    },
  });

  answerCalls(ipcMain, page, {
    "app.info": async () => ({
      contract: CONTRACT_VERSION,
      version: app.getVersion(),
      platform: PLATFORMS[process.platform] ?? "linux",
      arch: process.arch,
      chain: "stellar-testnet",
    }),
    "logs.read": async ({ source }) => logs.read(source),
    ...wallet.handlers,
    ...services.handlers,
    ...quitter.handlers,
    ...updates.handlers,
  });

  if (!process.env.STARCAST_DESKTOP_DEV) Menu.setApplicationMenu(null);
  window = createWindow(pageSession, join(import.meta.dirname, "preload.cjs"));
  app.on("before-quit", (event) => {
    if (smokeTest) return;
    event.preventDefault();
    void quitter.quit("quit");
  });
  // Lane A: with the tray, closing the window will hide it while the proxy or the seller runs.
  window.on("close", (event) => {
    if (smokeTest) return;
    event.preventDefault();
    void quitter.quit("quit");
  });

  await window.loadURL(`${APP_ORIGIN}/`);
  if (smokeTest) return runSmokeTest(window, smokeTest);
  showWindow();
  await services.startWithApp();
}
