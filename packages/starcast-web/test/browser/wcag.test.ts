/** Check rendered semantics and contrast. This does not replace testing with a screen reader. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import type { Page } from "playwright";
import { MODEL } from "../support.js";
import { button, closeSettings, context, net, openSettings, origin, say, sellerDetails, startDemo, visitMain } from "./harness.js";

// Only synthetic accounts in this file. The engine never ships in the client bundle.
const script = createRequire(import.meta.url).resolve("axe-core/axe.min.js");
declare const axe: typeof import("axe-core");

async function check(page: Page, screen: string) {
  const result = await page.evaluate(async () => {
    await document.fonts.ready;
    const { violations, passes, incomplete } = await axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"] },
      resultTypes: ["violations", "incomplete"],
    });
    return {
      checked: passes.length,
      violations: violations.flatMap(rule => rule.nodes.map(node => ({
        rule: rule.id, target: node.target, reason: node.failureSummary,
      }))),
      manual: incomplete.map(rule => rule.id),
    };
  });
  assert.ok(result.checked > 0, screen);
  assert.deepEqual(result.violations, [], screen + " " + JSON.stringify(result.violations));
  return result.manual;
}

for (const theme of ["dark", "light"]) test(`${theme} · market, setup, billing and exit accessibility`, async t => {
  net.relay.isOn = true;
  const seller = net.addSeller();
  const second = net.addSeller();
  second.offered = { ...seller.offered, pricing_nusd: { ...seller.offered.pricing_nusd, output: 450 } };
  const page = await context.newPage();
  const wide = { width: 1280, height: 850 };
  const manual = new Set<string>();
  async function inspect(name: string) {
    for (const rule of await check(page, name)) manual.add(rule);
  }
  await page.addInitScript({ path: script });
  await page.setViewportSize(wide);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin + "/buy");
  await page.locator(".market-table tbody tr").first().waitFor();
  if (theme === "light") {
    const settings = await openSettings(page);
    await settings.getByRole("switch", { name: "Light theme" }).press("Space");
    await closeSettings(page);
  }
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
  await inspect("First visit");
  const visit = async (name: string) => {
    await visitMain(page, name);
    await page.getByRole("main", { name: name === "Activity" ? "Activity · Requests" : name, exact: true }).waitFor();
  };
  for (const name of ["Chat", "Points", "Developers", "Sell", "Market"]) {
    await visit(name);
    await inspect(name);
  }
  assert.deepEqual(net.writes, []);
  await page.setViewportSize({ width: 320, height: 640 });
  await button(page, "Sort & filter").click();
  await page.locator(".token-summary").click();
  await inspect("Custom estimate and filters");
  await page.locator(".token-summary").click();
  await button(page, "Sort & filter").click();
  await page.getByText("Compare speed and price", { exact: true }).click();
  await page.getByRole("region", { name: "Speed against price" }).waitFor();
  await inspect("Compact market");
  await button(page, "Details of " + MODEL).click();
  const open = sellerDetails(page, seller.signer.stellarAddress);
  await open.waitFor();
  await inspect("Offers");
  await open.click();
  await page.getByRole("dialog", { name: "Model details" }).waitFor();
  await inspect("Seller terms");
  await button(page, "Chat with this seller").click();
  await page.setViewportSize(wide);
  await startDemo(page);
  await say(page, "local accessibility test");
  await inspect("Paid reply");
  await visit("Activity");
  const bill = page.getByRole("list", { name: "Request history" }).getByRole("button");
  await bill.waitFor();
  await page.getByText("Spending and token usage", { exact: true }).click();
  await page.getByRole("list", { name: "Bill groups" }).waitFor();
  await inspect("Usage");
  await bill.click();
  await page.getByRole("dialog", { name: "Request details" }).getByText("Open", { exact: true }).waitFor();
  await inspect("Receipt and channel");
  t.diagnostic("Manual review · " + [...manual].join(", "));
});
