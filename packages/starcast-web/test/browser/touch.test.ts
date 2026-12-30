/** Tap through the compact layout with a disposable buyer. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { MODEL } from "../support.js";
import { button, emulatePhone, net, openPage, sellerDetails, visitMain, walletButton } from "./harness.js";

emulatePhone();

test("touch navigation, model selection and one encrypted reply through the receipt", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  const model = page.getByTitle("Choose model");
  await model.getByText(MODEL, { exact: true }).waitFor();
  assert.ok(await page.evaluate(() => matchMedia("(pointer: coarse)").matches));

  const navigate = async (name: string) => {
    await visitMain(page, name, "tap");
    const title = name === "Activity" ? "Activity · Requests" : name;
    await page.getByRole("main", { name: title, exact: true }).waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), title);
  };

  await model.tap();
  const picker = page.getByRole("dialog", { name: "Choose model" });
  await button(picker, "Speed").tap();
  await picker.getByRole("button", { name: "Speed", pressed: true }).waitFor();
  await picker.getByRole("link", { name: "Compare all models" }).tap();
  await button(page, `Details of ${MODEL}`).tap();
  await sellerDetails(page, seller.signer.stellarAddress).tap();
  await button(page, "Chat with this seller").tap();
  assert.deepEqual(net.writes, []);
  assert.equal(seller.requests.length, 0);

  await walletButton(page).tap();
  const drawer = page.getByRole("dialog", { name: "Wallet", exact: true });
  await button(drawer, "Create a demo wallet").tap();
  await button(drawer, "Close drawer").tap();
  await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
  await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
  const message = page.getByLabel("Message", { exact: true });
  await message.tap();
  await message.fill("Sample");
  await button(page, "Send").tap();
  const answer = page.locator('[data-status="complete"]').getByText("You said: Sample", { exact: true });
  await answer.waitFor();

  // The warning and search field used to squeeze every seller out of the menu in landscape.
  for (const [width, height] of [[568, 320], [844, 390]] as const) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => {
      const area = document.querySelector(".transcript")!;
      return area.scrollHeight - area.scrollTop - area.clientHeight < 2;
    });
    assert.ok(await answer.evaluate(el => {
      const box = el.getBoundingClientRect();
      const area = el.closest(".transcript")!.getBoundingClientRect();
      return box.top >= area.top && box.bottom <= area.bottom;
    }), `The reply stays readable at ${width} × ${height}`);
    await model.tap();
    const choice = picker.locator(".sc-pick").first();
    await choice.waitFor();
    assert.ok(await choice.evaluate(el => {
      const box = el.getBoundingClientRect();
      return [box.top + 4, box.bottom - 4].every(y => el.contains(document.elementFromPoint(box.left + box.width / 2, y)));
    }), "The entire first seller is visible below the handoff notice");
    await button(picker, "Close model picker").tap();
    await picker.waitFor({ state: "detached" });
  }
  await page.setViewportSize({ width: 390, height: 844 });

  await navigate("Activity");
  await page.getByRole("list", { name: "Request history" }).getByRole("button").tap();
  const receipt = page.getByRole("dialog", { name: "Request details" });
  await receipt.getByText("Open", { exact: true }).waitFor();
  await button(receipt, "Close drawer").tap();
  for (const name of ["Developers", "Sell", "Chat"]) await navigate(name);

  assert.deepEqual(seller.model.prompts, ["Sample"]);
  assert.deepEqual(seller.requests.map(request => request.op), ["infer", "voucher"]);
  assert.deepEqual(net.relay.requests, []);
});
