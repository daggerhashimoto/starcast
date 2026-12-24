import { after, before } from "node:test";
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright";
import { launchTestServer } from "./gateway.mjs";

export const engine = process.env.STARCAST_BROWSER === "webkit" ? webkit : chromium;
export let server, browser;
before(async () => {
  server = await launchTestServer();
  browser = await engine.launch();
});
after(async () => {
  await browser?.close();
  await server?.close();
});

export const button = (scope, name) => scope.getByRole("button", { name, exact: true });
export const input = (p) => p.getByRole("textbox", { name: "Message Qwen3" });
export const dialog = (p) => p.getByRole("dialog");
export const capture = async (page, name) => {
  if (!process.env.STARCAST_CAPTURE_DIR) return;
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({
    path:
      process.env.STARCAST_CAPTURE_DIR +
      "/crisp-" +
      name +
      "-" +
      page.viewportSize().width +
      ".png",
  });
};
/**
 * Opens the app at `path`. That can be a function, which prepares the server or the browser context
 * before the page loads.
 */
export async function visitUrl(t, path, width = 1440, height = 900) {
  server.reset();
  const context = await browser.newContext({
    viewport: { width, height },
    deviceScaleFactor: process.env.STARCAST_CAPTURE_DIR ? 2 : 1,
    isMobile: width < 760,
    hasTouch: width < 760,
    reducedMotion: "reduce",
    permissions: engine === chromium ? ["clipboard-read", "clipboard-write"] : [],
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [],
    external = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (e) => {
    if (e.type() === "error" && !e.text().includes("Failed to load resource"))
      errors.push(e.text().slice(0, 200));
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === server.origin) return route.continue();
    external.push(url.origin);
    return route.abort();
  });
  t.after(async () => {
    if (!t.passed)
      console.log("Last screen:", (await page.locator("body").innerText()).slice(-880), errors);
    await context.close();
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
  });
  await page.goto(server.origin + (typeof path === "function" ? await path(context) : path));
  await page.getByRole("textbox", { name: /^Message / }).waitFor();
  return page;
}
/** `setup` prepares the server or the browser context, and may return other query parameters. */
export async function visit(t, width, height, setup) {
  const page = await visitUrl(
    t,
    async (context) =>
      `/?${(await setup?.(context)) ?? "worker=" + encodeURIComponent(server.origin)}`,
    width,
    height,
  );
  await input(page).waitFor();
  await page.getByTitle(/USDC \/ token/).waitFor();
  return page;
}
// When testing movement, avoid aiming at a control while the preceding
// sheet is still sliding underneath the pointer.
export async function waitForSheetMotion(page) {
  await dialog(page).evaluate(async (el) => {
    await Promise.allSettled(el.getAnimations().map((animation) => animation.finished));
    // WebKit can still hit the backdrop until the final sheet position has painted.
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
}
export async function approve(page) {
  await dialog(page)
    .getByRole("button", { name: /^Lock .* USDC & send$/ })
    .click();
}
export async function send(page, prompt) {
  const first = await page.locator(".sc-home").isVisible();
  await input(page).fill(prompt);
  await input(page).press("Enter");
  if (first) await approve(page);
}
export async function received(page, turn = 1) {
  await page
    .locator(".sc-receipt")
    .nth(turn - 1)
    .waitFor();
  await page.locator('.sc-live[aria-busy="false"]').waitFor();
  await page
    .locator(".sc-prose")
    .nth(turn - 1)
    .waitFor();
}
export async function fits(page) {
  const overflow = await page.evaluate(() =>
    [
      ...document.querySelectorAll(
        ".sc-header,.sc-live,.sc-chat-bar,.sc-thread,.sc-entry-tools,.sc-options,.sc-deposit,.sc-deposit>span,.sc-user,.sc-prose,.sc-chat-foot,.sc-terms,.sc-sheet-body,.sc-sheet-inner,.sc-cli code,.sc-trace,.sc-report-grid,.sc-model-choices button,.sc-rates,.sc-rate-details,.sc-rate-unit",
      ),
    ]
      .filter((el) => el.scrollWidth > el.clientWidth + 2)
      .map((el) => el.className),
  );
  assert.deepEqual(overflow, []);
}
