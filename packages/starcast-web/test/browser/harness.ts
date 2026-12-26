/**
 * The production build in Chromium, with the plain shell on top of the hooks. Every server outside is
 * the fake Testnet, reached under its real address, so the page's security policy applies as it will live.
 *
 * A file that imports this gets a new browser profile and a new Testnet for each of its tests.
 */

import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach } from "node:test";
import { fileURLToPath } from "node:url";
import { type Browser, type BrowserContext, type Page, chromium } from "playwright";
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
    if (["error", "warning"].includes(message.type()) && !isNewAccount) complaints.push(message.text());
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
  complaints = complaints.filter((text) => !expected.test(text));
}

export async function openPage(): Promise<Page> {
  const page = await context.newPage();
  await page.goto(origin);
  return page;
}

export const output = (page: Page, name: string) => page.getByRole("status", { name, exact: true });
export const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

export async function shows(page: Page, name: string, text: string): Promise<void> {
  await output(page, name).filter({ hasText: new RegExp(`^${text}$`) }).waitFor();
}

export async function say(page: Page, text: string): Promise<void> {
  await page.getByLabel("Message", { exact: true }).fill(text);
  await button(page, "Send").click();
  await page.locator('[data-role="assistant"][data-status="complete"]', { hasText: `You said: ${text}` }).waitFor();
}

export const everythingStored = (page: Page) =>
  page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie]));
