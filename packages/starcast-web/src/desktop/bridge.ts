/**
 * All that the page of the desktop app and the app around it say to each other. The app puts it on
 * `window.starcastDesktop` before the page's own code runs, see `starcast-desktop/src/bridge.js`.
 * The website never has it.
 */

export interface DesktopBridge {
  readonly platform: "mac" | "windows" | "linux";
  /** While it is true, closing the window or quitting waits: a reply or a payment is on its way. */
  setBusy(isBusy: boolean): void;
  /** What the menus show. Call it whenever one of these changes. */
  setMenu(state: MenuState): void;
  /** The one listener for menu commands. What the user chose before the page was ready comes first. */
  onCommand(run: (command: AppCommand) => void): void;
  readonly wallet: DesktopKeys;
  readonly settings: DesktopSettings;
  /** Tells the user while the window is not in front, and does nothing otherwise. */
  notify(title: string, body: string): void;
  /** Asks where to save it. False if the user changed their mind. */
  saveFile(name: string, text: string): Promise<boolean>;
}

/**
 * The wallet's one Ed25519 key. It lives in the system's keychain, and the page can use it but never
 * read it. Keys and signatures are lowercase hex, messages are bytes.
 */
export interface DesktopKeys {
  /** Null if there is no wallet yet. Rejects if there is one that does not open. */
  publicKey(): Promise<string | null>;
  /** Makes the wallet, or returns the one that is there. It never replaces one. */
  create(): Promise<string>;
  /** `signatureBase` is the network ID, the envelope type and the transaction. Only Testnet is signed. */
  signTransaction(signatureBase: Uint8Array): Promise<string>;
  /** Signs a reserve, a top-up, a spending or a request authorization, and refuses anything else. */
  signMessage(message: Uint8Array): Promise<string>;
  /** Asks the user first, then shows the `S...` key in a window of the system. The page never sees it. */
  showSecret(): Promise<void>;
  /** Asks the user first. Without the secret key, what the wallet holds is lost. */
  remove(): Promise<boolean>;
}

export interface SettingValues {
  openAtLogin: boolean;
  /** Off: closing the window quits. */
  keepRunning: boolean;
  notifyWhenReady: boolean;
}

export interface DesktopSettings {
  read(): Promise<SettingValues>;
  /** Returns what holds afterwards, which differs if the system refused. */
  change(values: Partial<SettingValues>): Promise<SettingValues>;
}

export interface MenuState {
  /** A chat with messages is on show. */
  hasChat: boolean;
  isReplying: boolean;
  /** Some seller still holds a part of the balance. */
  canSettle: boolean;
  isSidebarOpen: boolean;
  areDetailsOpen: boolean;
  /** At most 20, in the order of the model picker. */
  models: { id: string; label: string }[];
  modelId: string | null;
  /** Such as `0.15 USDC`, for the menu bar icon. Null while it is unknown. */
  balance: string | null;
}

export type AppCommand =
  | {
      type:
        | "new-chat"
        | "settings"
        | "find"
        | "toggle-sidebar"
        | "toggle-details"
        | "stop-reply"
        | "settle"
        | "export-chat"
        | "save-receipts"
        | "delete-chat";
    }
  | { type: "select-model"; id: string };
