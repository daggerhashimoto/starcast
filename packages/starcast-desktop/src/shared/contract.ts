/**
 * Everything the page and the main process say to each other. `CONTRACT.md` explains the states, the
 * errors and who confirms what. Lanes build against this file, so change it only together.
 *
 * This module must stay free of imports from Electron, Node and the DOM: the main process, the preload
 * script and the web app all read it. The web app takes only types from it.
 */

import {
  type Infer,
  type Schema,
  flag,
  integer,
  list,
  nothing,
  nullable,
  oneOf,
  record,
  text,
  variants,
} from "./schema.js";

/** Rises with every change that an older page would misread. Both sides ship together, so they match. */
export const CONTRACT_VERSION = 1;

// ---------------------------------------------------------------------------
// Shared parts
// ---------------------------------------------------------------------------

/** 7 decimals, as on the ledger: "10000000" is 1 USDC. */
const stroops = text({ max: 19, pattern: /^(0|[1-9]\d*)$/ });
const address = text({ max: 56, pattern: /^G[A-Z2-7]{55}$/ });
const unixMs = integer(0, 8_640_000_000_000_000);
const modelName = text({ max: 512, pattern: /^[^\0-\x1f\x7f]+$/ });
const message = text({ max: 500 });
/** A server on this machine. The seller node must not be pointed at somebody else's. */
const localUrl = text({ max: 200, pattern: /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{1,5}(\/[\w./-]*)?$/ });

export const ERROR_CODES = [
  /** The message did not match the contract. A bug in the page. */
  "bad_request",
  /** This build cannot do it (yet). */
  "not_available",
  /** The same action is already running. */
  "busy",
  /** The user said no in a native window. Show nothing, or go back quietly. */
  "cancelled",
  /** The app is closing and takes no new work. */
  "quitting",
  "no_wallet",
  "wallet_exists",
  /** Chat, proxy or seller still use this key. Stop and settle first. */
  "wallet_in_use",
  /** The system offers no safe place for a key, as on a Linux without a keyring. */
  "key_storage_unavailable",
  /** The stored key can no longer be opened. */
  "key_unreadable",
  /** The clipboard holds no Stellar secret key. */
  "bad_secret",
  /** The main process does not sign this, whoever asks. */
  "refused",
  "not_configured",
  "port_in_use",
  "model_server_unreachable",
  "offline",
  /** Anything else. `message` says what, in words for the user and without anything secret. */
  "failed",
] as const;
export type DesktopErrorCode = (typeof ERROR_CODES)[number];

const failure = record({ code: oneOf(...ERROR_CODES), message });
export type DesktopFailure = Infer<typeof failure>;

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const appInfo = record({
  contract: integer(1, 1_000_000),
  version: text({ max: 40 }),
  platform: oneOf("mac", "windows", "linux"),
  arch: text({ max: 16 }),
  chain: oneOf("stellar-testnet"),
});
export type AppInfo = Infer<typeof appInfo>;

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

const walletState = variants({
  /** `canStore` false: neither create nor import will work here. */
  none: { canStore: flag },
  /** The account key is also the key that signs chats, so there is one address for everything. */
  ready: { address, publicKeyHex: text({ max: 64, pattern: /^[0-9a-f]{64}$/ }) },
  /** Never replaced without asking: the key may come back, for instance once the keyring is unlocked. */
  unreadable: { canStore: flag },
});
export type WalletState = Infer<typeof walletState>;

/** `buyer` pays for chats and the proxy. `seller` is paid by the seller node. They are never the same key. */
const keyOwner = oneOf("buyer", "seller");
export type KeyOwner = Infer<typeof keyOwner>;

// ---------------------------------------------------------------------------
// Proxy
// ---------------------------------------------------------------------------

const usd = text({ max: 20, pattern: /^\d{1,9}(\.\d{1,9})?$/ });

const proxySettings = record({
  port: integer(1024, 65_535),
  mode: oneOf("cheapest", "fastest", "balanced", "tee_only"),
  requireE2ee: flag,
  /** Used when a client asks for a model that nobody sells. */
  defaultModel: nullable(modelName),
  /** Per million tokens. Null is no limit. */
  maxPriceInputUsd: nullable(usd),
  maxPriceOutputUsd: nullable(usd),
  secrets: oneOf("mask", "block", "off"),
  /** Reserved for a seller at a time, and at most. */
  reserveStroops: stroops,
  maxReserveStroops: stroops,
  /** Local programs must send the token. Without it, any program on this machine can spend the deposit. */
  requireToken: flag,
  startWithApp: flag,
});
export type ProxySettings = Infer<typeof proxySettings>;

const proxyState = variants({
  stopped: { error: nullable(failure) },
  starting: {},
  running: {
    port: integer(1, 65_535),
    /** `http://127.0.0.1:<port>`, without `/v1`. */
    baseUrl: text({ max: 60, pattern: /^http:\/\/127\.0\.0\.1:\d+$/ }),
    /** For the user to paste into a client. It opens this proxy and nothing else. Null: any value will do. */
    token: nullable(text({ max: 100 })),
    startedAt: unixMs,
    openChannels: integer(0, 10_000),
    reservedStroops: stroops,
  },
  /** Finishing replies. It takes no new ones. */
  stopping: { since: unixMs },
  /** It ended by itself, and starts again at `retryAt`. */
  crashed: { error: failure, retryAt: unixMs },
});
export type ProxyState = Infer<typeof proxyState>;

const settleResult = record({ closed: integer(0, 10_000), stillOpen: integer(0, 10_000) });
export type SettleResult = Infer<typeof settleResult>;

// ---------------------------------------------------------------------------
// Seller
// ---------------------------------------------------------------------------

const backend = oneOf("ollama", "lmstudio", "vllm", "sglang");

const modelServer = record({
  backend,
  baseUrl: localUrl,
  models: list(record({ name: modelName, contextLength: nullable(integer(1, 100_000_000)) }), 1_000),
});
export type ModelServer = Infer<typeof modelServer>;

const detected = record({
  servers: list(modelServer, 16),
  gpu: nullable(record({ name: text({ max: 64 }), vramGb: integer(0, 100_000) })),
});
export type DetectedServers = Infer<typeof detected>;

const sellerSettings = record({
  backend,
  baseUrl: localUrl,
  model: modelName,
  /** Nanodollars per token: 100 is $0.10 per million tokens. */
  priceInputNusd: integer(0, 1_000_000_000),
  priceOutputNusd: integer(0, 1_000_000_000),
  startWithApp: flag,
});
export type SellerSettings = Infer<typeof sellerSettings>;

const sellerState = variants({
  /** `seller.configure` comes first. It also makes the seller's key. */
  unconfigured: {},
  stopped: { address, error: nullable(failure) },
  /** `account`: getting test XLM and the USDC trustline. `connecting`: to the model server and the directory. */
  starting: { address, step: oneOf("account", "connecting") },
  running: { address, startedAt: unixMs, listed: flag, openChannels: integer(0, 10_000) },
  /** Finishing replies and collecting what buyers owe. Never kill it in this state. */
  stopping: { address, since: unixMs, openChannels: integer(0, 10_000) },
  crashed: { address, error: failure, retryAt: unixMs },
});
export type SellerState = Infer<typeof sellerState>;

// ---------------------------------------------------------------------------
// Logs, quitting, updates
// ---------------------------------------------------------------------------

const logSource = oneOf("proxy", "seller");
export type LogSource = Infer<typeof logSource>;
/** Already redacted. */
const logLine = record({ source: logSource, at: unixMs, text: text({ max: 2_000 }) });
export type LogLine = Infer<typeof logLine>;

const quitState = variants({
  idle: {},
  /**
   * The page stops its reply, settles its channels and calls `quit.chatSettled`. `closesAt` is when the
   * app closes even so. What is unsettled then is not lost: it returns after the channel's time.
   */
  settling: { reason: oneOf("quit", "update"), chat: flag, proxy: flag, seller: flag, closesAt: unixMs },
});
export type QuitState = Infer<typeof quitState>;

const releaseVersion = text({ max: 40 });
const updateState = variants({
  /** Updates come another way, for instance from a package manager, or this build is unsigned. */
  unsupported: {},
  idle: { checkedAt: nullable(unixMs) },
  checking: {},
  downloading: { version: releaseVersion, percent: integer(0, 100) },
  /** `updates.install` settles everything first, like quitting. */
  ready: { version: releaseVersion },
  failed: { error: failure },
});
export type UpdateState = Infer<typeof updateState>;

// ---------------------------------------------------------------------------
// The contract itself
// ---------------------------------------------------------------------------

interface Call<P, R> {
  params: Schema<P>;
  result: Schema<R>;
}
const call = <P, R>(params: Schema<P>, result: Schema<R>): Call<P, R> => ({ params, result });

const hex = (maxBytes: number) => text({ max: maxBytes * 2, pattern: /^([0-9a-f]{2})+$/ });

/** Asked by the page, answered by the main process. */
export const CALLS = {
  "app.info": call(nothing, appInfo),

  "wallet.state": call(nothing, walletState),
  "wallet.create": call(nothing, walletState),
  /** From the clipboard, after a native question, so that the page never holds the key. */
  "wallet.import": call(nothing, walletState),
  /** To the clipboard, after a native question. The page learns only that it happened. */
  "wallet.export": call(record({ owner: keyOwner }), nothing),
  "wallet.remove": call(record({ owner: keyOwner }), nothing),
  /** Base64 XDR in and out. Only the few transactions listed in `CONTRACT.md` are signed. */
  "wallet.signTransaction": call(
    record({ xdr: text({ max: 100_000, pattern: /^[A-Za-z0-9+/]+={0,2}$/ }) }),
    record({ xdr: text({ max: 100_000 }) }),
  ),
  /** The exact bytes of one of the four payment messages, never any others. */
  "wallet.signMessage": call(
    record({ messageHex: hex(256) }),
    record({ signatureHex: text({ max: 128, pattern: /^[0-9a-f]{128}$/ }) }),
  ),

  "proxy.state": call(nothing, proxyState),
  "proxy.settings": call(nothing, proxySettings),
  /** All settings at once. A running proxy takes them at its next start. */
  "proxy.configure": call(proxySettings, proxySettings),
  /** Answers once it runs, or fails. */
  "proxy.start": call(nothing, proxyState),
  /** Answers once it has finished its replies and stopped. */
  "proxy.stop": call(nothing, proxyState),
  /** Asks sellers to settle the proxy's channels, which returns what they do not need. Stops it first. */
  "proxy.settle": call(nothing, settleResult),

  "seller.state": call(nothing, sellerState),
  "seller.detect": call(nothing, detected),
  "seller.settings": call(nothing, nullable(sellerSettings)),
  "seller.configure": call(sellerSettings, sellerState),
  "seller.start": call(nothing, sellerState),
  "seller.stop": call(nothing, sellerState),

  /** The newest lines, oldest first. New ones come as `log` events. */
  "logs.read": call(record({ source: logSource }), list(logLine, 1_000)),

  "quit.state": call(nothing, quitState),
  "quit.chatSettled": call(record({ stillOpen: integer(0, 10_000) }), nothing),

  "updates.state": call(nothing, updateState),
  "updates.check": call(nothing, updateState),
  "updates.install": call(nothing, nothing),
} as const;

/** Sent by the main process on every change. Each carries the whole state, so missing one does no harm. */
export const EVENTS = {
  "wallet.state": walletState,
  "proxy.state": proxyState,
  "seller.state": sellerState,
  "quit.state": quitState,
  "updates.state": updateState,
  log: logLine,
} as const;

export type CallName = keyof typeof CALLS;
export type CallParams<N extends CallName> = Infer<(typeof CALLS)[N]["params"]>;
export type CallResult<N extends CallName> = Infer<(typeof CALLS)[N]["result"]>;
export type EventName = keyof typeof EVENTS;
export type EventData<N extends EventName> = Infer<(typeof EVENTS)[N]>;

/** An error keeps its code on the way to the page, which Electron's own rejections would not. */
export type CallReply<N extends CallName> = { ok: true; value: CallResult<N> } | { ok: false; error: DesktopFailure };

/** What the preload script puts on `window.starcastDesktop`, and all that it does. */
export interface DesktopBridge {
  readonly contract: number;
  /** Never rejects. */
  call<N extends CallName>(name: N, params: CallParams<N>): Promise<CallReply<N>>;
  /** Returns a function that ends it. */
  on<N extends EventName>(name: N, listener: (data: EventData<N>) => void): () => void;
}

export const isCallName = (name: unknown): name is CallName => typeof name === "string" && Object.hasOwn(CALLS, name);
export const isEventName = (name: unknown): name is EventName => typeof name === "string" && Object.hasOwn(EVENTS, name);
