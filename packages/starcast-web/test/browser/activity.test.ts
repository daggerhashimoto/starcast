import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import type { Page } from "playwright";
import { MODEL, type TestSeller } from "../support.js";
import { config } from "../testnet.js";
import {
  button, everythingStored, field, forgive, net, openPage, receipts, receiptsButton, say, sellerDetails,
  startDemo, visitMain, walletButton,
} from "./harness.js";

const link = (page: Page, name: string) => page.getByRole("navigation", {
  name: ["Chat", "Market", "Points", "Activity"].includes(name) ? "Main" : "Activity sections", exact: true,
}).getByRole("link", { name, exact: true });
const rows = (page: Page) => page.getByRole("list", { name: "Request history" }).getByRole("button");
const shot = async (page: Page, label: string) => {
  if (process.env.STARCAST_WEB_PREVIEW) await page.screenshot({ path: `${process.env.STARCAST_WEB_PREVIEW}/${label}.png` });
};
async function start(page: Page, seller: TestSeller) {
  await link(page, "Market").click();
  await button(page, "Details of " + MODEL).click();
  await sellerDetails(page, seller.signer.stellarAddress).click();
  await button(page, "Chat with this seller").click();
  await page.getByLabel("Message", { exact: true }).waitFor();
}
const inspect = async (page: Page, id: string) => {
  await button(page, "Inspect channel " + id).click();
  const view = page.getByRole("dialog", { name: "Channel", exact: true });
  await view.getByRole("list", { name: "Channel events" }).waitFor();
  return view;
};

test("an empty device offers first steps, public lookups and recovery from an unavailable index without signing", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await visitMain(page, "Activity");
  await page.getByRole("heading", { name: "No requests on this device" }).waitFor();
  assert.equal(await page.getByRole("group", { name: "Request filters" }).count(), 0);
  assert.equal(await button(page, "Export metadata").count(), 0);
  assert.equal(await page.getByRole("link", { name: "Start a chat" }).getAttribute("href"), "#chat");
  assert.equal(await page.getByRole("link", { name: "Connect a tool" }).getAttribute("href"), "#developers");
  await link(page, "Channels").press("Enter");
  await button(page, "Connect wallet").press("Enter");
  await button(page.getByRole("dialog", { name: "Wallet", exact: true }), "Close drawer").click();
  await link(page, "Payouts").click();
  const address = page.getByLabel("Payout address");
  await address.fill("invalid");
  assert.equal(await address.getAttribute("aria-invalid"), "true");
  assert.equal(await button(page, "View payouts").isDisabled(), true);
  await address.fill(seller.signer.stellarAddress);
  await address.press("Enter");
  await page.getByRole("heading", { name: "No channels found for this account" }).waitFor();
  await address.clear();
  await page.getByRole("heading", { name: "No channels found for this account" }).waitFor({ state: "detached" });
  await link(page, "Points").click();
  const lookup = page.getByRole("region", { name: "Wallet lookup" });
  await lookup.getByRole("searchbox").fill("invalid");
  await lookup.getByText(/Enter a public Stellar account/).waitFor();
  assert.equal(await button(lookup, "Look up").isDisabled(), true);
  net.trouble = call => call === "/v1/activity" ? Response.json({}) : undefined;
  await visitMain(page, "Network");
  await page.getByText("Network totals unavailable").waitFor();
  net.trouble = () => undefined;
  await button(page, "Refresh totals").press("Enter");
  await page.getByRole("row", { name: /Unclassified/ }).waitFor();
  assert.deepEqual(net.writes, []);
});

test("Network shows ledger activity, preserves the last good snapshot and refreshes without losing expansion", async () => {
  const now = Math.floor(Date.now() / 1000);
  const reply = {
    network: "stellar-testnet", contract: config.channelsContract, stale: false, history_complete: true,
    indexed_through_unix: now, participants_with_checked_settlement: 0, participants_on_multiple_utc_days: 0,
    cohorts: ["directory_probe", "testnet_demo", "external_pilot", "unclassified"].map(source => ({
      source, channels: source === "unclassified" ? 7 : 0, settled_channels: 0, sellers: 0, settled_stroops: "0",
      attempts: source === "unclassified" ? null : 0, successful_requests: source === "unclassified" ? null : 0, unmatched_records: 0,
    })),
    recent_events: Array.from({ length: 7 }, (_, i) => ({
      type: "channel_opened", event_id: String((20 - i) * 2 ** 32) + "-1", ledger: 20 - i, ledger_closed_at_unix: now - i,
      tx_hash: "ab".repeat(32), amount_stroops: "120000",
    })),
  };
  net.trouble = call => call === "/v1/activity" ? Response.json(reply) : undefined;
  const page = await openPage();
  await visitMain(page, "Activity");
  await visitMain(page, "Network");
  const feed = page.getByRole("region", { name: "Recent activity" });
  await feed.getByText("Channel opened").first().waitFor();
  assert.equal(await feed.getByRole("listitem").count(), 6);
  assert.match(await feed.getByRole("listitem").first().innerText(), /0\.012 USDC/);
  await button(feed, "Show all 7").press("Enter");
  assert.equal(await feed.getByRole("listitem").count(), 7);
  net.trouble = call => call === "/v1/activity" ? Response.json({}) : undefined;
  await button(page, "Refresh totals").click();
  await page.getByText(/Couldn’t refresh activity/).waitFor();
  assert.equal(await feed.getByRole("listitem").count(), 7);
  net.trouble = call => call === "/v1/activity" ? Response.json(reply) : undefined;
  await button(page, "Refresh totals").click();
  await page.getByText(/Couldn’t refresh activity/).waitFor({ state: "detached" });
  await button(feed, "Show fewer").click();
  for (const width of [1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    assert.ok(await feed.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  }
  await page.getByText("How to read this feed", { exact: true }).click();
  await page.getByText(/Only settled payments count/).waitFor();
  assert.equal(await page.getByRole("region", { name: "Activity by source" }).count(), 0);
  reply.cohorts[0]!.attempts = 1;
  await button(page, "Refresh totals").click();
  await page.getByText("Activity by source", { exact: true }).waitFor();
  await page.getByRole("row", { name: /Unclassified/ }).waitFor();
  assert.deepEqual(net.writes, []);
});

test("older public indexes show weekly Points counts, retain missing values and link to the selected audit", async () => {
  net.trouble = call => call === "/v1/activity" ? new Response("{}", { status: 404 }) : undefined;
  const page = await openPage();
  await page.setViewportSize({ width: 320, height: 740 });
  await visitMain(page, "Activity");
  await visitMain(page, "Network");
  const counts = page.getByRole("table", { name: "Weekly Points counts" });
  await counts.waitFor();
  assert.deepEqual(await counts.getByRole("row").nth(1).getByRole("cell").allInnerTexts(), ["24", "4", "2"]);
  assert.deepEqual(await counts.getByRole("row").last().getByRole("cell").allInnerTexts(), ["—", "—", "—"]);
  assert.ok(await counts.evaluate(el => el.scrollWidth <= el.parentElement!.clientWidth + 1));
  assert.equal(await page.getByText("USDC paid").count(), 0);
  assert.ok(await counts.locator("thead th").evaluateAll(headers => headers.every(header => {
    const text = document.createRange();
    text.selectNodeContents(header);
    return text.getClientRects().length === 1;
  })));
  const prior = counts.getByTitle("2026-W51");
  assert.match(await prior.innerText(), /Dec.+2026/);
  await prior.press("Enter");
  await page.getByText("Final audit").waitFor();
  assert.equal(await page.getByLabel("Week", { exact: true }).inputValue(), "2026-W51");
  await visitMain(page, "Network");
  await counts.waitFor();
  net.trouble = () => undefined;
  await button(page, "Refresh totals").click();
  await page.getByRole("row", { name: /Unclassified/ }).waitFor();
  assert.equal(await counts.count(), 0);
  assert.deepEqual(net.writes, []);
  forgive(/status of 404 .*\/v1\/activity/);
});

test("a free request stays distinct in saved activity without a provider placeholder or encryption badge", async () => {
  net.addSeller();
  net.relay.isOn = true;
  const page = await openPage();
  await button(page, "Try free").click();
  await say(page, "An example");
  await visitMain(page, "Activity");
  await rows(page).first().waitFor();
  await page.reload();
  const row = rows(page).first();
  await row.getByText("Free chat", { exact: true }).waitFor();
  assert.doesNotMatch(await row.innerText(), /encrypt|can read/i);
  await row.click();
  const drawer = page.getByRole("dialog", { name: "Request details" });
  await drawer.getByText("Free", { exact: true }).waitFor();
  assert.doesNotMatch(await drawer.innerText(), /encrypt|can read|provider|undeclared/i);
  assert.deepEqual(net.writes, []);
});
test("saved requests carry independent signed evidence, can open the precise chat turn and export safe filtered metadata", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await startDemo(page);
  await visitMain(page, "Activity");
  await page.getByText("Receipt privacy and storage").click();
  await page.getByRole("switch", { name: "Keep signed receipts" }).click();
  await link(page, "Chat").click();
  const first = await say(page, "first private marker");
  const target = await first.getAttribute("data-turn");
  await say(page, "second private marker");
  await button(page, "New chat").first().click();
  await say(page, "unrelated chat marker");
  await visitMain(page, "Activity");
  await rows(page).nth(2).waitFor();
  await page.reload();
  await rows(page).nth(2).waitFor();
  assert.equal(await rows(page).count(), 3);
  const id = [...net.ledger.events.keys()][0]!;
  assert.equal(net.ledger.events.size, 1);
  await page.getByLabel("Search requests").fill(seller.signer.stellarAddress);
  await button(page, "Filters").click();
  await page.getByLabel("Client", { exact: true }).selectOption("codex");
  await page.getByText("No matching requests.").waitFor();
  await page.getByLabel("Client", { exact: true }).selectOption("web");
  await page.getByLabel("Source", { exact: true }).selectOption("chat");
  await page.getByLabel("To UTC").fill("2000-01-01");
  await page.getByText("No matching requests.").waitFor();
  await button(page, "Reset filters").click();
  await rows(page).nth(2).waitFor();
  await shot(page, "requests");
  const [file] = await Promise.all([page.waitForEvent("download"), button(page, "Export metadata").click()]);
  const text = await readFile(await file.path(), "utf8");
  assert.equal(JSON.parse(text).requests.length, 3);
  assert.doesNotMatch(text, /private|marker|sig|hash|authorization|channel_id|request_id|[a-f0-9]{64}/);
  await page.getByText("Export fields and CSV", { exact: true }).click();
  await page.getByLabel("From UTC").fill("2000-01-01");
  const [csv] = await Promise.all([page.waitForEvent("download"), button(page, "Download CSV").click()]);
  const sheet = await readFile(await csv.path(), "utf8");
  assert.equal(sheet.trim().split("\r\n").length, 4);
  assert.doesNotMatch(sheet, /private|marker|sig|hash|authorization|channel_id|request_id|[a-f0-9]{64}/);
  assert.doesNotMatch(await everythingStored(page), /private marker|turnNusd|receipt_hash|response_hash/);
  await rows(page).nth(2).click();
  const drawer = page.getByRole("dialog", { name: "Request details" });
  await drawer.getByText("Verified", { exact: true }).waitFor();
  await drawer.getByText("Encrypted", { exact: true }).waitFor();
  assert.doesNotMatch(await drawer.innerText(), /can read|processing undeclared/i);
  assert.equal(await field(drawer, "Sequence").textContent(), "1");
  await shot(page, "receipt");
  await drawer.getByText("Token breakdown", { exact: true }).click();
  assert.ok(Number(await field(drawer, "Input tokens").textContent()) > 0);
  await drawer.getByText("Receipt hashes", { exact: true }).click();
  await button(drawer, "Copy receipt hash").waitFor();
  await drawer.getByText("Request timeline", { exact: true }).click();
  assert.deepEqual(await drawer.getByRole("list", { name: "Local request events" }).locator("strong").allTextContents(),
    ["Submitted", "Receiving", "Bill checked", "Authorized"]);
  await drawer.getByText("Preview support report", { exact: true }).click();
  const [report] = await Promise.all([page.waitForEvent("download"), button(drawer, "Download support report").click()]);
  const json = await readFile(await report.path(), "utf8");
  assert.equal(await drawer.locator(".request-trace pre").textContent(), json);
  assert.equal(JSON.parse(json).events.length, 4);
  assert.doesNotMatch(json, /private|marker|request_id|channel|hash|signature|authorization|[a-f0-9]{64}/);
  assert.ok(!json.includes(MODEL));
  await button(drawer, "Open this reply").click();
  await page.locator("[data-turn]:focus").waitFor();
  assert.equal(await page.locator("[data-turn]:focus").getAttribute("data-turn"), target);
  await visitMain(page, "Activity");
  await link(page, "Channels").click();
  const channel = await inspect(page, id);
  await button(channel, "Pay and close").click();
  await button(channel, "Confirm payment").click();
  await channel.getByText("Seller collected payment", { exact: true }).waitFor();
  await channel.getByText(/Only the channel total rounds up/).waitFor();
  await button(channel, "Close drawer").click();
  await link(page, "Requests").click();
  await rows(page).nth(2).click();
  await drawer.getByText(/The seller collected payment using a later receipt/).waitFor();
  await drawer.getByText(/Check the channel to see if the seller collected it/).waitFor();
  assert.doesNotMatch(await drawer.innerText(), /still has to settle/);
  await button(drawer, "Close drawer").click();
  await rows(page).first().click();
  await drawer.getByText(/payment matches this final receipt/).waitFor();
  await button(drawer, "Close drawer").click();
  await page.getByText("Receipt privacy and storage").click();
  await page.getByRole("switch", { name: "Keep signed receipts" }).click();
  await button(page, "Remove signatures").click();
  await rows(page).first().click();
  await drawer.getByText("Summary only", { exact: true }).waitFor();
  await button(drawer, "Close drawer").click();
  await button(page, "Clear request activity").click();
  await button(page, "Erase request records").click();
  await page.getByText("No requests on this device").waitFor();
  await page.getByText(/Chat summaries without activity records/).waitFor();
});

test("local billing alerts opt in, collapse duplicate settlement failures and lead directly to recovery", async () => {
  net.addSeller();
  const page = await openPage();
  await startDemo(page);
  await visitMain(page, "Activity");
  await page.getByText("Receipt privacy and storage").click();
  const consent = page.getByRole("switch", { name: "Show billing alerts" });
  assert.equal(await consent.getAttribute("aria-checked"), "false");
  await consent.click();
  await link(page, "Chat").click();
  await say(page, "private request");
  const id = [...net.ledger.events.keys()][0]!;
  await receiptsButton(page).click();
  const drawer = receipts(page);
  for (const code of ["unknown_channel", "seller_offline"]) {
    net.trouble = call => call.endsWith("/close") ?
      Response.json({ error: { code, message: "private failure detail", retryable: false } }, { status: 404 }) : undefined;
    await button(drawer, "Pay sellers and close channels").click();
    await drawer.getByText(code === "seller_offline" ? /The seller did not answer/ : /couldn’t find this channel/).waitFor();
  }
  net.trouble = () => undefined;
  await button(drawer, "Close drawer").click();
  await visitMain(page, "Activity");
  const review = page.getByRole("region", { name: "Billing alerts" });
  await review.getByText("Needs review (1)").waitFor();
  assert.doesNotMatch(await review.innerText(), /private|failure detail/);
  await review.getByText(/Check payment/).click();
  const channel = page.getByRole("dialog", { name: "Channel", exact: true });
  await button(channel, "Pay and close").click();
  await button(channel, "Confirm payment").click();
  await channel.getByText("Seller collected payment", { exact: true }).waitFor();
  await button(channel, "Close drawer").click();
  await review.waitFor({ state: "detached" });
  assert.equal(net.ledger.getChannel(id)!.status, "closed");
  forgive(/status of 404 .*\/close\)/);
});

test("spend and cache groups keep a single seller's receipts, date range and export together", async () => {
  const first = net.addSeller();
  const second = net.addSeller();
  const page = await openPage();
  await start(page, first);
  await startDemo(page);
  await say(page, "one");
  await start(page, second);
  await say(page, "two words");
  await say(page, "three words here");
  await visitMain(page, "Activity");
  await rows(page).nth(2).waitFor();
  const end = new Date();
  await page.clock.setFixedTime(end);
  const explorer = page.locator(".bill-usage");
  const groups = explorer.getByRole("list", { name: "Bill groups" });
  const summary = explorer.getByText("Spending and token usage", { exact: true });
  await button(page, "Last 7 days (UTC)").click();
  assert.equal(await button(page, "Last 7 days (UTC)").getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByLabel("To UTC").inputValue(), end.toISOString().slice(0, 10));
  await summary.press("Enter");
  await groups.getByText(MODEL, { exact: true }).waitFor();
  assert.equal(await field(explorer, "Total input").textContent(), "6");
  assert.equal(await field(explorer, "Total output").textContent(), "12");
  assert.equal(await field(explorer, "Cache reads").textContent(), "0 · 0%");
  await button(explorer, "Client").press("Space");
  await groups.getByText("Web", { exact: true }).waitFor();
  await button(explorer, "UTC day").click();
  await groups.getByText(/^\d{4}-\d{2}-\d{2}$/).first().waitFor();
  await button(explorer, "Seller").click();
  await groups.getByRole("button").nth(1).waitFor();
  assert.equal(await groups.getByRole("button").count(), 2);
  assert.ok((await groups.getByRole("button").first().textContent())!.includes(second.signer.stellarAddress));
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    assert.deepEqual(await page.locator(".page-scroll:visible, .activity-toolbar, .bill-usage, .usage-rows button").evaluateAll(
      items => items.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className)), []);
  }
  await groups.getByRole("button").first().press("Enter");
  assert.equal(await rows(page).count(), 2);
  assert.ok(await page.getByRole("group", { name: "Request filters" }).evaluate(el => el === document.activeElement));
  await page.locator(".bill-filter").getByText(new RegExp(second.signer.stellarAddress)).waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), button(page, "Export metadata").click()]);
  const json = await readFile(await download.path(), "utf8");
  const charges: { date: string; turn_nusd: string; usage: { input_tokens: number } }[] = JSON.parse(json).requests;
  assert.deepEqual(charges.map(r => r.usage.input_tokens).sort(), [2, 3]);
  await page.getByText("Export fields and CSV", { exact: true }).click();
  const [file] = await Promise.all([page.waitForEvent("download"), button(page, "Download CSV").click()]);
  const csv = await readFile(await file.path(), "utf8");
  const lines = csv.trim().split("\r\n").slice(1).map(row => row.split(","));
  assert.deepEqual(lines.map(row => [row[0], row[8], Number(row[9])]),
    charges.map(r => [r.date, r.turn_nusd, r.usage.input_tokens]));
  for (const text of [json, csv]) {
    assert.ok(!text.includes(second.signer.stellarAddress) && !text.includes(second.signer.publicKeyHex));
  }
  await rows(page).first().click();
  await button(page.getByRole("dialog", { name: "Request details" }), "Close drawer").click();
  await button(page, "Clear group").click();
  assert.equal(await rows(page).count(), 3);
  assert.equal(await button(page, "Last 7 days (UTC)").getAttribute("aria-pressed"), "true");
  await button(page, "All dates").click();
  assert.equal(await page.getByLabel("From UTC").inputValue(), "");
  assert.equal(first.requests.filter(r => r.op === "infer").length, 1);
  assert.equal(second.requests.filter(r => r.op === "infer").length, 2);
});

test("two sellers stay independent through settlement, seller loss, RPC failure, reload and timeout refund", async () => {
  const first = net.addSeller();
  const second = net.addSeller();
  const page = await openPage();
  await start(page, first);
  await startDemo(page);
  await say(page, "first job");
  await start(page, second);
  await say(page, "another job");
  const [a, b] = [...net.ledger.events.keys()];
  assert.ok(a && b);
  const buyer = net.ledger.getChannel(a)!.buyer;
  assert.equal(net.ledger.getBuyer(buyer)!.activeChannels, 2);
  await visitMain(page, "Activity");
  await link(page, "Channels").click();
  await button(page, "Inspect channel " + b).waitFor();
  await shot(page, "channels");
  await page.getByText("Recover by channel ID", { exact: true }).click();
  const recovery = page.getByLabel("Channel ID", { exact: true });
  await recovery.fill("bad ID");
  assert.equal(await button(page, "Check channel").isDisabled(), true);
  await recovery.fill(b.toUpperCase());
  await recovery.press("Enter");
  const recovered = page.getByRole("dialog", { name: "Channel", exact: true });
  await recovered.getByTitle(b, { exact: true }).waitFor();
  await recovered.getByText("Ledger timing", { exact: true }).click();
  await recovered.getByText("Expires at ledger", { exact: true }).waitFor();
  await button(recovered, "Close drawer").click();
  const drawer = await inspect(page, a);
  await button(drawer, "Pay and close").click();
  await button(drawer, "Confirm payment").click();
  await drawer.getByText("Seller collected payment", { exact: true }).waitFor();
  assert.equal(net.ledger.getChannel(b)!.status, "active");
  assert.equal(net.ledger.getBuyer(buyer)!.activeChannels, 1);
  await button(drawer, "Close drawer").click();
  net.sellers.splice(1);
  net.ledger.stale = true;
  await page.reload();
  await page.getByText(/This history is out of date/).waitFor();
  net.trouble = call => call === "get_channel" ? Response.json({ jsonrpc: "2.0", error: { code: -1, message: "rpc unavailable" } }) : undefined;
  await inspect(page, b);
  await drawer.getByText(/Can’t reach Stellar/).waitFor();
  assert.equal(await button(drawer, "Request closure").count(), 0);
  net.trouble = () => undefined;
  await button(drawer, "Refresh").click();
  await button(drawer, "Request closure").click();
  await button(drawer, "Confirm close request").click();
  await drawer.getByText(/Close requested. Check again at ledger/).waitFor();
  assert.equal(net.ledger.getChannel(b)!.status, "close_requested");
  const unlock = net.ledger.getChannel(b)!.closeRequestedLedger! + 180;
  await shot(page, "waiting");
  await page.reload();
  await inspect(page, b);
  assert.equal(await button(drawer, "Claim refund").count(), 0);
  net.ledger.sequence = unlock;
  net.ledger.stale = false;
  await button(drawer, "Refresh").click();
  await button(drawer, "Claim refund").click();
  await button(drawer, "Confirm refund").click();
  await drawer.getByText(/Refund confirmed\./).waitFor();
  assert.equal(net.ledger.getBuyer(buyer)!.activeChannels, 0);
  assert.equal(net.ledger.getBuyer(buyer)!.lockedStroops, 0n);
  assert.equal(net.ledger.payouts.get(second.signer.stellarAddress), 0n);
  assert.ok(net.ledger.payouts.get(first.signer.stellarAddress)! > 0n);
  await button(drawer, "Close drawer").click();
  await page.getByText("Deposits, withdrawals and approvals").click();
  await page.getByText("Deposit", { exact: true }).waitFor();
  await link(page, "Payouts").click();
  await page.getByLabel("Payout address").fill(first.signer.stellarAddress);
  await button(page, "View payouts").click();
  await page.getByText(/1 confirmed payment across 1 channel shown here/).waitFor();
  await visitMain(page, "Network");
  await page.getByRole("row", { name: /Unclassified/ }).getByText("—", { exact: true }).first().waitFor();
  assert.ok((await walletButton(page).innerText()).includes("USDC"));
});

test("activity sections stay usable on a narrow phone with a keyboard", async () => {
  net.addSeller();
  const page = await openPage();
  await startDemo(page);
  await say(page, "fit these actions");
  await visitMain(page, "Activity");
  await rows(page).first().waitFor();
  const filters = page.getByRole("group", { name: "Request filters" });
  const toggle = filters.getByRole("button", { name: /^Filters/ });
  const source = filters.getByLabel("Source", { exact: true });
  for (const width of [1440, 941]) {
    await page.setViewportSize({ width, height: 800 });
    assert.equal(await source.isVisible(), false);
    assert.equal(await toggle.getAttribute("aria-expanded"), "false");
    await toggle.press("Space");
    assert.equal(await toggle.getAttribute("aria-expanded"), "true");
    const tops = await filters.locator(".request-options > :visible").evaluateAll(elements => elements.map(el => el.getBoundingClientRect().top));
    assert.equal(tops.length, 4);
    assert.equal(new Set(tops).size, 1, "Keep both date fields in the desktop filter row");
    await toggle.press("Space");
    const row = await rows(page).first().boundingBox();
    const usage = await page.getByText("Spending and token usage", { exact: true }).boundingBox();
    assert.ok(row && usage && row.y + row.height <= 600 && row.y < usage.y, "Show requests before optional analysis");
  }
  await page.setViewportSize({ width: 320, height: 740 });
  assert.equal(await source.isVisible(), false);
  const receipt = rows(page).first();
  assert.ok(await receipt.locator(".forward").isVisible());
  assert.ok(await receipt.locator(".request-charge").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await toggle.press("Enter");
  await source.selectOption("relay");
  await page.getByText("No matching requests.").waitFor();
  await toggle.press("Space");
  assert.equal(await source.isVisible(), false);
  assert.equal(await toggle.innerText(), "Filters (1)");
  await button(page, "Reset filters").press("Enter");
  await rows(page).first().waitFor();
  const tabs = page.getByRole("navigation", { name: "Activity sections" });
  const tabTop = (await tabs.boundingBox())!.y;
  for (const section of ["Requests", "Channels", "Payouts", "Network"]) {
    await link(page, section).first().press("Enter");
    await tabs.locator("[aria-current]").filter({ hasText: section }).waitFor();
    assert.equal((await tabs.boundingBox())!.y, tabTop, "The activity links stay in place between sections");
    const overflow = await page.locator(".page-scroll:visible, .page:visible, .activity-tabs, .activity-filters").evaluateAll(
      list => list.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
    assert.deepEqual(overflow, []);
    await shot(page, "phone-" + section);
  }
  const table = page.getByRole("region", { name: "Activity by source" });
  await table.waitFor();
  const last = await table.getByRole("row").last().boundingBox();
  assert.ok(last && last.y + last.height < 740, "Compare all sources in one phone viewport");
  assert.deepEqual(await table.getByRole("columnheader").allInnerTexts(), ["Source", "Attempts", "USDC paid"]);
  await button(page, "All metrics").press("Enter");
  assert.equal(await table.getByRole("columnheader").count(), 8);
  assert.equal(await button(page, "Fewer metrics").getAttribute("aria-expanded"), "true");
  await button(page, "Fewer metrics").press("Space");
  assert.equal(await table.getByRole("columnheader").count(), 3);
  await page.setViewportSize({ width: 1024, height: 768 });
  assert.equal(await table.getByRole("columnheader").count(), 8);
  assert.equal(await button(page, "All metrics").count(), 0);
});
