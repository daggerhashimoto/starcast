/** Real signed manifests, UI and metering against isolated sellers. Only the local FakeTestnet answers requests. */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import { RELAY_MODEL } from "../relay.js";
import { MODEL, offering } from "../support.js";
import { button, context, net, openPage, origin, say, sellerDetails, startDemo } from "./harness.js";

const BIG = "qwen/qwen4-35b-a3b";
function fixtures() {
  const small = net.addSeller();
  small.offered = { ...offering, context_length: 16_384, supports_tools: true, supports_reasoning: false };
  const large = net.addSeller();
  large.offered = { ...offering, service_id: BIG, aliases: [], protocols: ["openai-chat", "openai-responses", "anthropic-messages"],
    context_length: 262_144, max_output_tokens: 16_384, supports_tools: true, supports_reasoning: true,
    verification_tier: "tee_e2ee", tee_attestation_url: "https://example.org/evidence",
    pricing_nusd: { ...offering.pricing_nusd, cache_read: 5, output: 450 } };
  return { small, large };
}

const rows = (page: Page) => page.locator(".market-table tbody tr");
const message = (page: Page) => page.getByLabel("Message", { exact: true });
const market = (page: Page) => page.getByRole("link", { name: "Market", exact: true });
const shot = async (page: Page, name: string) => {
  if (process.env.STARCAST_WEB_PREVIEW) await page.screenshot({ path: `${process.env.STARCAST_WEB_PREVIEW}/${name}.png` });
};
const inBounds = async (page: Page) => {
  const overflow = await page.locator(".topbar, .page-scroll:visible, .page:visible, .market-table:visible, dialog[open]").evaluateAll(
    nodes => nodes.filter(node => node.scrollWidth > node.clientWidth + 1).map(node => [node.className, node.clientWidth, node.scrollWidth]));
  assert.deepEqual(overflow, []);
};

async function editTokens(page: Page, input: number, output: number, cached = 0) {
  const toggle = page.locator(".token-summary");
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click();
  await page.getByLabel("Total input", { exact: true }).fill(String(input));
  await page.getByLabel("Expected output", { exact: true }).fill(String(output));
  await page.getByLabel("Cache reads", { exact: true }).fill(String(cached));
}

test("Market checks legacy counts before grouping or filtering and warns on real omissions", async () => {
  const listings = [net.addSeller(), net.addSeller()].map(seller => {
    const manifest = seller.manifest();
    return { seller_id: manifest.seller_ed25519_pk, manifest, offering: manifest.offerings[0] };
  });
  let returned = listings;
  net.trouble = call => call === "/v1/offerings" ? Response.json({
    generated_at_unix: Math.floor(Date.now() / 1000), offerings: returned,
  }) : undefined;
  const page = await openPage();
  await market(page).click();
  const coverage = page.locator(".market-summary .coverage");
  const refresh = button(page.locator(".market-bar"), "Refresh");
  await page.getByText("1 model · 2 sellers", { exact: true }).waitFor();
  assert.equal(await coverage.count(), 0);
  const search = page.getByLabel("Search models, sellers or GPUs");
  await search.fill("no such model");
  assert.equal(await rows(page).count(), 0);
  assert.equal(await coverage.count(), 0);
  await search.fill("");

  returned = listings.slice(0, 1);
  await refresh.click();
  await coverage.getByText("Loaded 1 of 2 offers.", { exact: true }).waitFor();
  returned = [...listings, listings[0]!];
  await refresh.click();
  await coverage.getByText("Some offers may be missing.", { exact: true }).waitFor();
  returned = listings;
  await refresh.click();
  await page.locator(".market-bar button[aria-label='Refresh']:enabled").waitFor();
  assert.equal(await coverage.count(), 0);
  assert.deepEqual(net.writes, []);
});

test("All combines sellers and free models with shared sorting, search and bookmarks", async () => {
  fixtures();
  net.relay.isOn = true;
  const page = await openPage();
  await market(page).click();
  const table = page.getByRole("table", { name: "Models" });
  const free = table.locator(".free-row");
  const search = page.getByRole("searchbox", { name: "Search models, sellers or GPUs" });
  await rows(page).nth(3).waitFor();
  assert.equal(await free.count(), 2);
  await page.getByRole("button", { name: "All", pressed: true, exact: true }).waitFor();
  await free.first().getByText("25 free replies a day").waitFor();
  await button(page, "Save " + RELAY_MODEL).click();
  await button(page, "Save " + MODEL).click();
  await button(page, "Saved (2)").click();
  assert.equal(await rows(page).count(), 2);
  assert.equal(await free.count(), 1);
  await button(page, "All").click();
  await button(table, "Est. cost").click();
  assert.match(await rows(page).first().innerText(), /Free/);
  await button(table, "Context").click();
  assert.match(await rows(page).first().innerText(), /qwen4/);
  assert.match(await rows(page).nth(1).innerText(), /GLM/);
  await search.fill("glm");
  await button(page, "Paid").click();
  assert.equal(await rows(page).count(), 0);
  await button(page, "Free").click();
  assert.equal(await search.inputValue(), "glm");
  assert.equal(await free.count(), 1);
  await button(page, "All").click();
  assert.equal(await rows(page).count(), 1);
  await search.fill("");
  await button(page, "Sort & filter").click();
  await button(page, "Tools").click();
  assert.equal(await rows(page).count(), 3);
  assert.equal(await free.count(), 1);
  for (const width of [320, 390, 768, 1050, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await inBounds(page);
  }
  await page.reload();
  await button(page, "Saved (2)").click();
  await rows(page).nth(1).waitFor();
  assert.equal(await free.count(), 1);
  assert.deepEqual(net.relay.requests, []);
  assert.deepEqual(net.writes, []);
});

test("a free shortcut can be narrowed, expanded and revisited without losing the query", async () => {
  fixtures();
  net.relay.isOn = true;
  const page = await openPage();
  await page.goto(origin + "/#market?section=free");
  const search = page.getByRole("searchbox", { name: "Search models, sellers or GPUs" });
  await search.fill("glm");
  await button(page, "All").click();
  await page.waitForURL("**/#market?section=all");
  assert.equal(await search.inputValue(), "glm");
  await button(page, "Paid").click();
  await page.waitForURL("**/#market?section=paid");
  await page.goBack();
  await page.getByRole("button", { name: "All", pressed: true, exact: true }).waitFor();
  assert.equal(await search.inputValue(), "glm");
  await button(page, "Chat free with " + RELAY_MODEL).waitFor();
  assert.equal(await button(page, "Details of " + MODEL).count(), 0);
});

test("the price, fit, cold cost, excluded reasons, chart and action always use the same filters", async () => {
  fixtures();
  net.relay.isOn = true;
  const page = await openPage();
  await market(page).click();
  await button(page, "Paid").click();
  await rows(page).nth(1).waitFor();
  assert.match(await rows(page).first().innerText(), /0\.0002000/);
  await shot(page, "market");
  await editTokens(page, 16000, 4000);
  assert.equal(await rows(page).count(), 1);
  assert.ok((await rows(page).first().innerText()).includes(BIG));
  await editTokens(page, 100000, 15000, 70000);
  assert.match(await rows(page).first().innerText(), /0\.0095000[\s\S]*0\.0147500/);
  await page.getByLabel("Cache writes").fill("30001");
  assert.equal(await rows(page).count(), 0);
  await page.getByText(/together exceed/).waitFor();
  await page.getByLabel("Cache writes").fill("0");
  await editTokens(page, 1000, 500);
  await button(page, "Sort & filter").click();
  await button(page, "Reasoning").click();
  assert.equal(await rows(page).count(), 1);
  assert.ok(!(await rows(page).first().innerText()).includes(MODEL));
  await button(page, "Verified hardware").click();
  await page.getByText(/Starcast can’t verify sellers’ hardware/).waitFor();
  assert.equal(await rows(page).count(), 0);
  assert.equal(await page.locator(".plot").count(), 0);
  await page.getByText("Why we left out 2 offers").click();
  await page.getByText(/Hardware verification is unavailable/).first().waitFor();
  await button(page, "Free").click();
  assert.equal(await rows(page).count(), 0);
  assert.equal(await page.locator(".workload").count(), 0);
  const free = page.locator(".market-bar");
  await page.getByText("No free models match.", { exact: false }).waitFor();
  assert.doesNotMatch(await free.innerText(), /encrypt|can read/i);
});

test("long model IDs keep their revision and never make two offers look alike", async () => {
  const prefix = "example-research/instruct-";
  const revision = "-int8-r2026-12";
  const unique = "Example/" + "R".repeat(95) + revision;
  const similar = ["alpha", "bravo"].map(name => prefix + name + revision);
  for (const id of [unique, ...similar]) {
    net.addSeller().offered = { ...offering, service_id: id, aliases: [] };
  }
  const page = await context.newPage();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(origin + "/buy");
  const open = button(page, `Details of ${unique}`);
  await open.waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.match(await open.innerText(), /^Example\/R+….*r2026-12$/);
  assert.equal(await open.getAttribute("title"), unique);
  assert.ok((await open.boundingBox())!.height < 90);
  for (const id of similar) assert.equal(await button(page, `Details of ${id}`).innerText(), id);
  await inBounds(page);
  await open.click();
  await page.getByRole("heading", { name: unique, exact: true }).waitFor();
  await inBounds(page);
  assert.deepEqual(net.writes, []);
});

test("the expanded price chart keeps tied sellers selectable and nearby prices readable", async () => {
  const { small, large } = fixtures();
  const tied = net.addSeller();
  tied.offered = { ...small.offered };
  const page = await openPage();
  await market(page).click();
  await page.getByText("Compare speed and price", { exact: true }).click();
  const plot = page.getByRole("region", { name: "Speed against price" });
  const labels = plot.locator(".plot-label");
  const marks = plot.locator(".plot-mark");
  const drawer = page.getByRole("dialog", { name: "Model details" });
  const verifyLayout = async () => {
    for (const width of [320, 390, 900, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await inBounds(page);
      const overlap = await plot.evaluate(el => {
        const boxes = [...el.querySelectorAll("button")].map(node => node.getBoundingClientRect());
        const area = el.getBoundingClientRect();
        return boxes.some((a, i) => a.width < 24 || a.height < 24 || a.left < area.left - 1 || a.right > area.right + 1 ||
          boxes.slice(i + 1).some(b => a.left < b.right - 1 && a.right > b.left + 1 && a.top < b.bottom - 1 && a.bottom > b.top + 1));
      });
      assert.equal(overlap, false, String(width));
    }
  };
  await labels.nth(2).waitFor();
  assert.equal(await marks.count(), 2);
  await verifyLayout();
  await plot.getByRole("button", { name: /Compare 2 offers/ }).click();
  assert.ok(await labels.first().evaluate(row => document.activeElement === row));
  const choose = async (address: string) => {
    await plot.locator(`.plot-label[aria-description^="${address}"]`).press("Enter");
    await drawer.locator(".model-actions").getByTitle(address, { exact: true }).waitFor();
    await button(drawer, "Close drawer").click();
  };
  await choose(tied.signer.stellarAddress);
  await choose(small.signer.stellarAddress);
  large.offered = { ...large.offered, pricing_nusd: { ...large.offered.pricing_nusd, output: small.offered.pricing_nusd.output + 1 } };
  await button(page, "Refresh").click();
  await plot.locator("button.plot-mark").first().waitFor({ state: "detached" });
  assert.equal(await marks.count(), 2);
  assert.equal(await labels.count(), 3);
  await verifyLayout();
  await choose(large.signer.stellarAddress);
  assert.deepEqual(net.writes, []);
});

test("Chat shows base rates and Market compares the same sellers for a task", async () => {
  const cheaper = net.addSeller();
  const other = net.addSeller();
  cheaper.offered = { ...offering, hardware_hint: { gpu: "NVIDIA A100", vram_gb: 80, quantization: "fp8" } };
  other.offered = { ...cheaper.offered, pricing_nusd: { ...offering.pricing_nusd, input: 900, output: 10 } };
  const page = await openPage();
  await page.setViewportSize({ width: 320, height: 700 });
  await page.getByTitle("Choose model").click();
  const menu = page.getByRole("dialog", { name: "Choose model" });
  const choices = menu.locator(".sc-pick");
  await choices.nth(1).waitFor();
  await menu.getByText("Base rates per 1M tokens", { exact: true }).waitFor();
  await choices.first().getByTitle(other.signer.stellarAddress).waitFor();
  await choices.first().getByText("$0.01 out", { exact: true }).waitFor();
  await choices.first().getByText("$0.90 in", { exact: true }).waitFor();
  await choices.last().getByTitle(cheaper.signer.stellarAddress).waitFor();
  await choices.last().getByText("$0.24 out", { exact: true }).waitFor();
  await choices.last().getByText("$0.08 in", { exact: true }).waitFor();
  assert.ok(await menu.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot(page, "picker-320");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const sellers = palette.getByRole("group", { name: "Switch model" });
  await sellers.getByTitle(cheaper.signer.stellarAddress).waitFor();
  await sellers.getByTitle(other.signer.stellarAddress).waitFor();
  assert.ok(await palette.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await shot(page, "palette-320");
  await palette.getByRole("combobox").fill(other.signer.stellarAddress);
  assert.equal(await sellers.getByRole("option").count(), 1);
  await page.keyboard.press("Enter");
  await page.locator(".composer-foot").getByTitle(other.signer.stellarAddress).waitFor();
  assert.doesNotMatch(await page.locator(".conversation").innerText(), /0\.000905/);
  await page.getByRole("link", { name: "Compare models" }).click();
  const current = page.locator(".selected-offer");
  await current.waitFor();
  assert.equal(await current.getAttribute("title"), other.signer.stellarAddress);
  assert.match(await current.innerText(), /0\.0009050 test USDC/);
  assert.match(await rows(page).first().innerText(), /0\.0002000/);
  await current.click();
  const drawer = page.getByRole("dialog", { name: "Model details" });
  await drawer.locator(".model-actions").getByTitle(other.signer.stellarAddress).waitFor();
  await drawer.getByText("0.0009050 test USDC").waitFor();
  assert.deepEqual([cheaper.requests, other.requests], [[], []]);
});

test("two sellers share one model, deep link, focus return and explicit pinned choice", async () => {
  const { small } = fixtures();
  const other = net.addSeller();
  other.offered = { ...small.offered, pricing_nusd: { ...offering.pricing_nusd, output: 400 } };
  const page = await openPage();
  await market(page).click();
  await page.getByLabel("Search models, sellers or GPUs").fill("Qwen3");
  await page.getByText("1 model · 2 sellers", { exact: true }).waitFor();
  assert.equal(await rows(page).count(), 1);
  await button(page, `Details of ${MODEL}`).press("Enter");
  await page.getByRole("table", { name: "Offers" }).waitFor();
  assert.equal(await rows(page).count(), 2);
  await page.getByText(/Some sellers share equipment or an owner/).waitFor();
  assert.ok(page.url().includes("Qwen%2FQwen3-8B"));
  await shot(page, "model");
  await button(page, "Save model").click();
  await page.goBack();
  await page.getByRole("table", { name: "Models" }).waitFor();
  assert.equal(await page.getByLabel("Search models, sellers or GPUs").inputValue(), "Qwen3");
  assert.equal(await button(page, `Details of ${MODEL}`).evaluate(e => e === document.activeElement), true);
  await page.goForward();
  await page.reload();
  await page.getByRole("heading", { name: MODEL }).waitFor();
  await button(page, "Remove from saved").waitFor();
  const detail = sellerDetails(page, other.signer.stellarAddress);
  assert.equal(await detail.getAttribute("aria-description"), other.signer.stellarAddress);
  await detail.click();
  await page.getByRole("dialog", { name: "Model details" }).waitFor();
  await shot(page, "offer");
  await button(page, "Chat with this seller").click();
  await message(page).waitFor();
  await startDemo(page);
  await message(page).fill("private request");
  await page.locator(".turn-cost").getByText("Hold up to 0.0500000 USDC").waitFor();
  await shot(page, "draft");
  await say(page, "private request");
  assert.equal(other.requests.filter(req => req.op === "infer").length, 1);
  assert.equal(small.requests.length, 0);
});

test("a reopened chat retains the workload limit, refuses lost requirements and reviews repricing without another send", async () => {
  const { small, large } = fixtures();
  const page = await openPage();
  await market(page).click();
  await button(page, "Sort & filter").click();
  await button(page, "Reasoning").click();
  await page.locator(".token-summary").click();
  await page.getByLabel("Output limit", { exact: true }).fill("820");
  await rows(page).getByRole("button", { name: /^Chat with qwen/ }).click();
  await page.locator(".recipient").getByText("Filters · Reasoning").waitFor();
  assert.equal(await page.getByRole("link", { name: "Compare models" }).getAttribute("href"), "#market?require=Reasoning");
  await page.keyboard.press("Control+k");
  await page.getByRole("combobox", { name: "Search commands" }).fill(large.signer.stellarAddress);
  await page.keyboard.press("Enter");
  await page.getByRole("dialog", { name: "Command palette" }).waitFor({ state: "hidden" });
  await page.locator(".recipient").getByText("Filters · Reasoning").waitFor();
  await startDemo(page);
  const name = "Only with reasoning";
  await say(page, name);
  const count = () => large.requests.filter(r => r.op === "infer").length;
  assert.equal(count(), 1);
  await page.waitForFunction(() => Object.values(localStorage).some(v => v.startsWith("enc.chat.")));
  large.offered = { ...large.offered, supports_reasoning: false };
  await page.reload();
  await button(page, name).click();
  await page.getByText(/doesn’t match your filters/).waitFor();
  await message(page).fill("Keep this draft");
  assert.equal(await button(page, "Send").isDisabled(), true);
  assert.equal(await button(page, "Accept new terms").count(), 0);
  await message(page).press("Enter");
  assert.equal(await message(page).inputValue(), "Keep this draft");
  large.offered = { ...large.offered, supports_reasoning: true, pricing_nusd: { ...large.offered.pricing_nusd, output: 495 } };
  await button(page, "Refresh offers").click();
  await button(page, "Accept new terms").click();
  await page.locator(".turn-cost summary").click();
  assert.equal(await page.locator(".turn-cost").getByLabel("Output limit").inputValue(), "820");
  assert.equal(await message(page).inputValue(), "Keep this draft");
  assert.equal(count(), 1);
  assert.equal(small.requests.length, 0);
});

test("the first task price fits a phone and the compact editor preserves custom counts across reflow", async () => {
  const { small, large } = fixtures();
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/#market");
  const firstPrice = rows(page).first().locator(".task-price");
  await firstPrice.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const summary = page.locator(".token-summary");
  const cap = page.getByLabel("Output limit", { exact: true });
  assert.equal((await summary.innerText()).trim(), "Edit tokens");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(await cap.isVisible(), false);
    const price = await firstPrice.boundingBox();
    assert.ok(price && price.y + price.height <= 844, JSON.stringify(price));
    await shot(page, `price-${width}`);
    await inBounds(page);
  }
  await page.getByRole("button", { name: /^Sort & filter/ }).click();
  await button(page, "Verified hardware").click();
  await page.getByText(/Starcast can’t verify sellers’ hardware/).waitFor();
  await button(page, "Free").click();
  await page.getByRole("button", { name: "Sort & filter", exact: true }).waitFor();
  await button(page, "Paid").click();
  await page.getByText(/Starcast can’t verify sellers’ hardware/).waitFor();
  await button(page, "Verified hardware").click();
  await page.getByRole("button", { name: /^Sort & filter/ }).click();
  assert.equal(await page.getByRole("combobox", { name: "Workload" }).count(), 0);
  await editTokens(page, 100000, 15000, 70000);
  await summary.press("Enter");
  await page.getByText("70,000 cached · 0 written").waitFor();
  await summary.press("Enter");
  await cap.fill("14999");
  assert.equal(await rows(page).count(), 0);
  await cap.fill("16000");
  await summary.press("Enter");
  await page.locator(".token-counts").getByText(/16,000 max/).waitFor();
  await shot(page, "price-custom-320");
  await inBounds(page);
  assert.equal(await cap.isVisible(), false);
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.equal(await cap.isVisible(), false);
  await summary.press("Enter");
  assert.equal(await cap.isVisible(), true);
  assert.equal(await cap.inputValue(), "16000");
  assert.equal(await page.getByLabel("Cache reads", { exact: true }).inputValue(), "70000");
  assert.equal(small.requests.length + large.requests.length, 0);
});

test("an empty comparison clears the quote, keeps search in place and preserves the custom request", async () => {
  fixtures();
  net.relay.isOn = true;
  const page = await context.newPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(origin + "/buy");
  const search = page.getByLabel("Search models, sellers or GPUs");
  const compare = button(page, "Compare sellers");
  const tools = button(page, "Set up an API client");
  await rows(page).first().waitFor();
  await page.evaluate(() => document.fonts.ready);
  await page.locator(".token-summary").click();
  await page.getByLabel("Total input").fill("1800");
  await page.locator(".token-summary").click();
  const price = page.locator(".market-quote strong");
  const quoted = await price.innerText();
  for (const width of [390, 320, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const y = (await search.boundingBox())!.y;
    await search.fill("unlisted");
    assert.equal((await search.boundingBox())!.y, y);
    assert.equal(await price.count(), 0);
    assert.equal(await compare.isEnabled(), false);
    assert.equal(await tools.isEnabled(), false);
    await page.locator(".clear-search").press("Enter");
    assert.ok(await search.evaluate(node => node === document.activeElement));
    assert.equal(await price.innerText(), quoted);
    assert.equal(await compare.isEnabled(), true);
    assert.equal(await tools.isEnabled(), true);
  }
  await button(page, "Saved (0)").click();
  await page.getByRole("heading", { name: "No saved models yet" }).waitFor();
  assert.equal(await search.count(), 1);
  await button(page, "Browse all models").click();
  assert.ok(await button(page, "All").evaluate(node => node === document.activeElement));
  assert.equal(await price.innerText(), quoted);
  await page.locator(".token-counts").getByText(/1,800 in/).waitFor();
  await button(page, "Sort & filter").click();
  await button(page, "Verified hardware").click();
  await button(page, "Free").click();
  await search.fill("unlisted");
  await button(page, "Clear search and filters").click();
  await button(page, "Paid").click();
  await page.getByText(/Starcast can’t verify sellers’ hardware/).waitFor();
  assert.equal(await rows(page).count(), 0);
  await button(page, "Remove hardware filter").click();
  assert.equal(await price.innerText(), quoted);
  assert.deepEqual(net.writes, []);
});

test("responsive public price example needs no registration and has no buyer identifiers", async () => {
  const { small } = fixtures();
  const page = await context.newPage();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(origin + "/#buy");
  await rows(page).first().waitFor();
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: width > 800 ? 900 : 844 });
    await page.evaluate(() => document.fonts.ready);
    const first = await rows(page).first().boundingBox();
    assert.ok(first && first.y + first.height <= 844, JSON.stringify({ width, first }));
    await shot(page, `home-${width}`);
    await inBounds(page);
  }
  await button(page, "Compare sellers").click();
  assert.ok(!page.url().includes(small.signer.publicKeyHex));
  await page.getByRole("table", { name: "Offers" }).waitFor();
  assert.equal(net.ledger.getBuyer(small.signer.stellarAddress), null);
  assert.equal(small.requests.length, 0);
});

test("the public API handoff keeps the exact workload, filter and encrypted seller through reload without spending", async () => {
  const { small, large } = fixtures();
  const page = await context.newPage();
  const entry = await page.goto(origin + "/buy");
  assert.equal(entry?.status(), 200);
  assert.equal(entry?.headers()["cache-control"], "no-cache");
  assert.match(entry!.headers()["content-security-policy"]!, /frame-ancestors 'none'/);
  assert.equal(entry?.headers()["referrer-policy"], "no-referrer");
  await page.getByText("How pricing works", { exact: true }).click();
  await editTokens(page, 100000, 15000, 70000);
  await button(page, "Sort & filter").click();
  await button(page, "Reasoning").click();
  await page.getByLabel("Output limit", { exact: true }).fill("16000");
  await page.getByText(/Without a cache discount, you’d pay 0\.0147500/).waitFor();
  await button(page, "Set up an API client").click();
  await page.waitForURL(/#developers\//);
  await page.reload();
  assert.equal(await page.getByLabel("Model", { exact: true }).inputValue(), BIG);
  assert.equal(await page.getByLabel("Seller", { exact: true }).inputValue(), large.signer.publicKeyHex);
  assert.equal(await page.getByLabel("Cache reads", { exact: true }).inputValue(), "70000");
  assert.equal(await page.getByLabel("Output limit", { exact: true }).inputValue(), "16000");
  const query = new URLSearchParams(new URL(page.url()).hash.split("?")[1]);
  assert.deepEqual(query.getAll("require"), ["Reasoning"]);
  assert.equal(small.requests.length + large.requests.length, 0);
});
