/**
 * The production build in Chromium. The fake Testnet answers at each service's real address,
 * so the browser applies the same security policy as it does in production.
 *
 * A file that imports this gets a new browser profile and a new Testnet for each of its tests.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, type Locator, type Page, chromium } from "playwright";
import { type PreviewServer, preview } from "vite";
import { FakeTestnet, config } from "../testnet.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));

let server: PreviewServer;
let browser: Browser;
export let origin: string;
export let net: FakeTestnet;
export let context: BrowserContext;
/** What must not happen on any page: errors, and anything that the security policy had to block. */
let complaints: string[];

before(async () => {
  server = await preview({ root: ROOT, preview: { host: "127.0.0.1", port: 0 }, logLevel: "error" });
  origin = new URL(server.resolvedUrls!.local[0]!).origin;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

beforeEach(async () => {
  net = new FakeTestnet();
  complaints = [];
  context = await browser.newContext();
  context.setDefaultTimeout(15_000);
  context.on("weberror", (error) => complaints.push(`uncaught: ${error.error().message}`));
  context.on("console", (message) => {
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

export async function openPage(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(origin);
  return page;
}

export const button = (scope: Page | Locator, name: string) => scope.getByRole("button", { name, exact: true });
export const walletButton = (page: Page) => page.getByTitle("Vault & Wallet", { exact: true });
export const receipts = (page: Page) => page.getByRole("dialog", { name: "Receipts & Channels" });

export function field(drawer: Locator, label: string) {
  return drawer.locator("dl > div").filter({ has: drawer.page().getByText(label, { exact: true }) }).locator("dd");
}

export async function openVault(page: Page) {
  await walletButton(page).click();
  const drawer = page.getByRole("dialog", { name: "Vault & Wallet" });
  await drawer.waitFor();
  return drawer;
}

export async function walletAddress(drawer: Locator) {
  const address = drawer.locator(".copy-value").filter({ has: button(drawer.page(), "Copy Stellar address") });
  const value = await address.locator(".mono").textContent();
  assert.match(value!, /^G[A-Z2-7]{55}$/);
  return value!;
}

export async function startDemo(page: Page) {
  await button(page, "Start Private Chat in 10s").click();
  await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
  await page.getByRole("region", { name: "Wallet", exact: true }).waitFor({ state: "detached" });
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
