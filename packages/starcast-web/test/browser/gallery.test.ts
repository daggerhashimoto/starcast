/** Exercise the production app with the same isolated directory, ledger and relay as the payment tests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import { marketLink, readRoute } from "../../src/lib/navigation.js";
import { MODEL, offering } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import { button, choice, context, misfits, net, openPage, origin, prepareClipboard, receiptsButton, say, startDemo, visitMain } from "./harness.js";

const nav = (page: Page) => page.getByRole("navigation", { name: "Main", exact: true });
const message = (page: Page) => page.getByLabel("Message", { exact: true });
const detailsButton = (page: Page) => button(page, "Seller & pricing");
const entry = (page: Page) => page.getByRole("group", { name: "Get started" });
const trigger = (page: Page, name: string) => button(nav(page), name + " shortcuts");
const card = (page: Page, name: string) => nav(page).getByRole("link", { name, exact: true });
const sheet = (page: Page) => nav(page).locator(".nav-sheet");

async function shortcut(page: Page, section: string, name: string) {
  await trigger(page, section).click();
  await card(page, name).click();
  await sheet(page).waitFor({ state: "detached" });
}

test("Chat keeps the composer, Sell and the first-send choice usable at phone and desktop sizes", async () => {
  const seller = net.addSeller();
  net.relay.isOn = true;
  const page = await openPage();
  await button(page, "Try free").waitFor();
  await detailsButton(page).waitFor();
  await page.evaluate(() => document.fonts.ready);
  const input = message(page);
  const composer = page.locator(".composer");
  const top = async () => (await composer.boundingBox())!.y;
  for (const [width, height] of [[1366, 768], [390, 844], [320, 568], [568, 320], [390, 414], [390, 320], [320, 320], [791, 320], [812, 481]]) {
    await page.setViewportSize({ width, height });
    await entry(page).getByRole("button", { name: "Chat", pressed: true }).waitFor();
    assert.doesNotMatch(await page.locator(".conversation").innerText(), /Quick chat example|[\d,]+ (?:input|output)|\d+\.\d+ test USDC/);
    assert.ok(await card(page, "Sell").isVisible());
    assert.ok(await button(entry(page), "Sell access").isVisible());
    const before = await top();
    const panel = (await entry(page).boundingBox())!;
    const header = (await page.locator(".topbar").boundingBox())!;
    assert.ok(panel.y >= header.height - 1 && panel.y + panel.height <= before + 1, `panel at ${width}×${height}`);
    await input.fill("My first message");
    await page.locator(".turn-prices").getByText(/^Est\. [\d.]+ USDC$/).waitFor();
    assert.ok(!await page.locator(".turn-reserve").isVisible());
    assert.ok(Math.abs(await top() - before) < 2, `draft at ${width}×${height}`);
    const summary = (await page.locator(".turn-cost summary").boundingBox())!;
    assert.ok(summary.y + summary.height <= height + 1);
    await input.press("Enter");
    await choice(page, "Demo wallet").waitFor();
    await page.locator(".turn-reserve").waitFor();
    assert.ok(Math.abs(await top() - before) < 2, `setup at ${width}×${height}`);
    for (const control of [choice(page, "Demo wallet"), choice(page, "Free"), button(page, "Connect Freighter"), button(page, "Edit message")]) {
      const box = (await control.boundingBox())!;
      assert.ok(box.y >= header.y + header.height - 1 && box.y + box.height <= before + 1,
        `wallet options at ${width}×${height}: ${JSON.stringify(box)}`);
    }
    await page.keyboard.press("Escape");
    await page.locator(".choices").waitFor({ state: "detached" });
    assert.equal(await input.inputValue(), "My first message");
    await input.fill("");
  }
  assert.deepEqual(net.writes, []);
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.relay.requests, []);
});

test("the home panel preserves the draft across Chat, API setup, selling and Points", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await detailsButton(page).waitFor();
  const draft = "Keep this here";
  const file = "unsent-draft.txt";
  await message(page).fill(draft);
  await page.getByLabel("Choose files to attach").setInputFiles({
    name: file, mimeType: "text/plain", buffer: Buffer.from("Draft attachment"),
  });
  const removeFile = button(page, "Remove " + file);
  await removeFile.waitFor();
  await button(entry(page), "Use the API").click();
  assert.equal(await message(page).count(), 0);
  await page.getByRole("combobox", { name: "Client" }).selectOption("anthropic");
  await page.getByRole("link", { name: "Open setup" }).click();
  await page.getByRole("button", { name: "Anthropic SDK", pressed: true }).waitFor();
  assert.equal(await page.getByLabel("Model", { exact: true }).inputValue(), MODEL);
  assert.equal(readRoute(new URL(page.url()).hash).client, "anthropic");
  await page.getByText("Token estimate", { exact: true }).waitFor();
  assert.ok(!decodeURIComponent(page.url()).includes(draft));
  assert.ok(!decodeURIComponent(page.url()).includes(file));
  assert.ok(!(await page.locator("main").innerText()).includes(file));
  await page.goBack();
  await entry(page).getByRole("button", { name: "Chat", pressed: true }).waitFor();
  assert.equal(await message(page).inputValue(), draft);
  await page.setViewportSize({ width: 320, height: 568 });
  await button(entry(page), "Sell access").click();
  assert.equal(await message(page).count(), 0);
  await page.getByRole("link", { name: "Manage a node" }).click();
  await page.getByRole("group", { name: "Seller workspace" })
    .getByRole("button", { name: "Manage a node", pressed: true }).waitFor();
  await page.goBack();
  await page.getByRole("link", { name: "How points work", exact: true }).click();
  await page.getByRole("heading", { name: "Seller reliability" }).waitFor();
  await page.goBack();
  await page.locator(".turn-prices").waitFor();
  assert.equal(await message(page).inputValue(), draft);
  await removeFile.waitFor();
  assert.deepEqual(net.writes, []);
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.relay.requests, []);
});

test("home panel shortcuts keep focus, the client and the draft when changing tasks", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await detailsButton(page).waitFor();
  await message(page).fill("Local draft");
  const chat = button(entry(page), "Chat"), api = button(entry(page), "Use the API");
  const client = page.getByRole("combobox", { name: "Client" });
  await chat.press("ArrowRight");
  assert.ok(await api.evaluate(el => el === document.activeElement));
  assert.deepEqual(await client.locator("option").allTextContents(), ["OpenAI SDK", "Anthropic SDK", "cURL"]);
  await client.selectOption("anthropic");
  await api.press("ArrowRight");
  const agents = button(entry(page), "Agent setup");
  assert.ok(await agents.evaluate(el => el === document.activeElement));
  assert.equal(await client.count(), 0);
  await agents.press("ArrowRight");
  const sell = button(entry(page), "Sell access");
  assert.ok(await sell.evaluate(el => el === document.activeElement));
  await sell.press("Escape");
  assert.ok(await chat.evaluate(el => el === document.activeElement));
  assert.equal(await message(page).inputValue(), "Local draft");
  for (const [width, height] of [[1440, 900], [375, 667], [568, 320], [320, 568]]) {
    await page.setViewportSize({ width, height });
    const before = (await entry(page).boundingBox())!;
    await api.click();
    assert.equal(await client.inputValue(), "anthropic");
    assert.ok(Math.abs(before.y - (await entry(page).boundingBox())!.y) < 3);
    await agents.click();
    assert.ok(Math.abs(before.y - (await entry(page).boundingBox())!.y) < 3);
    const panel = page.getByRole("region", { name: "Agent setup" });
    assert.deepEqual(await panel.getByRole("link").allTextContents(), ["Codex", "Claude Code", "Cursor"]);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.ok(await entry(page).locator("button").evaluateAll(list => list.every(el => el.scrollWidth <= el.clientWidth + 1)));
    await card(page, "Chat").click();
    await message(page).waitFor();
    await sell.click();
    assert.ok(Math.abs(before.y - (await entry(page).boundingBox())!.y) < 3);
    await chat.click();
    assert.equal(await message(page).inputValue(), "Local draft");
  }
  await api.click();
  await page.getByRole("link", { name: "Starcast home" }).click();
  assert.equal(await message(page).inputValue(), "Local draft");
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.writes, []);
});

test("Starcast home reopens the welcome screen without losing a saved chat or a draft", async () => {
  const seller = net.addSeller();
  net.relay.isOn = true;
  const page = await openPage();
  const home = page.getByRole("link", { name: "Starcast home" });
  await button(page, "Try free").click();
  await say(page, "A saved chat");
  await home.click();
  await page.locator('[data-role="assistant"]').waitFor();
  assert.equal(await entry(page).count(), 0);
  await card(page, "Chat").click();
  await page.reload();
  const greeting = page.getByRole("heading", { name: "Ask anything", exact: true });
  await greeting.waitFor();
  await message(page).fill("My unsent draft");
  await home.click();
  await entry(page).waitFor();
  assert.ok(readRoute(new URL(page.url()).hash).start);
  await message(page).press("Enter");
  await choice(page, "Demo wallet").waitFor();
  await page.keyboard.press("Escape");
  await button(entry(page), "Use the API").click();
  await card(page, "Chat").click();
  await greeting.waitFor();
  assert.equal(await message(page).inputValue(), "My unsent draft");
  await page.getByRole("list", { name: "Chats" }).getByText("A saved chat", { exact: true }).click();
  await page.locator('[data-role="assistant"]').waitFor();
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.writes, []);
  assert.equal(net.relay.requests.length, 1);
});

test("a connected wallet keeps the maximum and hold visible on the welcome screen", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await startDemo(page);
  await page.getByRole("heading", { name: "Ask anything", exact: true }).waitFor();
  await page.getByRole("link", { name: "Starcast home" }).click();
  await entry(page).waitFor();
  assert.equal(await receiptsButton(page).count(), 0);
  await message(page).fill("What is a ledger?");
  for (const [width, height] of [[1366, 768], [390, 844], [320, 568], [568, 320], [320, 375]]) {
    await page.setViewportSize({ width, height });
    await page.locator(".turn-max").waitFor();
    await page.locator(".turn-reserve").waitFor();
    assert.deepEqual(await misfits(page), [], `${width}×${height}`);
    const cost = (await page.locator(".turn-cost summary").boundingBox())!;
    assert.ok(cost.y + cost.height <= height + 1);
  }
  await button(entry(page), "Sell access").click();
  await card(page, "Chat").click();
  await receiptsButton(page).waitFor();
  assert.equal(await message(page).inputValue(), "What is a ledger?");
  assert.deepEqual(seller.requests, []);
});

test("the shared free limit removes first-send choices without disturbing paid drafts", async () => {
  const seller = net.addSeller();
  net.relay.isOn = true;
  const info = net.relay.info();
  info.free_tier.global_cap_reached = true;
  net.trouble = call => call === "/api/mpp/info" ? Response.json(info) : undefined;
  const page = await openPage();
  await shortcut(page, "Market", "Free models");
  await page.getByText("No free replies left today.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: /^Chat free with/ }).count(), 0);
  await card(page, "Chat").click();
  await detailsButton(page).waitFor();
  assert.equal(await button(page, "Try free").count(), 0);
  await message(page).fill("Keep this draft");
  await message(page).press("Enter");
  await choice(page, "Demo wallet").getByText("Set up & send").waitFor();
  assert.equal(await choice(page, "Free").count(), 0);
  await page.keyboard.press("Escape");
  assert.equal(await message(page).inputValue(), "Keep this draft");
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.relay.requests, []);
  assert.deepEqual(net.writes, []);
});

test("a shared limit reported by a quota blocks even a positive personal allowance", async () => {
  net.addSeller();
  net.relay.isOn = true;
  net.trouble = call => call === "/api/mpp/free/quota" ?
    Response.json({ mode: "guest", turns_remaining: 20, global_cap_reached: true }) : undefined;
  const page = await openPage();
  await button(page, "Try free").click();
  await page.getByRole("link", { name: /^No free replies left today/ }).waitFor();
  assert.equal(await page.getByText(/20\/25 free replies left/).count(), 0);
  await message(page).fill("Do not send");
  assert.ok(await button(page, "Send").isDisabled());
  assert.deepEqual(net.relay.requests, []);
});

test("the Gallery previews on hover, takes keyboard focus on request and never sends the draft", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await detailsButton(page).waitFor();
  const input = message(page);
  const draft = "Leave this message untouched";
  await input.fill(draft);
  const arrow = trigger(page, "Points");
  const panel = sheet(page);
  await card(page, "Points").hover();
  await panel.waitFor();
  assert.deepEqual(await panel.getByRole("link").evaluateAll(items => items.map(a => a.ariaLabel ?? a.textContent)),
    ["Top buyers", "Top sellers", "Wallet lookup", "How points work", "Weekly results", "Points overview"]);
  await card(page, "Weekly results").hover();
  assert.equal(await arrow.getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Escape");
  await panel.waitFor({ state: "detached" });
  assert.ok(await arrow.evaluate(el => el === document.activeElement));
  await arrow.press("Enter");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Top buyers");
  // Safari's default keyboard mode uses Option-Tab to include links.
  await page.keyboard.press(process.env.STARCAST_TEST_BROWSER === "webkit" ? "Alt+Tab" : "Tab");
  assert.ok(await card(page, "Top sellers").evaluate(el => el === document.activeElement));
  await page.keyboard.press("ArrowRight");
  assert.ok(await card(page, "Wallet lookup").evaluate(el => el === document.activeElement));
  await page.keyboard.press("ArrowLeft");
  assert.ok(await card(page, "Top sellers").evaluate(el => el === document.activeElement));
  await page.keyboard.press("Escape");
  await arrow.click();
  await panel.waitFor();
  await arrow.click();
  await panel.waitFor({ state: "detached" });
  const send = (await button(page, "Send").boundingBox())!;
  await arrow.click();
  await panel.waitFor();
  await page.mouse.click(send.x + send.width / 2, send.y + send.height / 2);
  await panel.waitFor({ state: "detached" });
  assert.equal(await page.getByRole("group", { name: "How to start" }).count(), 0);
  await arrow.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/#points?section=rankings&role=seller");
  await page.getByRole("table", { name: "Leaderboard" }).getByTitle(TOP_SELLER).waitFor();
  await page.goBack();
  await input.waitFor();
  assert.equal(await input.inputValue(), draft);
  assert.deepEqual(net.writes, []);
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.relay.requests, []);
});

test("Escape closes one layer at a time and returns from every first-send control to the draft", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await detailsButton(page).waitFor();
  const input = message(page);
  await input.fill("Still deciding");
  for (const target of [button(page, "Connect Freighter"), button(page, "Edit message"), input]) {
    await input.press("Enter");
    await choice(page, "Demo wallet").waitFor();
    await target.press("Escape");
    await page.locator(".choices").waitFor({ state: "detached" });
    assert.ok(await input.evaluate(el => el === document.activeElement));
  }
  await input.press("Enter");
  await page.getByTitle("Choose model").click();
  const picker = page.getByRole("dialog", { name: "Choose model" });
  await picker.waitFor();
  await page.keyboard.press("Escape");
  await picker.waitFor({ state: "detached" });
  assert.ok(await choice(page, "Demo wallet").isVisible());
  await button(page, "Edit message").click();
  assert.equal(await input.inputValue(), "Still deciding");
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.writes, []);
});

test("agent guides are first-class destinations and leave the draft in Chat", async () => {
  net.addSeller();
  await prepareClipboard();
  const page = await openPage();
  await message(page).fill("Keep this draft on the device");
  for (const [name, id] of [["Codex", "codex"], ["Claude Code", "claude-code"], ["Cursor", "cursor"]] as const) {
    await button(entry(page), "Agent setup").click();
    const panel = page.getByRole("region", { name: "Agent setup" });
    assert.equal(await panel.getByRole("combobox").count(), 0);
    if (id === "codex") {
      await button(panel, "Copy setup prompt").click();
      const prompt = await page.evaluate(() => navigator.clipboard.readText());
      assert.match(prompt, /https:\/\/app\.0ai\.run\/#developers\?client=codex/);
      assert.doesNotMatch(prompt, /Keep this draft/);
    }
    await panel.getByRole("link", { name, exact: true }).press("Enter");
    await page.getByRole("button", { name, exact: true, pressed: true }).waitFor();
    assert.equal(new URL(page.url()).hash, "#developers?client=" + id);
    await page.goBack();
    await message(page).waitFor();
    assert.equal(await message(page).inputValue(), "Keep this draft on the device");
  }
  assert.deepEqual(net.writes, []);
});

test("old Points links, public weeks, lookup, audit and browser history agree", async () => {
  const page = await context.newPage();
  const requests: string[] = [];
  page.on("request", request => {
    if (request.url().includes("/v1/accounts/")) requests.push(request.url());
  });
  await page.goto(origin + "/#activity/points?epoch=2026-W51&role=seller");
  const board = page.getByRole("table", { name: "Leaderboard" });
  const week = page.getByLabel("Week", { exact: true });
  await board.getByTitle(TOP_SELLER).waitFor();
  assert.equal(await card(page, "Points").getAttribute("aria-current"), "page");
  assert.equal(await week.inputValue(), "2026-W51");
  await button(page, "Buyers").click();
  await board.getByTitle(TOP_BUYER).waitFor();
  assert.equal(await week.inputValue(), "2026-W51");
  assert.equal(await page.getByRole("navigation", { name: "Points sections" }).count(), 0);
  await page.getByRole("heading", { name: "How points work" }).waitFor();
  await shortcut(page, "Points", "Wallet lookup");
  const field = page.getByRole("searchbox", { name: "Stellar address" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Stellar address");
  await field.fill("G-not-a-wallet");
  await page.getByText(/Enter a public Stellar account/).waitFor();
  assert.deepEqual(requests, []);
  await field.fill(TOP_BUYER);
  await page.getByRole("list", { name: "Weekly scores and eligibility" }).waitFor();
  assert.equal(requests.length, 1);
  assert.ok(!page.url().includes(TOP_BUYER));
  await shortcut(page, "Points", "Weekly results");
  await page.getByText("Final audit", { exact: true }).waitFor();
  assert.ok(page.url().endsWith("#points?section=audit&role=buyer&epoch=2026-W51"));
  await page.goBack();
  await field.waitFor();
  assert.equal(await field.inputValue(), TOP_BUYER);
  await page.reload();
  await field.waitFor();
  assert.equal(await field.inputValue(), "");
  assert.equal(requests.length, 1);
  await visitMain(page, "Points");
  await page.waitForURL("**/#points");
  // The same buyer can appear in both weeks on the unified page.
  await page.waitForFunction(() => document.querySelector<HTMLSelectElement>('[aria-label="Week"]')?.value === "2026-W52");
  await board.getByTitle(TOP_BUYER).waitFor();
  assert.equal(await week.inputValue(), "2026-W52");
  assert.deepEqual(net.writes, []);
});

test("Points shortcuts jump again after scrolling away or closing the audit", async () => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 740 });
  await page.goto(origin + "/#points?section=audit");
  const audit = page.getByRole("button", { name: "Copy audit link" });
  await audit.waitFor();
  await page.locator("#points-audit").click();
  assert.equal(await audit.isVisible(), false);
  await shortcut(page, "Points", "Weekly results");
  await audit.waitFor();
  await shortcut(page, "Points", "Wallet lookup");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Stellar address");
  await page.locator(".points-page").evaluate(el => el.parentElement!.scrollTop = 0);
  await shortcut(page, "Points", "Wallet lookup");
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Stellar address");
  const box = (await page.getByRole("searchbox", { name: "Stellar address" }).boundingBox())!;
  assert.ok(box.y >= 0 && box.y + box.height <= 740);
  assert.deepEqual(net.writes, []);
});

test("Compare models opens Market and the Market label returns to the saved comparison", async () => {
  const seller = net.addSeller();
  net.addSeller().offered = { ...offering, service_id: "Larger/Model", supports_tools: true, context_length: 128_000 };
  const page = await openPage();
  await detailsButton(page).waitFor();
  await visitMain(page, "Market");
  await button(page, "Edit tokens").click();
  const input = page.getByLabel("Total input", { exact: true });
  await input.fill("16000");
  await page.getByLabel("Expected output", { exact: true }).fill("4000");
  await button(page, "Sort & filter").click();
  await button(page, "Tools").click();
  const search = page.getByRole("searchbox", { name: "Search models, sellers or GPUs" });
  await search.fill("Larger");
  await visitMain(page, "Chat");
  await detailsButton(page).click();
  const model = page.getByRole("dialog", { name: "Model details" });
  await model.locator(".rates").waitFor();
  assert.equal(await model.locator(".offer-price").count(), 0);
  await page.keyboard.press("Escape");
  await page.getByRole("link", { name: "Compare models" }).click();
  await button(page, "Edit tokens").waitFor();
  assert.equal(await input.inputValue(), "1000");
  assert.equal(new URL(page.url()).hash, "#market?section=all");
  assert.equal(await search.inputValue(), "");
  await button(page, "Details of " + MODEL).waitFor();
  assert.equal(await page.locator(".market-table tbody tr").count(), 2);
  assert.ok(!page.url().includes("Larger"));
  await page.goBack();
  await detailsButton(page).waitFor();
  await visitMain(page, "Market");
  await page.locator(".token-counts").getByText(/16,000 in/).waitFor();
  assert.equal(await input.inputValue(), "16000");
  assert.equal(await search.inputValue(), "Larger");
  await page.getByRole("button", { name: "Tools", pressed: true }).waitFor();
  await visitMain(page, "Chat");
  await button(entry(page), "Sell access").click();
  await page.getByRole("link", { name: "Create an offer" }).click();
  await page.getByRole("group", { name: "Seller workspace" }).waitFor();
  await page.goBack();
  await detailsButton(page).waitFor();
  assert.deepEqual(net.writes, []);
  assert.deepEqual(seller.requests, []);
});

test("a public shortcut leaves the expanded Market list and reading position intact", async () => {
  for (let i = 0; i < 52; i++) {
    net.addSeller().offered = { ...offering, service_id: "Example/Model-" + i };
  }
  const page = await openPage();
  await visitMain(page, "Market");
  const market = page.locator(".page-scroll:has(.models-page)");
  const rows = market.locator(".market-table tbody tr");
  await button(market, "Show 2 more").click();
  await rows.nth(51).waitFor();
  await rows.last().scrollIntoViewIfNeeded();
  const top = await market.evaluate(el => el.scrollTop);
  assert.ok(top > 0);
  await shortcut(page, "Market", "Saved models");
  await page.getByRole("button", { name: "Saved (0)", pressed: true }).waitFor();
  await visitMain(page, "Market");
  await rows.nth(51).waitFor();
  assert.ok(Math.abs(await market.evaluate(el => el.scrollTop) - top) < 2);
  assert.deepEqual(net.writes, []);
});

test("Developer shortcuts preserve the selected seller and unsaved limits", async () => {
  const seller = net.addSeller();
  const selection = { model: MODEL, seller: seller.signer.publicKeyHex, outputLimit: 750 };
  const page = await context.newPage();
  await page.goto(origin + "/" + marketLink(selection, "developers"));
  const cap = page.getByLabel("Max per request");
  await cap.fill("0.005");
  await shortcut(page, "Developers", "Tool keys");
  await page.getByRole("button", { name: "Tool keys", pressed: true }).waitFor();
  const route = readRoute(new URL(page.url()).hash);
  assert.equal(route.model, MODEL);
  assert.equal(route.seller, selection.seller);
  assert.equal(route.outputLimit, 750);
  assert.equal(await cap.inputValue(), "0.005");
  assert.ok(!page.url().includes("0.005"));
  await page.goto(origin + "/#developers?limit=0");
  await page.getByRole("link", { name: "Start over" }).waitFor();
  assert.equal(await cap.count(), 0);
  assert.deepEqual(net.writes, []);
});

test("shortcuts lead to real Market, Developers, Activity and Sell workspaces", async () => {
  net.addSeller();
  net.relay.isOn = true;
  const page = await openPage();
  await button(page, "Try free").waitFor();
  const selected = (name: string) => page.getByRole("button", { name, exact: true, pressed: true }).waitFor();
  await trigger(page, "Market").click();
  assert.deepEqual(await sheet(page).getByRole("link").evaluateAll(links => links.map(link =>
    link.getAttribute("aria-label") ?? link.textContent)), ["Estimate cost", "Free models", "Saved models", "All models"]);
  await page.keyboard.press("Escape");
  for (const [target, name] of [["Free models", "Free"], ["Saved models", "Saved (0)"],
    ["All models", "All"]] as const) {
    await shortcut(page, "Market", target);
    await selected(name);
  }
  await shortcut(page, "Market", "Estimate cost");
  await page.waitForURL("**/#buy");
  await page.locator(".market-quote").waitFor();
  for (const name of ["Local setup", "Tool keys", "Gateway", "Diagnostics"]) {
    await shortcut(page, "Developers", name);
    await selected(name === "Diagnostics" ? "Diagnose" : name);
  }
  await page.reload();
  await selected("Diagnose");
  for (const name of ["Requests", "Channels", "Payouts", "Network"]) {
    await shortcut(page, "Activity", name);
    await page.getByRole("navigation", { name: "Activity sections" }).locator("a[aria-current=page]").filter({ hasText: name }).waitFor();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await shortcut(page, "More", "Manage a node");
  await selected("Manage a node");
  await button(page, "Check listing").click();
  await page.getByRole("region", { name: "Check your node" }).waitFor();
  await page.goBack();
  await selected("Manage a node");
  await visitMain(page, "Sell");
  await selected("Create an offer");
  assert.deepEqual(net.writes, []);
  assert.deepEqual(net.relay.requests, []);
});

test("Chat keeps the composer in place through loading, empty supply and failed refreshes", async () => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 320, height: 568 });
  let resume = () => {};
  const held = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/v1/offerings*", async route => { await held; await route.fallback(); });
  await page.clock.install();
  await page.goto(origin);
  const top = async () => (await page.locator(".composer").boundingBox())!.y;
  await page.getByText("Checking models…", { exact: true }).waitFor();
  await page.evaluate(() => document.fonts.ready);
  const loading = await top();
  resume();
  await page.getByText("No matching models", { exact: true }).waitFor();
  assert.ok(Math.abs(await top() - loading) < 2);
  await page.getByRole("link", { name: "Compare models" }).waitFor();
  assert.equal(await button(page, "Try free").count(), 0);
  net.addSeller();
  await page.clock.fastForward(61_000);
  await detailsButton(page).waitFor();
  assert.ok(Math.abs(await top() - loading) < 2);
  net.trouble = call => call === "/v1/offerings" ? Response.json({}) : undefined;
  await page.clock.fastForward(61_000);
  await page.getByText("Couldn’t refresh models.").waitFor();
  assert.equal(await page.locator(".intro-recipient, .draft-cost").count(), 0);
  assert.ok(Math.abs(await top() - loading) < 2);
  net.trouble = () => undefined;
  await button(page, "Retry").click();
  await detailsButton(page).waitFor();
  assert.deepEqual(net.writes, []);
});

test("a short context can still quote a real draft without advertising the larger sample", async () => {
  const seller = net.addSeller();
  seller.offered = { ...offering, max_output_tokens: 400, context_length: 1_200 };
  const page = await openPage();
  await detailsButton(page).waitFor();
  await message(page).fill("Hello");
  await page.locator(".turn-prices").waitFor();
  const summary = page.locator(".turn-cost summary");
  await summary.click();
  assert.equal(await page.getByRole("spinbutton", { name: "Output limit" }).inputValue(), "400");
  await summary.click();
  await message(page).press("Enter");
  await choice(page, "Demo wallet").getByText("Set up & send").waitFor();
  await button(page, "Edit message").click();
  assert.equal(await message(page).inputValue(), "Hello");
  assert.deepEqual(seller.requests, []);
  assert.deepEqual(net.writes, []);
});

test("expiry withdraws the rates between directory reads", async () => {
  const seller = net.addSeller();
  const now = Date.now();
  seller.now = () => now - 285_000;
  const page = await context.newPage();
  await page.clock.install({ time: now });
  await page.goto(origin);
  await detailsButton(page).click();
  const details = page.getByRole("dialog", { name: "Model details" });
  await details.locator(".rates").waitFor();
  await page.clock.fastForward(16_000);
  await details.getByText(/This offer expired/).waitFor();
  assert.equal(await details.locator(".offer-price, .rates").count(), 0);
  await page.keyboard.press("Escape");
  await page.getByText("No matching models", { exact: true }).waitFor();
  assert.equal(await detailsButton(page).count(), 0);
  await page.getByRole("link", { name: "Compare models" }).click();
  await page.getByRole("heading", { name: "Market", exact: true }).waitFor();
  assert.equal(await page.locator(".market-table").count(), 0);
  assert.deepEqual(net.writes, []);
});

test("rankings can fail independently of the audit and the wallet", async () => {
  net.trouble = call => call.endsWith("/leaderboard") ? Response.json({}) : undefined;
  const page = await context.newPage();
  await page.goto(origin + "/#points");
  await page.getByText("Leaderboard unavailable.").waitFor();
  await page.getByRole("region", { name: "Weekly summary" }).getByText("45", { exact: true }).waitFor();
  await page.getByLabel("Stellar address", { exact: true }).fill(TOP_BUYER);
  await page.getByRole("list", { name: "Weekly scores and eligibility" }).waitFor();
  await shortcut(page, "Points", "Weekly results");
  await page.getByRole("progressbar", { name: "Week progress" }).waitFor();
  await shortcut(page, "Points", "How points work");
  await page.getByRole("heading", { name: "Seller reliability" }).waitFor();
  await shortcut(page, "Points", "Wallet lookup");
  assert.equal(await page.getByLabel("Stellar address", { exact: true }).inputValue(), TOP_BUYER);
  assert.ok(!page.url().includes(TOP_BUYER));
  assert.deepEqual(net.writes, []);
});
