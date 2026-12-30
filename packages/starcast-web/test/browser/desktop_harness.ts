/**
 * The page of the desktop app, as built, with a stand-in for the app around it. The page's policy lets
 * it reach no host, so its requests go to the fake Testnet the way they go to Rust in the app: piece
 * by piece through `window.fetch`. The wallet's key stays on this side, as strict as in Rust.
 *
 * `STARCAST_TEST_BROWSER=webkit` runs it in the engine that the Mac app uses.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, afterEach, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { type Browser, type BrowserContext, type Locator, type Page, chromium, webkit } from "playwright";
import { type PreviewServer, preview } from "vite";
import type { AppCommand, DesktopBridge, MenuState, SettingValues } from "../../src/desktop/bridge.js";
import { FakeTestnet, config } from "../testnet.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const NETWORK_ID = createHash("sha256").update(config.networkPassphrase).digest();
const CHANNELS = Buffer.from(StrKey.decodeContract(config.channelsContract));
const HOSTS = [config.rpcUrl, config.horizonUrl, config.friendbotUrl, config.directoryUrl, config.pointsUrl];
const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");

/** What the app's Rust side does and knows. */
export class StandIn {
  platform: DesktopBridge["platform"] = "mac";
  key: Keypair | null = null;
  /** The keychain holds a key and does not give it out. */
  isLocked = false;
  /** What the user answers when the app asks about the wallet or a file. */
  answer = true;
  /** What the system refuses to switch on. */
  refuses: keyof SettingValues | null = null;
  settings: SettingValues = { openAtLogin: false, keepRunning: true, notifyWhenReady: true };
  isBusy = false;
  menu: MenuState | null = null;
  readonly notes: { title: string; body: string }[] = [];
  readonly files: { name: string; text: string }[] = [];
  secretShown = 0;
  removalsAsked = 0;
  /** The kinds of messages that were signed, and `transaction`. */
  readonly signed: string[] = [];
  readonly destinations = new Set<string>();
  readonly #replies = new Map<number, { reader: ReadableStreamDefaultReader<Uint8Array> | undefined; abort: AbortController }>();

  constructor(private readonly net: () => FakeTestnet) {}

  readonly calls: Record<string, (...args: never[]) => unknown> = {
    publicKey: () => {
      if (this.isLocked) throw new Error("The keychain is locked");
      return this.key && hex(this.key.rawPublicKey());
    },
    create: () => hex((this.key ??= Keypair.random()).rawPublicKey()),
    signTransaction: (base: number[]) => {
      const bytes = Buffer.from(base);
      assert.ok(bytes.subarray(0, 32).equals(NETWORK_ID), "a transaction for another network");
      assert.equal(bytes.readUInt32BE(32), 2, "not the envelope type of a transaction");
      this.signed.push("transaction");
      return hex(this.key!.sign(createHash("sha256").update(bytes).digest()));
    },
    signMessage: (message: number[]) => {
      const bytes = Buffer.from(message);
      const tag = bytes.subarray(0, 16).toString("latin1");
      const lengths: Record<string, number> = { STARCAST_V2_RSV1: 208, STARCAST_V2_TOP1: 164, STARCAST_V2_SPD1: 200, STARCAST_V2_REQ1: 48 };
      assert.equal(bytes.length, lengths[tag], `the app does not sign ${tag}`);
      if (tag !== "STARCAST_V2_REQ1") {
        assert.ok(bytes.subarray(16, 48).equals(NETWORK_ID), "a message for another network");
        assert.ok(bytes.subarray(48, 80).equals(CHANNELS), "a message for another contract");
      }
      this.signed.push(tag);
      return hex(this.key!.sign(bytes));
    },
    showSecret: () => void (this.secretShown += 1),
    remove: () => {
      this.removalsAsked += 1;
      if (this.answer) this.key = null;
      return this.answer;
    },
    readSettings: () => this.settings,
    changeSettings: (change: Partial<SettingValues>) => {
      this.settings = { ...this.settings, ...change };
      if (this.refuses) this.settings[this.refuses] = false;
      return this.settings;
    },
    setBusy: (isBusy: boolean) => void (this.isBusy = isBusy),
    setMenu: (menu: MenuState) => void (this.menu = menu),
    notify: (title: string, body: string) => void this.notes.push({ title, body }),
    saveFile: (name: string, text: string) => {
      if (this.answer) this.files.push({ name, text });
      return this.answer;
    },
    open: async (id: number, url: string, init: RequestInit) => {
      const origin = new URL(url).origin;
      this.destinations.add(origin);
      assert.ok(HOSTS.includes(origin), "a request outside the checked desktop hosts");
      const abort = new AbortController();
      this.#replies.set(id, { reader: undefined, abort });
      const response = await this.net().fetch(url, { ...init, signal: abort.signal });
      this.#replies.set(id, { reader: response.body?.getReader(), abort });
      return { status: response.status, headers: [...response.headers] };
    },
    /** Empty at the end. */
    read: async (id: number) => {
      const { value } = (await this.#replies.get(id)?.reader?.read()) ?? {};
      return value ? [...value] : [];
    },
    cancel: (id: number) => {
      const reply = this.#replies.get(id);
      this.#replies.delete(id);
      reply?.abort.abort();
      void reply?.reader?.cancel().catch(() => {});
    },
  };
}

/** Runs in the page, before its own code. It says the same as `starcast-desktop/src/bridge.js`. */
function install(platform: DesktopBridge["platform"]) {
  type Call = (name: string, args: unknown[]) => Promise<never>;
  const page = window as unknown as { appCall: Call; starcastDesktop: DesktopBridge; appCommand: (command: AppCommand) => void };
  const call: Call = (name, args) => page.appCall(name, args);
  const plainFetch = window.fetch.bind(window);
  let lastId = 0;
  window.fetch = async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).protocol !== "https:") return plainFetch(input, init);
    const signal = init?.signal ?? request.signal;
    signal.throwIfAborted();
    const body = request.method === "GET" ? null : await request.text();
    const id = ++lastId;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const aborted = new Promise<never>((_, reject) => {
      signal.addEventListener("abort", () => {
        void call("cancel", [id]);
        try {
          controller?.error(signal.reason);
        } catch {
          // It is over already.
        }
        reject(signal.reason);
      }, { once: true });
    });
    aborted.catch(() => {});
    const opening = call("open", [id, request.url, { method: request.method, headers: [...request.headers], body }]);
    const { status, headers }: { status: number; headers: [string, string][] } = await Promise.race([
      opening.catch(() => {
        throw new TypeError("Load failed");
      }),
      aborted,
    ]);
    const stream = new ReadableStream<Uint8Array>({
      start: (own) => void (controller = own),
      async pull(own) {
        const piece: number[] = await call("read", [id]);
        if (signal.aborted) return;
        if (piece.length > 0) own.enqueue(new Uint8Array(piece));
        else own.close();
      },
      cancel: () => void call("cancel", [id]),
    });
    return new Response(status === 204 ? null : stream, { status, headers });
  };
  const early: AppCommand[] = [];
  let run: (command: AppCommand) => void = (command) => void early.push(command);
  page.appCommand = (command) => run(command);
  page.starcastDesktop = {
    platform,
    setBusy: (isBusy) => void call("setBusy", [isBusy]),
    setMenu: (menu) => void call("setMenu", [menu]),
    onCommand: (listener) => {
      run = listener;
      early.splice(0).forEach(listener);
    },
    notify: (title, body) => void call("notify", [title, body]),
    saveFile: (name, text) => call("saveFile", [name, text]),
    wallet: {
      publicKey: () => call("publicKey", []),
      create: () => call("create", []),
      signTransaction: (base) => call("signTransaction", [[...base]]),
      signMessage: (message) => call("signMessage", [[...message]]),
      showSecret: () => call("showSecret", []),
      remove: () => call("remove", []),
    },
    settings: { read: () => call("readSettings", []), change: (change) => call("changeSettings", [change]) },
  };
}

let server: PreviewServer;
let browser: Browser;
export let origin: string;
export let net: FakeTestnet;
export let app: StandIn;
export let context: BrowserContext;
let complaints: string[];

before(async () => {
  const configFile = `${ROOT}vite.desktop.config.ts`;
  server = await preview({ root: ROOT, configFile, preview: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
  origin = new URL(server.resolvedUrls!.local[0]!).origin;
  browser = await (process.env.STARCAST_TEST_BROWSER === "webkit" ? webkit : chromium).launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

beforeEach(async () => {
  net = new FakeTestnet();
  app = new StandIn(() => net);
  await newContext();
});
afterEach(async () => {
  await context.close();
  assert.equal(app.destinations.has(config.relayUrl), false);
  assert.ok([...app.destinations].every(host => HOSTS.includes(host)));
  assert.deepEqual(complaints, []);
});

/** Another window of the app, with nothing stored. */
export async function newContext(options: Parameters<Browser["newContext"]>[0] = {}): Promise<void> {
  await context?.close().catch(() => {});
  complaints = [];
  context = await browser.newContext({ viewport: { width: 1160, height: 760 }, ...options });
  context.setDefaultTimeout(30_000);
  context.on("weberror", (error) => complaints.push(`uncaught: ${error.error().message}`));
  context.on("console", (message) => {
    if (["error", "warning"].includes(message.type())) complaints.push(`${message.text()} (${message.location().url})`);
  });
  context.on("request", (request) => {
    if (!request.url().startsWith(origin) && !/^(data|blob):/.test(request.url())) complaints.push(`left the app: ${request.url()}`);
  });
  await context.exposeFunction("appCall", (name: string, args: never[]) => app.calls[name]!(...args));
}

export async function openApp(): Promise<Page> {
  const page = await context.newPage();
  await page.addInitScript(install, app.platform);
  await page.goto(origin);
  return page;
}

export const command = (page: Page, chosen: AppCommand) =>
  page.evaluate((c) => (window as unknown as { appCommand: (command: AppCommand) => void }).appCommand(c), chosen);

export const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole("button", typeof name === "string" ? { name, exact: true } : { name });
export const sheet = (page: Page, name: string) => page.getByRole("dialog", { name, exact: true });
export const purse = (page: Page) => page.locator(".purse");
export const message = (page: Page) => page.getByRole("textbox", { name: "Message", exact: true });

/** A wallet that is set up already, with `deposit` stroops in its balance. */
export function giveWallet(deposit = 2_500_000n): string {
  app.key = Keypair.random();
  const address = app.key.publicKey();
  net.fund(address, 0n);
  if (deposit > 0n) {
    net.ledger.deposit(address, hex(app.key.rawPublicKey()), deposit);
    net.ledger.approveModule(address);
  }
  return address;
}

export async function setUp(page: Page): Promise<void> {
  await button(page, "Set Up").click();
  await purse(page).getByText("0.25 USDC").waitFor();
}

export async function say(page: Page, text: string): Promise<Locator> {
  const replies = page.locator('[data-role="assistant"][data-status="complete"]');
  const reply = replies.nth(await replies.count());
  await message(page).fill(text);
  await message(page).press("Enter");
  await reply.getByText(`You said: ${text}`, { exact: true }).waitFor();
  return reply;
}

export const everythingStored = (page: Page) =>
  page.evaluate(async () => {
    const databases = await indexedDB.databases();
    return JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, databases]);
  });
