/** Historical observations are read on demand. They cannot change the current order or chat recipient. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { MODEL, offering } from "../support.js";
import { button, forgive, net, openPage, say, sellerDetails, startDemo } from "./harness.js";

test("a directory without historical prices keeps the current signed price and can recover", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await page.getByRole("link", { name: "Market", exact: true }).click();
  await button(page, "Details of " + MODEL).click();
  await sellerDetails(page, seller.signer.stellarAddress).click();
  const drawer = page.getByRole("dialog", { name: "Model details" });
  const price = drawer.locator(".offer-price");
  const current = await price.innerText();
  net.trouble = call => call === "/v1/models/history" ? new Response("{}", { status: 404 }) : undefined;
  await button(drawer, "Load price history").click();
  await drawer.getByText(/Price history unavailable/).waitFor();
  assert.equal(await price.innerText(), current);
  assert.equal(await button(drawer, "Chat with this seller").isEnabled(), true);
  net.trouble = () => undefined;
  await button(drawer, "Refresh price history").click();
  await drawer.getByRole("list", { name: "Signed price history" }).waitFor();
  assert.equal(await drawer.getByText(/Price history unavailable/).count(), 0);
  assert.deepEqual(net.writes, []);
  forgive(/status of 404 .*\/v1\/models\/history/);
});

test("seller publications are scoped, comparison is explicit and signed reference prices stay separate from the live draft", async () => {
  const seller = net.addSeller();
  const reference = net.addSeller();
  seller.offered = { ...offering, aliases: ["starcast/local/" + MODEL] };
  reference.offered = { ...seller.offered, pricing_nusd: { ...offering.pricing_nusd, input: 160, output: 480 } };
  const page = await openPage();
  const queries: URL[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === "/v1/models/history") queries.push(url);
  });
  await page.getByRole("link", { name: "Market", exact: true }).click();
  await button(page, "Details of " + MODEL).click();
  await sellerDetails(page, seller.signer.stellarAddress).click();
  const drawer = page.getByRole("dialog", { name: "Model details" });
  assert.equal(queries.length, 0);
  await button(drawer, "Load price history").click();
  await drawer.getByRole("list", { name: "Signed price history" }).getByText(/0\.08 in/).waitFor();
  assert.equal(queries[0]!.searchParams.get("seller_id"), seller.signer.publicKeyHex);
  await button(drawer, "Chat with this seller").click();
  await startDemo(page);
  await say(page, "Private costs");
  await page.getByRole("link", { name: "Activity", exact: true }).click();
  const prices = page.locator(".price-history:visible");
  await prices.getByText("Compare billed usage").click();
  assert.equal(queries.length, 1);
  await button(prices, "Load price history").click();
  const select = prices.getByLabel("Comparison seller");
  await select.selectOption(reference.signer.publicKeyHex);
  await prices.getByText(/Matched 1 of 1 bills/).waitFor();
  await prices.getByText(/less \(50\.00%\)/).waitFor();
  const [file] = await Promise.all([page.waitForEvent("download"), button(prices, "Export comparison").click()]);
  const summary = await readFile(await file.path(), "utf8");
  assert.equal(JSON.parse(summary).basis_points, "5000");
  assert.doesNotMatch(summary, /Private costs|request_id|channel_id|signature|authorization|seller_id/);
  assert.equal(queries.length, 2);
  assert.deepEqual([...queries[1]!.searchParams.keys()].sort(), ["limit", "model"]);
  await prices.getByText("Prices used").click();
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 740 });
    assert.ok(await prices.evaluate(el => el.scrollWidth <= el.clientWidth + 1), String(width));
  }
  await select.selectOption(seller.signer.publicKeyHex);
  await prices.getByText("No comparable price for these requests.").waitFor();
  await prices.getByText("Excluded bills (1)").click();
  await prices.getByText(/Same seller/).waitFor();
  assert.equal(await prices.getByText(/%/).count(), 0);
  assert.equal(reference.requests.length, 0);
  assert.equal(seller.model.prompts.length, 1);
});

test("sorting compares the long input and output prices drawn on screen", async () => {
  const first = net.addSeller();
  const second = net.addSeller();
  const long = { input: 200, cache_read: 20, cache_write: 200, output: 700 };
  first.offered = { ...offering, pricing_nusd: { ...offering.pricing_nusd, long_context_threshold: 999, long_context: long } };
  second.offered = { ...offering, service_id: "Example/Other", pricing_nusd: { ...offering.pricing_nusd, input: 100, output: 400 } };
  const page = await openPage();
  await page.getByRole("link", { name: "Market", exact: true }).click();
  const table = page.getByRole("table", { name: "Models" });
  for (const header of ["Input", "Output"]) {
    await button(table, header).click();
    await table.locator("tbody tr").first().getByText("Example/Other", { exact: true }).waitFor();
    await button(table, header).click();
    await table.locator("tbody tr").first().getByText(MODEL, { exact: true }).waitFor();
  }
});
