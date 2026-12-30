/**
 * The production build in Chromium, or WebKit / Firefox via STARCAST_TEST_BROWSER.
 * The fake Testnet answers at each service's real address,
 * so the browser applies the same security policy as it does in production.
 *
 * A file that imports this gets a new browser profile and a new Testnet for each of its tests.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { after, afterEach, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, type Locator, type Page, chromium, firefox, webkit } from "playwright";
import { FakeTestnet, config } from "../testnet.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

let stopSite: (() => Promise<void>) | undefined;
let browser: Browser;
const engine = process.env.STARCAST_TEST_BROWSER;
const runner = engine === "webkit" ? webkit : engine === "firefox" ? firefox : chromium;
let releaseWarning: string | undefined;
let phone = false;

/** Select a touch viewport for this test file before opening its first context. */
export function emulatePhone() {
  phone = true;
}

export let origin: string;
export let net: FakeTestnet;
export let context: BrowserContext;
/** What must not happen on any page: errors, and anything that the security policy had to block. */
let complaints: string[];

before(async () => {
  // Exercise the same SPA fallback, MIME types and second CSP as a release. The child
  // receives no credentials or deployment settings, and the OS chooses a free port.
  const site = spawn(process.execPath, [resolve(ROOT, "../../infra/shims/web-server.mjs")], {
    cwd: ROOT, stdio: ["ignore", "pipe", "inherit"],
    env: { WEB_HOST: "127.0.0.1", WEB_PORT: "0", WEB_ROOT: resolve(ROOT, "dist") },
  });
  const exit = once(site, "exit");
  stopSite = async () => {
    if (site.exitCode === null && site.signalCode === null) site.kill();
    await exit;
  };
  const output = createInterface({ input: site.stdout });
  try {
    const [line] = await Promise.race([
      once(output, "line", { signal: AbortSignal.timeout(15_000) }),
      exit.then(() => { throw new Error("The web server exited before listening"); }),
    ]);
    const match = /listening on (http:\/\/127\.0\.0\.1:\d+) serving /.exec(line);
    assert.ok(match, "The web server must listen on loopback");
    origin = match[1]!;
  } finally {
    output.close();
  }
  if (runner === firefox) {
    // Firefox reports the intentional disposal of Prism’s GPU surface as a warning.
    // Match only the release call in this build. Unexpected context loss still fails.
    const assets = resolve(ROOT, "dist/assets");
    const entry = readdirSync(assets).find(name => /^index-[\w-]+\.js$/.test(name));
    if (entry) {
      const lines = readFileSync(resolve(assets, entry), "utf8").split("\n");
      const line = lines.findIndex(text => text.includes("WEBGL_lose_context") && text.includes(".loseContext("));
      if (line >= 0) releaseWarning = `[JavaScript Warning: "WebGL context was lost." {file: "${origin}/assets/${entry}" line: ${line + 1}}]`;
    }
  }
  browser = await runner.launch();
});
after(async () => {
  try { await browser?.close(); }
  finally { await stopSite?.(); }
});

beforeEach(async t => {
  net = new FakeTestnet();
  complaints = [];
  context = await browser.newContext(phone ? {
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: runner !== firefox, deviceScaleFactor: 2,
  } : {});
  context.setDefaultTimeout(15_000);
  let pdfWorker = false;
  if (runner === firefox) context.on("request", request => {
    if (request.url().startsWith(`${origin}/assets/pdf.worker.min-`)) pdfWorker = true;
  });
  context.on("weberror", (error) => complaints.push(`uncaught: ${error.error().message}`));
  context.on("console", (message) => {
    if (message.type() === "warning") {
      if (message.text() === releaseWarning) {
        if ("diagnostic" in t) t.diagnostic("Firefox reported Prism releasing the backdrop context.");
        return;
      }
      // Mozilla 2093538. PDF.js returns a promise from ReadableStream.start.
      if (pdfWorker && message.text() === `[JavaScript Warning: "The execution of microtasks on this page was reordered to avoid unsafe execution." {file: "${origin}/" line: 0}]`) {
        if ("diagnostic" in t) t.diagnostic("Firefox reordered stream microtasks while reading a PDF.");
        return;
      }
    }
    // Horizon's way to say that an account does not exist yet.
    const isNewAccount = message.location().url.startsWith(`${config.horizonUrl}/accounts/`) && message.text().includes("404");
    if (["error", "warning"].includes(message.type()) && !isNewAccount) {
      complaints.push(`${message.text()} (${message.location().url})`);
    }
  });
  await context.route(
    (url) => url.origin !== origin,
    async (route) => {
      const request = route.request();
      const response = await net
        .fetch(request.url(), { method: request.method(), headers: await request.allHeaders(), body: request.postData() })
        .catch(() => null);
      if (!response) return route.abort();
      await route.fulfill({
        status: response.status,
        headers: {
          ...Object.fromEntries(response.headers),
          "access-control-allow-origin": origin,
          "access-control-expose-headers": "content-type, retry-after, x-starcast-e2ee",
        },
        body: Buffer.from(await response.arrayBuffer()),
      });
    },
  );
});
afterEach(async () => {
  await context.close();
  assert.deepEqual(complaints, []);
});

/** Takes out the complaints that a test provoked. The others make it fail. */
export function forgive(expected: RegExp): void {
  complaints = complaints.filter((text) => text.startsWith("uncaught:") || !expected.test(text));
}

/** Exercise the browser clipboard in Chromium. Other engines use page-local, disposable text. */
export async function prepareClipboard() {
  if (runner === chromium) {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    return;
  }
  await context.addInitScript(() => {
    let value = "";
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(next: string) { value = next; },
      async readText() { return value; },
    } });
  });
}

export async function openPage(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(origin);
  return page;
}

export const button = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true });
export const sellerDetails = (scope: Page | Locator, address: string) =>
  button(scope, `Details of seller ${address.slice(0, 9)}…${address.slice(-7)}`);
export const walletButton = (page: Page) => page.getByTitle("Wallet", { exact: true });
export const receipts = (page: Page) => page.getByRole("dialog", { name: "Receipts", exact: true });
/** In the head of a chat. It shows what the chat has cost, once it has cost something. */
export const receiptsButton = (page: Page) => page.locator(".chat-head").getByRole("button", { name: /Receipts$/ });
/** The two ways to start without a wallet. */
export const choice = (page: Page, way: "Free" | "Demo wallet") =>
  page.getByRole("group", { name: "How to start" }).getByRole("button", { name: new RegExp(`^${way}`) });

export async function openSettings(page: Page) {
  await button(page, "Settings").click();
  const menu = page.getByRole("dialog", { name: "Settings" });
  await menu.waitFor();
  return menu;
}

export async function closeSettings(page: Page) {
  await page.keyboard.press("Escape");
  await page.getByRole("dialog", { name: "Settings" }).waitFor({ state: "detached" });
}

export function field(drawer: Locator, label: string) {
  return drawer.locator("dl > div").filter({ has: drawer.page().getByText(label, { exact: true }) }).locator("dd");
}

export async function openVault(page: Page) {
  await walletButton(page).click();
  const drawer = page.getByRole("dialog", { name: "Wallet", exact: true });
  await drawer.waitFor();
  return drawer;
}

export async function walletAddress(drawer: Locator) {
  const address = drawer.locator(".copy-value").filter({ has: button(drawer.page(), "Copy Stellar address") });
  const value = await address.locator(".mono").getAttribute("title");
  assert.match(value!, /^G[A-Z2-7]{55}$/);
  return value!;
}

/** Connect independently of sending a message. First-send consent is exercised through choice(). */
export async function beginWallet(page: Page, method: "demo" | "freighter" = "demo") {
  const drawer = await openVault(page);
  await button(drawer, method === "demo" ? "Create a demo wallet" : "Connect Freighter").click();
  await button(drawer, "Close drawer").click();
  await drawer.waitFor({ state: "detached" });
}

export async function visitMain(page: Page, name: string, action: "click" | "tap" | "keyboard" = "click") {
  const nav = page.getByRole("navigation", { name: "Main", exact: true });
  const select = (item: Locator) => action === "tap" ? item.tap() : action === "keyboard" ? item.press("Enter") : item.click();
  const more = button(nav, "More shortcuts");
  if (["Developers", "Activity", "Channels", "Payouts", "Network", "Manage a node"].includes(name) && await more.isVisible()) {
    await select(more);
  } else if (["Channels", "Payouts", "Network"].includes(name)) {
    await select(button(nav, "Activity shortcuts"));
  }
  await select(nav.getByRole("link", { name, exact: true }));
  await nav.locator(".nav-sheet").waitFor({ state: "detached" });
}

export async function startDemo(page: Page) {
  await beginWallet(page);
  await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
  await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
}

export async function send(page: Page, text: string) {
  const replies = page.locator('[data-role="assistant"][data-status="complete"]');
  const reply = replies.nth(await replies.count());
  await page.getByLabel("Message", { exact: true }).fill(text);
  await button(page, "Send").click();
  await reply.waitFor();
  return reply;
}

export async function say(page: Page, text: string) {
  const reply = await send(page, text);
  await reply.getByText(`You said: ${text}`, { exact: true }).waitFor();
  return reply;
}

export const everythingStored = (page: Page) =>
  page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));

/** What an empty chat cuts off or puts on top of its text. */
export const misfits = (page: Page) => page.evaluate(() => {
  const found: string[] = [];
  const boxes = (selector: string) => [...document.querySelectorAll(selector)]
    .map(element => ({ name: element.textContent || element.className, box: element.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0);
  const page = document.querySelector(".conversation")!.getBoundingClientRect();
  const transcript = document.querySelector(".transcript")!;
  if (transcript.scrollHeight > transcript.clientHeight) found.push("the welcome scrolls");
  if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
  const texts = boxes(".hero > *, .composer");
  for (const [i, { name, box }] of texts.entries()) {
    if (box.left < page.left || box.right > page.right) found.push(`${name} sticks out`);
    if (texts.slice(i + 1).some(({ box: next }) => box.bottom > next.top + 0.5)) found.push(`${name} covers what is below it`);
  }
  const bar = boxes(".composer-controls button, .send");
  for (const [i, { name, box }] of bar.entries()) {
    if (bar.slice(i + 1).some(({ box: next }) => box.right > next.left + 0.5)) found.push(`${name} covers its neighbour`);
  }
  return found;
});
