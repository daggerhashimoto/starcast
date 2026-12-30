/** Reflow, keyboard navigation and accessible names across the six buyer and seller destinations. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import { offering } from "../support.js";
import { button, closeSettings, context, net, openSettings, origin, visitMain } from "./harness.js";

const screens = [
  { name: "Market", label: "Market", structure: /button "Edit tokens"/ },
  { name: "Points", label: "Points", structure: /region "Wallet lookup"[\s\S]*region "How points work"/ },
  { name: "Developers", label: "Developers", structure: /Local port/ },
  { name: "Sell", label: "Sell", structure: /group "Seller workspace"/ },
  { name: "Activity", label: "Activity · Requests", structure: /navigation "Activity sections"/ },
  { name: "Chat", label: "Chat", structure: /textbox "Message"/ },
];

async function bounds(page: Page, label: string) {
  const broken = await page.evaluate(() => {
    const failures: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(".topbar, main, .page-scroll, .page, .composer, .market-table, .activity-tabs, [popover]:popover-open")) {
      if (!el.clientWidth) continue;
      if (el.scrollWidth > el.clientWidth + 2) failures.push(`${el.className} has ${el.scrollWidth - el.clientWidth}px overflow`);
    }
    for (const el of document.querySelectorAll<HTMLElement>("button, a[href], input, select, summary, textarea")) {
      if (!el.offsetWidth || el.closest("pre, .table-frame, .sr-only") || el.classList.contains("skip-nav")) continue;
      const box = el.getBoundingClientRect();
      if (box.left < -2 || box.right > innerWidth + 2) failures.push(`${el.localName}.${el.className} off screen`);
    }
    return failures;
  });
  assert.deepEqual(broken, [], label);
}

for (const theme of ["dark", "light"]) test(`${theme} theme keeps every destination available at phone, zoom and wide sizes`, async () => {
  const seller = net.addSeller();
  const id = "Example/" + "R".repeat(112);
  seller.offered = { ...offering, service_id: id, supports_tools: true };
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin);
  await page.getByTitle("Choose model").getByText(id, { exact: true }).waitFor();
  if (theme === "light") {
    const settings = await openSettings(page);
    await settings.getByRole("switch", { name: "Light theme" }).press("Space");
    await closeSettings(page);
  }
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
  await button(page, "Skip to content").press("Enter");
  assert.ok(await page.getByRole("main").evaluate(el => document.activeElement === el));
  // At 200% page zoom a 1280 x 800 display has a 640 x 400 CSS viewport.
  for (const [width, height] of [[320, 640], [640, 400], [1440, 900]]) {
    await page.setViewportSize({ width, height });
    for (const { name, label, structure } of screens) {
      await visitMain(page, name, "keyboard");
      const main = page.getByRole("main", { name: label, exact: true });
      await main.waitFor();
      if (name === "Market") await button(main, `Details of ${id}`).waitFor();
      await page.evaluate(() => document.fonts.ready);
      assert.match(await main.ariaSnapshot(), structure, `${theme} · ${width} · ${name}`);
      await bounds(page, `${theme} · ${width} · ${name}`);
      if (process.env.STARCAST_WEB_PREVIEW && (width === 640 || width === 320)) {
        await page.screenshot({ path: `${process.env.STARCAST_WEB_PREVIEW}/${name}-${theme}-${width}.png` });
      }
    }
    const picker = page.getByTitle("Choose model");
    await picker.press("Enter");
    const menu = page.getByRole("dialog", { name: "Choose model" });
    await menu.waitFor();
    await bounds(page, `${theme} · ${width} · Picker`);
    // A pointer selection must survive focus leaving the search field, then accept Escape.
    await button(menu, "Speed").click();
    await menu.getByRole("button", { name: "Speed", pressed: true }).waitFor();
    assert.ok(await menu.evaluate(el => el.contains(document.activeElement)));
    await page.keyboard.press("Escape");
    assert.ok(await picker.evaluate(el => document.activeElement === el));
  }
  assert.deepEqual(net.writes, []);
  assert.deepEqual(seller.requests, []);
});
