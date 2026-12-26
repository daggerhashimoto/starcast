/** How the parts of the main process fit together. `src/main/index.ts` makes one of each. */

import type { CallName, CallParams, CallResult, EventData, EventName, LogSource } from "./contract.js";

/** The calls that start with this prefix, each of which one module answers. */
export type Handlers<Prefix extends string> = {
  [N in Extract<CallName, `${Prefix}.${string}`>]: (params: CallParams<N>) => Promise<CallResult<N>>;
};

/** Secrets in the system's keychain. Lane A. Nothing else may write a secret to disk. */
export interface KeyVault {
  /** False where the system has no safe place. Then `write` fails with `key_storage_unavailable`. */
  canStore(): Promise<boolean>;
  /** Null if there is none. Fails with `key_unreadable` if there is one that cannot be opened. */
  read(name: SecretName): Promise<string | null>;
  /** Fails with `wallet_exists` rather than replace one. */
  write(name: SecretName, secret: string): Promise<void>;
  delete(name: SecretName): Promise<void>;
}
export type SecretName = "buyer" | "seller" | "proxy-token";

export interface NativeQuestion {
  title: string;
  detail: string;
  /** The button that goes on. The other one is always "Cancel", and is the default. */
  confirm: string;
}

/** What every module gets. */
export interface ModuleContext {
  /** Checked against the contract before it leaves. Without a window it goes nowhere. */
  emit<N extends EventName>(name: N, data: EventData<N>): void;
  keys: KeyVault;
  /** A native window that the page cannot draw, answer or cover. */
  confirm(question: NativeQuestion): Promise<boolean>;
  /** The app's own folder. Use it for `STARCAST_STATE_DIR`, never the CLI's `~/.starcast`. */
  dataDir: string;
  /** Redacts, keeps the newest lines for `logs.read`, and sends each to the page. */
  log(source: LogSource, line: string): void;
}

/** Lane B. */
export interface WalletModule {
  handlers: Handlers<"wallet">;
}

/** Lane D. */
export interface ServicesModule {
  handlers: Handlers<"proxy"> & Handlers<"seller">;
  /** Whether a process holds this key now, also while it stops. The wallet asks before it removes one. */
  uses(owner: "buyer" | "seller"): boolean;
  /** Starts what the user wants started with the app. Never throws. */
  startWithApp(): Promise<void>;
  /**
   * Stops both and lets them settle. Resolves when they have ended. Never kills one that still settles:
   * if it takes too long, the main process decides, not this module.
   */
  stopAll(): Promise<void>;
}

/** Lane F. */
export interface UpdatesModule {
  handlers: Handlers<"updates">;
  /** Called after everything has settled, if the app closes for an update. */
  installNow(): void;
}
