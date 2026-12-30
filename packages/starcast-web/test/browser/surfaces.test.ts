/** The command palette, the models, Points and the pages for tools and sellers, as people use them. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Page } from "playwright";
import { MODEL, offering } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import {
  beginWallet, button, choice, closeSettings, context, field, forgive, misfits, net, openPage, openSettings, openVault,
  origin, prepareClipboard, say, sellerDetails, send, startDemo, visitMain, walletAddress, walletButton,
} from "./harness.js";

const LARGE = "qwen/qwen4-35b-a3b";

/** A small community GPU and a large one with an attestation. */
function twoSellers() {
  const small = net.addSeller();
  small.offered = { ...offering, context_length: 16_384, hardware_hint: { gpu: "NVIDIA L4", vram_gb: 24, quantization: "fp8" } };
  const large = net.addSeller();
  large.offered = {
    ...offering,
    service_id: LARGE,
    aliases: [],
    protocols: ["openai-chat", "anthropic-messages"],
    verification_tier: "tee_e2ee",
    tee_attestation_url: "https://example.com/attestation",
    context_length: 262_144,
    max_output_tokens: 32_768,
    pricing_nusd: { input: 80, cache_read: 5, cache_write: 80, output: 450, long_context_threshold: 0 },
    hardware_hint: { gpu: "NVIDIA H100 TEE", vram_gb: 80, quantization: "fp8" },
  };
  return { small, large };
}

const models = (page: Page) => page.getByRole("dialog", { name: "Choose model" });
const palette = (page: Page) => page.getByRole("dialog", { name: "Command palette" });
/** The listings are there once a model with a maker in its name is chosen. */
const listed = (page: Page) => page.getByTitle("Choose model").getByText(/\w\/\w/).waitFor();

async function runCommand(page: Page, query: string, name: RegExp) {
  await page.keyboard.press("ControlOrMeta+k");
  await palette(page).getByRole("combobox").fill(query);
  await palette(page).getByRole("option", { name, selected: true }).waitFor();
  await page.keyboard.press("Enter");
}

test("phone navigation returns focus on Escape and keeps the draft between pages", async () => {
  net.addSeller();
  const page = await openPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await listed(page);
  const draft = page.getByLabel("Message", { exact: true });
  await draft.fill("Compare the models");
  const trigger = button(page, "More shortcuts");
  const menu = page.locator("#nav-more");
  const nav = page.getByRole("navigation", { name: "Main" });
  const destinations = ["Chat", "Market", "Points", "Sell"];
  await trigger.waitFor();
  assert.deepEqual(await nav.getByRole("link").allInnerTexts(), destinations);
  const positions = () => nav.getByRole("link").evaluateAll(links => links.map(link => link.getBoundingClientRect().x));
  const original = await positions();
  for (const name of destinations.slice(1)) {
    await nav.getByRole("link", { name, exact: true }).click();
    await nav.locator("[aria-current=page]").filter({ hasText: name }).waitFor();
    assert.deepEqual(await positions(), original);
  }
  await trigger.click();
  await menu.waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "detached" });
  assert.ok(await trigger.evaluate(el => el === document.activeElement));
  await trigger.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.getByRole("main", { name: "Developers" }).waitFor();
  await menu.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 844, height: 390 });
  await nav.getByRole("link", { name: "Activity", exact: true }).waitFor();
  await nav.getByRole("link", { name: "Chat", exact: true }).click();
  await draft.waitFor();
  assert.equal(await draft.inputValue(), "Compare the models");
});

describe("the command palette", () => {
  test("opens by key and button, moves with the arrows and closes again", async () => {
    twoSellers();
    const page = await openPage();
    await listed(page);
    await page.keyboard.press("ControlOrMeta+k");
    const options = palette(page).getByRole("option");
    const count = await options.count();
    assert.deepEqual(await palette(page).getByRole("group", { name: "Go to" }).getByRole("option").allInnerTexts(),
      ["Chat", "Market", "Points", "Sell", "Developers", "Activity"]);
    for (const group of ["Switch model", "Activity sections", "Actions"]) await palette(page).getByRole("group", { name: group }).waitFor();
    const selected = () => options.evaluateAll(all => all.findIndex(option => option.ariaSelected === "true"));
    assert.equal(await selected(), 0);
    await page.keyboard.press("ArrowDown");
    assert.equal(await selected(), 1);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert.equal(await selected(), count - 1);
    await page.keyboard.press("Escape");
    await palette(page).waitFor({ state: "detached" });

    await page.getByRole("button", { name: /^Open command palette/ }).click();
    await palette(page).getByRole("combobox").fill("no such thing");
    await palette(page).getByText("Nothing matches “no such thing”.").waitFor();
    assert.equal(await options.count(), 0);
    await page.keyboard.press("Enter");
    await page.mouse.click(5, 5);
    await palette(page).waitFor({ state: "detached" });
    await page.keyboard.press("ControlOrMeta+k");
    await palette(page).waitFor();
    await page.keyboard.press("ControlOrMeta+k");
    await palette(page).waitFor({ state: "detached" });

    // The browser reports a new address late. By then the palette can be open again, and must stay.
    await page.evaluate(() => {
      location.hash = "#models";
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    });
    await page.getByRole("heading", { name: "Market", level: 1 }).waitFor();
    assert.ok(await palette(page).isVisible());
  });

  test("switches the model, the view, the theme and encryption, and copies the proxy command", async () => {
    twoSellers();
    await prepareClipboard();
    const page = await openPage();
    await listed(page);

    await runCommand(page, "l4", new RegExp(MODEL));
    await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
    await runCommand(page, "h100", new RegExp(LARGE));
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    await palette(page).waitFor({ state: "detached" });

    await runCommand(page, "payouts", /^Payouts/);
    await page.getByLabel("Payout address").waitFor();
    await runCommand(page, "network", /^Network/);
    await page.getByRole("region", { name: "Activity by source" }).waitFor();
    await runCommand(page, "points", /^Points/);
    await page.getByRole("heading", { name: "Points", level: 1 }).waitFor();
    await palette(page).waitFor({ state: "detached" });

    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    const before = await theme();
    await runCommand(page, "theme", /^Use the (dark|light) theme/);
    await palette(page).waitFor({ state: "detached" });
    assert.notEqual(await theme(), before);

    await runCommand(page, "require", /^Require encryption/);
    await palette(page).waitFor({ state: "detached" });
    await runCommand(page, "new chat", /^New chat/);
    await (await openSettings(page)).getByRole("switch", { name: "Require encryption", checked: false }).waitFor();
    await closeSettings(page);

    await runCommand(page, "proxy", /^Copy the proxy command/);
    await palette(page).getByRole("status").getByText(/^Copied\. Run it in the folder/).waitFor();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      "starcast proxy --profile ./starcast-selection.json --port 8787 --require-e2ee --evidence encrypted",
    );
    await page.keyboard.press("Escape");
    await runCommand(page, "vault", /^Open wallet/);
    await page.getByRole("dialog", { name: "Wallet", exact: true }).waitFor();
  });
});

describe("a first message without a wallet", () => {
  const text = "Is this private?";
  const message = (page: Page) => page.getByLabel("Message", { exact: true });

  test("asks how to send it, then goes out by itself, encrypted, once the wallet is ready", async () => {
    const seller = net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await button(page, "Try free").waitFor();
    const history = page.getByRole("complementary", { name: "Chat history" });
    assert.ok(!await history.isVisible());
    assert.ok(!await button(page, "New chat").isVisible());
    assert.equal(await page.getByRole("group", { name: "How to start" }).count(), 0);
    await message(page).fill(text);
    await button(page, "New chat").waitFor();
    await message(page).press("Enter");
    // The wallet stays first. Only the encrypted option gets a badge.
    assert.deepEqual(await page.getByRole("group", { name: "How to start" }).getByRole("button").locator("strong").allInnerTexts(), ["Demo wallet", "Free"]);
    await choice(page, "Demo wallet").getByText("Encrypted", { exact: true }).waitFor();
    assert.doesNotMatch(await choice(page, "Free").innerText(), /encrypt|can read/i);
    assert.equal(await message(page).inputValue(), text);
    assert.equal(seller.requests.length + net.relay.requests.length, 0);
    await choice(page, "Demo wallet").click();
    await page.getByText(`You said: ${text}`, { exact: true }).waitFor();
    assert.ok(await history.isVisible());
    assert.equal(await message(page).inputValue(), "");
    assert.equal(net.relay.requests.length, 0);
    assert.doesNotMatch(JSON.stringify(seller.requests), /private\?/);
  });

  test("keeps the chosen seller through setup and lets Escape return to the unsent draft", async () => {
    const { small, large } = twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#models`);
    await button(page, `Details of ${LARGE}`).click();
    await sellerDetails(page, large.signer.stellarAddress).click();
    await button(page, "Chat with this seller").click();
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    await message(page).fill(text);
    await message(page).press("Enter");
    const choices = page.getByRole("group", { name: "How to start" });
    await choices.getByText("Set up & send").waitFor();
    assert.ok(await choices.evaluate(element => element === document.activeElement));
    await page.keyboard.press("Escape");
    assert.ok(await message(page).evaluate(element => element === document.activeElement));
    assert.equal(await message(page).inputValue(), text);
    assert.deepEqual(net.writes, []);
    await message(page).press("Enter");
    await choice(page, "Demo wallet").click();
    await page.getByText(`You said: ${text}`, { exact: true }).waitFor();
    assert.equal(small.requests.length, 0);
    assert.equal(large.model.prompts.length, 1);
  });

  for (const change of ["sellers", "the price", "files", "the output limit", "pages"]) {
    test(`changing ${change} cancels the queued send without losing the draft`, async () => {
      const { small, large } = twoSellers();
      const page = await openPage();
      await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
      let resume = () => {};
      const held = new Promise<void>(resolve => { resume = resolve; });
      await page.route("**/v1/testnet/faucet", async route => {
        await held;
        await route.fallback();
      });
      try {
        await message(page).fill(text);
        await message(page).press("Enter");
        await choice(page, "Demo wallet").click();
        const waiting = page.getByText("Sends once your wallet is ready", { exact: true });
        await waiting.waitFor();
        if (change === "the output limit") {
          await page.locator(".turn-cost summary").click();
          await page.getByLabel("Output limit", { exact: true }).fill("78");
        } else if (change === "files") {
          await page.getByLabel("Choose files to attach").setInputFiles({
            name: "extra.txt", mimeType: "text/plain", buffer: Buffer.from("New attachment"),
          });
        } else if (change === "pages") {
          await visitMain(page, "Points");
          await page.getByRole("main", { name: "Points" }).waitFor();
        } else {
          await page.getByTitle("Choose model").click();
          if (change === "the price") {
            small.offered = { ...small.offered, pricing_nusd: { ...small.offered.pricing_nusd, input: 560 } };
            await button(models(page), "Refresh").click();
          } else {
            await models(page).getByRole("button", { name: /H100 TEE/ }).click();
          }
        }
        await waiting.waitFor({ state: "detached" });
      } finally {
        resume();
      }
      if (change === "pages") await page.goBack();
      await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
      await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
      await page.getByTitle("Choose model").getByText(change === "sellers" ? LARGE : MODEL, { exact: true }).waitFor();
      assert.equal(await message(page).inputValue(), text);
      assert.equal(small.requests.length + large.requests.length, 0);
    });
  }

  test("goes to the free relay only when that was picked", async () => {
    const seller = net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await button(page, "Try free").waitFor();
    await message(page).fill(text);
    await button(page, "Send").click();
    await choice(page, "Free").getByText("Send free", { exact: true }).waitFor();
    await choice(page, "Free").click();
    await page.getByText(`You said: ${text}`, { exact: true }).waitFor();
    assert.equal(net.relay.requests.length, 1);
    assert.equal(seller.requests.length, 0);
    assert.deepEqual(net.writes, []);
  });

  test("stays in the box if it was changed while the wallet was set up", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    await listed(page);
    let goOn = () => {};
    const held = new Promise<void>(resolve => { goOn = resolve; });
    await page.route("**/v1/testnet/faucet", async route => {
      await held;
      await route.fallback();
    });
    await message(page).fill(text);
    await message(page).press("Enter");
    await choice(page, "Demo wallet").click();
    await page.getByRole("status").getByText("Sends once your wallet is ready", { exact: true }).waitFor();
    await message(page).fill(`${text} And cheap?`);
    await page.getByText("Sends once your wallet is ready", { exact: true }).waitFor({ state: "detached" });
    await message(page).press("Enter");
    assert.equal(await page.getByText("Sends once your wallet is ready").count(), 0);
    goOn();
    await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
    await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
    assert.equal(await message(page).inputValue(), `${text} And cheap?`);
    assert.equal(seller.requests.length, 0);
  });

  test("stays in the box if the setup stops, and is sent by hand", async () => {
    const seller = net.addSeller();
    net.faucet = "limited";
    const page = await openPage();
    await listed(page);
    await message(page).fill(text);
    await message(page).press("Enter");
    await choice(page, "Demo wallet").getByText("Set up & send").waitFor();
    await choice(page, "Demo wallet").click();
    await page.locator('[data-step="needs_manual_faucet"]').waitFor();
    // Getting USDC by hand can take any time. By then nobody expects a message to go out by itself.
    const address = (await page.getByText(/^G[A-Z2-7]{55}$/).textContent())!;
    net.accounts.get(address)!.usdc = 200_000_000n;
    await button(page, "Resume setup").click();
    await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
    assert.equal(await message(page).inputValue(), text);
    assert.equal(seller.requests.length, 0);
    await button(page, "Send").click();
    await page.getByText(`You said: ${text}`, { exact: true }).waitFor();
    forgive(/status of 429 .*\/v1\/testnet\/faucet\)/);
  });

  test("a slow relay leaves the switch and message box in place, and setup waits for Send", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await context.newPage();
    let goOn = () => {};
    const held = new Promise<void>(resolve => { goOn = resolve; });
    await page.route("**/api/mpp/info", async route => {
      await held;
      await route.fallback();
    });
    await page.goto(origin);
    await listed(page);
    await page.evaluate(() => document.fonts.ready);
    const places = async () => {
      const boxes: number[][] = [];
      for (const [width, height] of [[1280, 720], [390, 844], [375, 741], [390, 700], [360, 640], [320, 611], [320, 568]] as const) {
        await page.setViewportSize({ width, height });
        assert.deepEqual(await misfits(page), [], `${width} x ${height}`);
        const box = (await page.locator(".composer").boundingBox())!;
        boxes.push([box.x, box.y, box.width].map(Math.round));
      }
      return boxes;
    };
    const before = await places();
    assert.equal(await button(page, "Try free").count(), 0);
    goOn();
    await button(page, "Try free").waitFor();
    assert.deepEqual(await places(), before);
    await message(page).fill(text);
    assert.equal(await button(page, "Try free").count(), 0);
    assert.deepEqual(await places(), before);
    await message(page).press("Enter");
    await choice(page, "Free").waitFor();
    await places();
  });

  test("has one way to go while the relay is down, and no word about the other", async () => {
    net.addSeller();
    const page = await openPage();
    await listed(page);
    assert.equal(await button(page, "Try free").count(), 0);
    await message(page).fill("Check options");
    await message(page).press("Enter");
    assert.equal(await page.getByRole("group", { name: "How to start" }).getByRole("button").count(), 1);
    await choice(page, "Demo wallet").waitFor();
    assert.equal(await page.getByText(/relay|free/i).count(), 0);
  });
});

describe("the chat", () => {
  test("a disconnected reader can see the chat, choose how to continue, and return to the draft", async () => {
    const seller = net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await page.setViewportSize({ width: 320, height: 568 });
    await startDemo(page);
    const reply = await say(page, "A private question");
    const wallet = await openVault(page);
    await button(wallet, "Disconnect").click();
    await button(wallet, "Connect Freighter").waitFor();
    await button(wallet, "Close drawer").click();
    await button(page, "Connect wallet").waitFor();
    assert.ok(await reply.isVisible());
    assert.equal(await choice(page, "Demo wallet").count(), 0);
    const draft = page.getByLabel("Message", { exact: true });
    await draft.fill("Another question");
    await draft.press("Enter");
    await choice(page, "Demo wallet").getByText("Resume & send").waitFor();
    await choice(page, "Free").waitFor();
    await page.keyboard.press("Escape");
    await choice(page, "Demo wallet").waitFor({ state: "detached" });
    assert.equal(await draft.inputValue(), "Another question");
    assert.equal(seller.model.prompts.length, 1);
    assert.equal(net.relay.requests.length, 0);
  });

  test("the draft shows what it will cost with the model that was picked", async () => {
    const { large } = twoSellers();
    const page = await openPage();
    await page.getByTitle("Choose model").click();
    await models(page).getByRole("button", { name: /H100 TEE/ }).click();
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    await button(page, "Seller & pricing").click();
    const details = page.getByRole("dialog", { name: "Model details" });
    await details.getByRole("heading", { name: new RegExp(LARGE) }).waitFor();
    await details.getByText("$0.45", { exact: true }).waitFor();
    assert.equal(await button(details, "Chat with this seller").count(), 0);
    await page.keyboard.press("Escape");
    const text = "How would you compare these two plans?";
    await page.getByLabel("Message", { exact: true }).fill(text);
    const estimate = page.locator(".turn-cost");
    await estimate.locator("summary").click();
    await estimate.getByText(/About [\d,]+ input tokens\. The estimate/).waitFor();
    const limit = page.getByRole("spinbutton", { name: "Output limit" });
    const tokens = Number((await estimate.locator("p").first().textContent())!.match(/About (\d+)/)![1]);
    const ceiling = Number(await limit.inputValue());
    const expected = Math.ceil((tokens * 80 + ceiling * 450) / 100) / 1e7;
    assert.ok(tokens > 0 && ceiling > 0);
    assert.ok((await estimate.locator("summary").innerText()).includes("Est. " + expected.toFixed(7)));
    await limit.fill("");
    assert.equal(await limit.inputValue(), "");
    assert.ok(await limit.evaluate(el => document.activeElement === el));
    assert.equal(await estimate.locator(".turn-prices").count(), 0);
    assert.ok(await button(page, "Send").isDisabled());
    await page.getByLabel("Message", { exact: true }).press("Enter");
    assert.equal(await page.getByRole("group", { name: "How to start" }).count(), 0);
    assert.deepEqual(net.writes, []);
    await limit.fill("99999999");
    assert.ok(await limit.evaluate(el => document.activeElement === el));
    assert.equal(await limit.getAttribute("aria-invalid"), "true");
    await limit.fill("82");
    assert.equal(await limit.getAttribute("aria-invalid"), "false");
    await estimate.locator(".turn-prices").waitFor();
    await button(estimate, "Reset limit").click();
    assert.equal(await limit.inputValue(), String(ceiling));
    await button(estimate, "View seller").click();
    await details.getByText("$0.45", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), text);
    assert.equal(large.requests.length, 0);
  });

  test("the model and the effort are picked in the message box, by mouse or by keys", async () => {
    const { small, large } = twoSellers();
    small.offered = { ...small.offered, supports_reasoning: false };
    const page = await openPage();
    await startDemo(page);
    const box = page.locator(".composer");
    const message = page.getByLabel("Message", { exact: true });
    const model = box.getByTitle("Choose model");
    const search = models(page).getByRole("searchbox", { name: "Search models" });

    // Enter in the search field picks a model, and never sends the message that waits below it.
    await message.fill("one");
    await model.click();
    await search.fill("no such thing");
    await search.press("Enter");
    assert.ok(await models(page).isVisible());
    // The whole name: one address in twenty has "l4" in it.
    await search.fill("nvidia l4");
    await search.press("Enter");
    await models(page).waitFor({ state: "detached" });
    await model.getByText(MODEL, { exact: true }).waitFor();
    assert.ok(await model.evaluate(element => element === document.activeElement));
    assert.equal(await message.inputValue(), "one");
    assert.equal(small.requests.length + large.requests.length, 0);
    assert.ok(await box.getByTitle("This model doesn’t support reasoning controls").isDisabled());

    await model.click();
    await models(page).getByRole("button", { name: /H100 TEE/ }).click();
    const levels = page.getByRole("dialog", { name: "Reasoning effort" });
    await box.getByTitle("Reasoning effort: Auto").click();
    assert.deepEqual(await levels.getByRole("button").locator("strong").allInnerTexts(), ["Auto", "Low", "Medium", "High", "Max"]);
    await levels.getByRole("button", { name: /^Auto/, pressed: true }).waitFor();
    await page.keyboard.press("Escape");
    await levels.waitFor({ state: "detached" });
    await page.keyboard.press("Enter");
    for (const key of ["ArrowDown", "ArrowDown", "ArrowDown", "Enter"]) await page.keyboard.press(key);
    await levels.waitFor({ state: "detached" });
    await box.getByTitle("Reasoning effort: High").getByText("High", { exact: true }).waitFor();

    await say(page, "one");
    await box.getByTitle("Reasoning effort: High").click();
    // The menu may lie on top of the middle of it.
    await message.click({ position: { x: 8, y: 8 } });
    await levels.waitFor({ state: "detached" });
    await box.getByTitle("Reasoning effort: High").click();
    await levels.getByRole("button", { name: /^Auto/ }).click();
    await say(page, "two");
    assert.deepEqual(large.model.efforts, ["high", null]);
  });

  test("an empty chat fits its window, with nothing cut off or on top of its text", async () => {
    twoSellers();
    const page = await openPage();
    await listed(page);
    for (const [width, height] of [[1680, 930], [1440, 790], [1280, 720], [1100, 900], [1024, 768], [390, 844], [360, 740], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      // In the last one the setup scrolls, as it should. The message box and its menus still have to fit.
      assert.deepEqual((await misfits(page)).filter(found => height > 600 || /neighbour|sideways|sticks/.test(found)), [], `${width} x ${height}`);
      for (const name of ["Choose model", "Reasoning effort"]) {
        await page.locator(".composer").getByTitle(name).click();
        const menu = page.getByRole("dialog", { name });
        // The browser itself says what is on top, so a menu that the message box clips would show.
        const missing = await menu.evaluate(element => {
          const { left, right, top, bottom } = element.getBoundingClientRect();
          const corners = [[left + 12, top + 12], [right - 12, top + 12], [left + 12, bottom - 12], [right - 12, bottom - 12]];
          return corners.filter(([x, y]) => !element.contains(document.elementFromPoint(x!, y!)));
        });
        assert.deepEqual(missing, [], `${name} at ${width} x ${height}`);
        await page.keyboard.press("Escape");
        await menu.waitFor({ state: "detached" });
      }
    }
  });

  /** Where the message box stands from now on, frame by frame. */
  const watchBox = (page: Page) => page.evaluate(() => {
    const seen = ((window as unknown as { tops: number[] }).tops = []) as number[];
    const look = () => {
      const top = Math.round(document.querySelector(".composer")!.getBoundingClientRect().top);
      if (seen.at(-1) !== top) seen.push(top);
      requestAnimationFrame(look);
    };
    look();
  });
  const boxTops = (page: Page) => page.evaluate(() => (window as unknown as { tops: number[] }).tops);

  test("the message box is seen going to the foot of the page with the first message, and only then", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await watchBox(page);
    await say(page, "Hello");
    await page.waitForFunction(() => document.getAnimations().every(a => !(a.effect as KeyframeEffect).target?.matches(".composer-area")));
    const tops = await boxTops(page);
    assert.ok(tops.length > 4 && tops.every((top, i) => i === 0 || top >= tops[i - 1]!), String(tops));

    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await page.getByRole("heading", { name: /^Ask anything/ }).waitFor();
    await watchBox(page);
    await page.getByRole("list", { name: "Chats" }).getByText("Hello", { exact: true }).click();
    await page.locator('[data-role="assistant"]').waitFor();
    assert.ok((await boxTops(page)).length <= 2);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.getByRole("button", { name: "New chat", exact: true }).first().click();
    await page.getByRole("heading", { name: /^Ask anything/ }).waitFor();
    await watchBox(page);
    await say(page, "Hello again");
    assert.ok((await boxTops(page)).length <= 2);
  });

  test("the message box keeps its place until the wallet is ready, then moves once into the chat", async () => {
    net.addSeller();
    const page = await openPage();
    await listed(page);
    await page.getByLabel("Message", { exact: true }).fill("Hello");
    await page.keyboard.press("Enter");
    await choice(page, "Demo wallet").waitFor();
    const before = (await page.locator(".composer").boundingBox())!;
    let resume = () => {};
    const held = new Promise<void>(resolve => { resume = resolve; });
    await page.route("**/v1/testnet/faucet", async route => {
      await held;
      await route.fallback();
    });
    await watchBox(page);
    try {
      const funding = page.waitForRequest("**/v1/testnet/faucet");
      await choice(page, "Demo wallet").click();
      await funding;
      const wallet = (await page.locator(".composer").boundingBox())!;
      const tops = await boxTops(page);
      assert.ok(Math.abs(wallet.x - before.x) < 2 && Math.abs(wallet.y - before.y) < 2);
      assert.ok(Math.max(...tops) - Math.min(...tops) < 12, String(tops));
      assert.equal(await page.locator("[data-role]").count(), 0);
    } finally {
      resume();
    }
    await page.locator('[data-role="assistant"][data-status="complete"]').waitFor();
    await page.waitForFunction(() => document.getAnimations().every(a => !(a.effect as KeyframeEffect).target?.matches(".composer-area")));
    const tops = await boxTops(page);
    assert.ok(tops.length > 2 && tops.every((top, i) => i === 0 || top >= tops[i - 1]!), String(tops));
  });

  test("a later visit shows neither the first one nor any other page for a moment", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await button(page, "Try free").click();
    await say(page, "Hello");
    await context.addInitScript(() => {
      const seen = ((window as unknown as { seen: string[] }).seen = []) as string[];
      const look = () => {
        const title = document.querySelector<HTMLElement>(".hero h1");
        const shown = title?.checkVisibility({ visibilityProperty: true }) ? title.innerText : "";
        const state = `${shown}${document.querySelector(".sc-rim") ? " with the ribbon" : ""}`;
        if (state && seen.at(-1) !== state) seen.push(state);
        requestAnimationFrame(look);
      };
      requestAnimationFrame(look);
    });
    await page.reload();
    await page.getByRole("list", { name: "Chats" }).getByText("Hello", { exact: true }).waitFor();
    await page.getByRole("heading", { level: 1 }).waitFor();
    await listed(page);
    assert.deepEqual(await page.evaluate(() => (window as unknown as { seen: string[] }).seen), ["Ask anything with the ribbon"]);
    // Without anything to open there is nothing to wait for.
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.getByRole("heading", { name: /^The inference marketplace/ }).waitFor();
  });

  test("a demo wallet that does not open can be replaced on the spot, but only after a question", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    const old = await walletAddress(await openVault(page));
    // What is left once the browser has dropped the key and kept the rest.
    await page.evaluate(() => new Promise<void>((resolve, reject) => {
      const opening = indexedDB.open("starcast-v2");
      opening.onerror = () => reject(opening.error);
      opening.onsuccess = () => {
        const change = opening.result.transaction("demo-wallet", "readwrite");
        change.objectStore("demo-wallet").delete("key");
        change.oncomplete = () => { opening.result.close(); resolve(); };
      };
    }));
    await page.reload();
    const setup = page.getByRole("region", { name: "Wallet setup" });
    await setup.getByRole("alert").getByText("This browser can no longer open its demo wallet.").waitFor();
    assert.equal(await button(page, "Resume demo wallet").count(), 0);
    for (const [width, height] of [[1680, 930], [1280, 720], [390, 844]] as const) {
      await page.setViewportSize({ width, height });
      assert.deepEqual(await misfits(page), [], `${width} x ${height}`);
    }
    // Another failure must not take away what the button is about.
    await button(setup, "Connect Freighter").click();
    await setup.getByRole("alert").getByText(/^This browser can no longer open its demo wallet\. .*Freighter/).waitFor();
    const sealed = () => page.evaluate(() => Object.values({ ...localStorage }).find(value => value.startsWith("enc.v1.")));
    const before = await sealed();
    assert.ok(before);
    await button(setup, "Start a new demo wallet").click();
    await setup.getByText(/^Delete this demo wallet\?/).waitFor();
    await button(setup, "Cancel").click();
    assert.equal(await sealed(), before);

    await button(setup, "Start a new demo wallet").click();
    await button(setup, "Delete wallet and start over").click();
    await setup.waitFor({ state: "detached" });
    assert.notEqual(await walletAddress(await openVault(page)), old);
  });

  test("a small landscape phone keeps the glass in view when switching to free chat", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await listed(page);
    await page.setViewportSize({ width: 568, height: 320 });
    await button(page, "Try free").waitFor();
    assert.deepEqual(await misfits(page), []);
    await button(page, "Try free").click();
    await page.getByRole("heading", { name: /^Ask anything/ }).waitFor();
    assert.deepEqual(await misfits(page), []);
    const pane = await page.locator(".transcript").boundingBox();
    const light = await page.locator(".sc-glint").boundingBox();
    assert.ok(pane && light && light.y > pane.y && light.y < pane.y + pane.height);
  });

  test("a saved chat with no wallet leaves the glass across the whole pane, even with a long draft", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await button(page, "Try free").click();
    await say(page, "Hello");
    await page.reload();
    await page.getByRole("heading", { name: "Ask anything", exact: true }).waitFor();
    assert.equal(await choice(page, "Demo wallet").count(), 0);
    await listed(page);
    const input = page.getByLabel("Message", { exact: true });
    const sizes = [
      [1640, 875], [1280, 720], [1024, 768], [844, 390], [740, 360],
      [568, 320], [390, 844], [375, 667], [320, 568],
    ] as const;
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      const pane = await page.locator(".conversation").boundingBox();
      assert.ok(pane);
      for (const draft of ["", "A long draft\n".repeat(16)]) {
        await input.fill(draft);
        assert.deepEqual(await misfits(page), [], `${width} x ${height}`);
        const light = await page.locator(".sc-glint").boundingBox();
        const title = await page.locator(".hero h1 em").boundingBox();
        assert.ok(light && title);
        const x = light.x + light.width / 2;
        if (width <= 790) {
          assert.ok(light.y > pane.y && light.y < title.y);
          assert.ok(x > pane.width / 2 && x < pane.width);
          continue;
        }
        assert.deepEqual(await page.locator(".sc-backdrop").boundingBox(), pane);
        assert.ok(x > title.x + title.width && x < pane.x + pane.width, JSON.stringify({ width, height, x, title, pane }));
        assert.ok(light.y > pane.y + pane.height * .4 && light.y < pane.y + pane.height * .6);
      }
    }
  });

  test("the glass fills a fresh chat after setup, pauses under a drawer and leaves the transcript clear", async () => {
    net.addSeller();
    const page = await openPage();
    const glass = page.locator(".sc-rim img");
    await startDemo(page);
    await glass.waitFor();
    await glass.evaluate(image => (image as HTMLImageElement).decode());
    const greeting = page.getByRole("heading", { name: /^Ask anything/ });
    const message = page.getByLabel("Message", { exact: true });
    for (const [width, height] of [[390, 844], [320, 568], [1280, 720]] as const) {
      await page.setViewportSize({ width, height });
      const area = await page.locator(".conversation").boundingBox();
      const light = await page.locator(".sc-glint").boundingBox();
      const title = await greeting.boundingBox();
      assert.ok(area && light && title);
      const center = light.x + light.width / 2;
      assert.ok(center > area.x + area.width / 2 && center < area.x + area.width);
      assert.ok(light.y > area.y && light.y < area.y + area.height);
      if (width <= 790) assert.ok(light.y < title.y);
      assert.deepEqual(await misfits(page), [], String(width));
      await message.fill("A long draft\n".repeat(16));
      const backdrop = await page.locator(".sc-backdrop").boundingBox();
      assert.ok(backdrop);
      if (width <= 790) assert.ok(backdrop.y + backdrop.height <= (await greeting.boundingBox())!.y + 1);
      else assert.deepEqual(backdrop, area);
      await message.fill("");
    }
    await openVault(page);
    await page.locator('.sc-rim[data-paused="true"]').waitFor();
    await page.keyboard.press("Escape");
    await page.locator('.sc-rim[data-paused="false"]').waitFor();
    await say(page, "Hello");
    assert.equal(await glass.count(), 0);
    await button(page, "New chat").click();
    await glass.waitFor();
  });

  test("the message box says whether the chat is encrypted, and the light holds still on request", async () => {
    net.addSeller({ encrypts: false });
    const page = await openPage();
    const moving = () => page.locator(".sc-rim").evaluate(rim =>
      rim.getAnimations({ subtree: true }).filter(animation => animation.playState === "running").length);
    await (await openSettings(page)).getByRole("switch", { name: "Require encryption", checked: true }).click();
    await closeSettings(page);
    assert.ok(await moving() > 0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"));
    assert.equal(await moving(), 0);
    await page.emulateMedia({ reducedMotion: "no-preference" });
    await listed(page);
    assert.doesNotMatch(await page.locator(".composer").innerText(), /encrypt|can read/i);
    await page.getByLabel("Message", { exact: true }).fill("Check unencrypted option");
    await button(page, "Send").click();
    const demo = choice(page, "Demo wallet");
    assert.doesNotMatch(await demo.innerText(), /encrypt|can read/i);
    await demo.click();
    await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
    await page.getByRole("heading", { name: /^Ask anything/ }).waitFor();
    assert.ok(await moving() > 0);
    const status = (text: string) => page.locator(".composer-bar").getByText(text, { exact: true });
    assert.doesNotMatch(await page.locator(".composer").innerText(), /encrypt|can read/i);
    // The controls still fit when a choice is required.
    const fits = async () => {
      for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 740 });
        assert.deepEqual(await misfits(page), [], String(width));
        for (const name of ["Choose model", "Reasoning effort: Auto"]) {
          const button = page.locator(".composer").getByTitle(name);
          assert.ok((await button.boundingBox())!.width > 60, `${name} at ${width}`);
          await button.click();
          await page.keyboard.press("Escape");
        }
      }
    };
    await fits();
    await runCommand(page, "require", /^Require encryption/);
    await status("Choose an encrypted model").waitFor();
    await fits();
    await page.setViewportSize({ width: 1280, height: 720 });
    await runCommand(page, "require", /^Require encryption/);
    await status("Choose an encrypted model").waitFor({ state: "detached" });
    assert.doesNotMatch(await page.locator(".composer").innerText(), /encrypt|can read/i);
    net.addSeller();
    await page.reload();
    await status("Encrypted").waitFor();
  });

  test("setup says what it is doing at each step, and the wallet has the faucet and copies the address", async () => {
    net.faucet = "limited";
    await prepareClipboard();
    const page = await openPage();
    await page.evaluate(() => {
      const seen = ((window as unknown as { seen: string[] }).seen = []) as string[];
      new MutationObserver(() => {
        const step = document.querySelector(".setup-progress .between span")?.textContent;
        if (step && !seen.includes(step)) seen.push(step);
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    await beginWallet(page);
    await page.locator('[data-step="needs_manual_faucet"]').getByText("Add Testnet USDC to continue", { exact: true }).waitFor();
    const address = (await page.getByText(/^G[A-Z2-7]{55}$/).textContent())!;
    net.accounts.get(address)!.usdc = 200_000_000n;
    await button(page, "Resume setup").click();
    await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
    const seen = await page.evaluate(() => (window as unknown as { seen: string[] }).seen);
    for (const step of ["Creating your wallet in this browser", "Getting XLM for network fees", "Enabling USDC in your wallet", "Getting test USDC",
      "Depositing test USDC", "Authorizing payments from this browser"]) assert.ok(seen.includes(step), `${step} is not in ${seen}`);
    const vault = await openVault(page);
    assert.equal(await vault.getByRole("link", { name: "Circle Testnet Faucet" }).getAttribute("href"), "https://faucet.circle.com");
    assert.equal(await walletAddress(vault), address);
    await button(vault, "Copy Stellar address").click();
    await vault.getByTitle("Copied", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), address);
    await button(vault, "Close drawer").click();
    await page.getByRole("link", { name: "Activity", exact: true }).click();
    await page.getByRole("link", { name: "Points", exact: true }).click();
    await button(page, "My wallet").click();
    assert.equal(await page.getByLabel("Stellar address", { exact: true }).inputValue(), address);
    await page.getByRole("region", { name: "Wallet lookup" }).getByTitle(address, { exact: true }).waitFor();
    forgive(/status of 429 .*\/v1\/testnet\/faucet\)/);
  });

  test("finds a conversation in the palette without listing it before a search", async () => {
    net.addSeller();
    await prepareClipboard();
    const page = await openPage();
    await startDemo(page);
    await say(page, "Garden in Helsinki");
    await button(page, "Copy message").click();
    await page.getByTitle("Copied", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "Garden in Helsinki");
    await button(page, "New chat").click();
    await page.getByLabel("Message", { exact: true }).fill("Unsent draft");
    await page.keyboard.press("ControlOrMeta+k");
    await palette(page).waitFor();
    assert.equal(await palette(page).getByText("Garden in Helsinki").count(), 0);
    await palette(page).getByRole("combobox").fill("helsinki");
    await palette(page).getByRole("option", { name: "Garden in Helsinki", selected: true }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByText("You said: Garden in Helsinki").waitFor();
    await button(page, "New chat").click();
    assert.equal(await page.getByLabel("Message", { exact: true }).inputValue(), "Unsent draft");
  });

  test("the sidebar searches, counts and folds, and stays folded", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await say(page, "first question");
    await button(page, "New chat").click();
    await say(page, "second one");
    const threads = page.getByRole("list", { name: "Chats" });
    const bills = threads.getByText("0.00000112 USDC", { exact: true });
    await bills.nth(1).waitFor();
    assert.equal(await bills.count(), 2);
    assert.ok(await threads.evaluate(node => node.scrollWidth <= node.clientWidth));
    await threads.getByText("1 prompt", { exact: true }).first().waitFor();
    await page.getByLabel("Search chats").fill("first");
    await button(page, "second one").waitFor({ state: "detached" });
    await button(page, "first question").click();
    await page.getByText("You said: first question").waitFor();
    await button(page, "Clear search").click();
    await button(page, "second one").waitFor();
    assert.ok(await page.getByLabel("Search chats").evaluate(node => document.activeElement === node));
    await threads.getByText("Today").waitFor();
    await button(page, "Collapse sidebar").click();
    await threads.waitFor({ state: "detached" });
    await button(page, "New chat").waitFor();
    await page.reload();
    await button(page, "Expand sidebar").click();
    await button(page, "second one").waitFor();
  });

  test("a reflow follows the latest reply until the reader scrolls up", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await send(page, Array.from({ length: 25 }, (_, i) => `Paragraph ${i + 1}`).join("\n\n"));
    const transcript = page.locator(".transcript");
    const bottom = () => page.waitForFunction(() => {
      const el = document.querySelector(".transcript")!;
      return el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight < 2;
    });
    await bottom();
    await page.setViewportSize({ width: 390, height: 680 });
    await bottom();
    await transcript.evaluate(el => { el.scrollTop = 0; });
    const jump = button(page, "Jump to latest");
    await jump.waitFor();
    await page.setViewportSize({ width: 1280, height: 720 });
    // Wait for the resize observer and its scheduled scroll, if any.
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    assert.equal(await transcript.evaluate(el => el.scrollTop), 0);
    await transcript.evaluate(el => { el.scrollTop = 125; });
    await visitMain(page, "Points");
    await page.getByRole("main", { name: "Points" }).waitFor();
    await page.goBack();
    await jump.waitFor();
    assert.equal(await transcript.evaluate(el => el.scrollTop), 125);
    await jump.click();
    await bottom();
  });

  test("code wraps on request", async () => {
    const line = `const line = "${"x".repeat(400)}";`;
    net.addSeller().model.infer = async function* () {
      yield { type: "delta", text: `\`\`\`js\n${line}\n\`\`\`` };
      yield { type: "usage", input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_write_tokens: 0, reasoning_tokens: 0 };
      yield { type: "done", finish_reason: "stop" };
    };
    const page = await openPage();
    await startDemo(page);
    await page.getByLabel("Message", { exact: true }).fill("Code");
    await button(page, "Send").click();
    const pre = page.locator('[data-status="complete"] .code-block pre');
    await pre.waitFor();
    const isWider = () => pre.evaluate(el => el.scrollWidth > el.clientWidth);
    assert.ok(await isWider());
    await button(page, "Wrap").click();
    assert.ok(!(await isWider()));
    await button(page, "Wrap").click();
    assert.ok(await isWider());
    assert.equal((await pre.textContent())!.trim(), line);
  });

  test("the fonts come with the page", async () => {
    twoSellers();
    const page = await context.newPage();
    const fonts: string[] = [];
    page.on("request", request => {
      if (request.resourceType() === "font") fonts.push(request.url());
    });
    await page.goto(origin);
    await page.getByRole("heading", { level: 1 }).waitFor();
    const loaded = () => page.evaluate(async () => {
      await document.fonts.ready;
      return [...new Set([...document.fonts].filter(font => font.status === "loaded").map(font => font.family.replaceAll('"', "")))].sort();
    });
    // The one for code waits until there is code.
    assert.deepEqual(await loaded(), ["Baskervville", "Inter"]);
    await page.goto(`${origin}/#connect`);
    await page.locator(".command:visible code").first().waitFor();
    assert.deepEqual(await loaded(), ["Baskervville", "Inter", "Plex"]);
    assert.ok(fonts.length >= 3 && fonts.every(url => url.startsWith(`${origin}/starcast/`) && url.endsWith(".woff2")), String(fonts));
  });
});

describe("the models", () => {
  test("are listed in one table that sorts by each column, and filters", async () => {
    twoSellers();
    const page = await openPage();
    await page.getByRole("link", { name: "Market", exact: true }).click();
    const table = page.getByRole("table", { name: "Models" });
    const rows = table.locator("tbody").getByRole("row");
    await rows.nth(1).waitFor();
    assert.equal(await rows.count(), 2);
    await rows.first().getByText("Test score 90%", { exact: true }).waitFor();
    const order = () => rows.getByRole("button", { name: /^Details of/ }).allInnerTexts();
    // The cheapest first, until somebody asks for another order.
    const sorted = table.locator("[aria-sort]");
    assert.deepEqual([await sorted.innerText(), await sorted.getAttribute("aria-sort")], ["Est. cost", "ascending"]);
    assert.deepEqual(await order(), [MODEL, LARGE]);
    await button(table, "Context").click();
    assert.deepEqual([await sorted.innerText(), await sorted.getAttribute("aria-sort")], ["Context", "descending"]);
    assert.deepEqual(await order(), [LARGE, MODEL]);
    await button(table, "Context").click();
    assert.equal(await sorted.getAttribute("aria-sort"), "ascending");
    assert.deepEqual(await order(), [MODEL, LARGE]);

    await button(page, "Sort & filter").click();
    await button(page, "Verified hardware").click();
    await rows.first().waitFor({ state: "detached" });
    await page.getByText(/Starcast can’t verify sellers’ hardware/).waitFor();
    // A seller's link is not independent proof of execution.
    await button(page, "Verified hardware").click();
    await rows.nth(1).waitFor();
    await page.getByLabel("Search models, sellers or GPUs").fill("h100");
    await rows.nth(1).waitFor({ state: "detached" });
    await page.getByLabel("Search models, sellers or GPUs").fill("nothing like this");
    const empty = page.getByRole("status").filter({ hasText: "No matches" });
    await empty.getByText(/nothing like this/).waitFor();
    await button(empty, "Clear search").click();
    await rows.nth(1).waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("combobox", { name: "Sort models by" }).selectOption("Context");
    assert.deepEqual(await order(), [LARGE, MODEL]);
    await rows.first().getByText("262.1K", { exact: true }).waitFor();
    await button(page, "Sort ascending").click();
    assert.deepEqual(await order(), [MODEL, LARGE]);
    for (const [width, height] of [[1440, 900], [1000, 800], [900, 800], [390, 844], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      const cutOff = await page.locator(".models-page").evaluate(element => [...element.querySelectorAll("th, td, button, .badge")]
        .filter(part => part.checkVisibility() && part.getBoundingClientRect().right > element.getBoundingClientRect().right + 1 &&
          !part.closest(".filter-pills")).map(part => part.textContent));
      assert.deepEqual(cutOff, [], String(width));
      assert.ok(await page.locator(".page-scroll").evaluate(element => element.scrollWidth <= element.clientWidth), `${width} scrolls sideways`);
    }
    await page.getByRole("button", { name: new RegExp(`^Chat with ${LARGE} on `) }).click();
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
  });

  test("the estimator uses the current signed listings for custom token counts and shows excluded offers", async () => {
    twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#models`);
    const estimator = page.getByRole("region", { name: "Token cost estimator" });
    const price = (name: string) => page.locator(".market-table tbody tr").filter({ hasText: name }).locator(".task-price");
    assert.equal(await estimator.getByRole("group", { name: "Workload" }).count(), 0);
    await estimator.getByText("Edit tokens", { exact: true }).click();
    const input = estimator.getByLabel("Total input", { exact: true });
    const output = estimator.getByLabel("Expected output", { exact: true });
    await input.fill("16000");
    await output.fill("4000");
    await price(LARGE).getByText("0.0030800", { exact: true }).waitFor();
    await page.getByText("Why we left out 1 offer").click();
    await page.getByText("Your input and reply won’t fit in this model’s context").waitFor();
    assert.equal(await price(MODEL).count(), 0);
    assert.equal(await page.getByText("Frontier API").count(), 0);
    await input.fill("1000");
    await output.fill("500");
    await price(MODEL).getByText("0.0002000", { exact: true }).waitFor();
    await input.fill("100000");
    await output.fill("15000");
    await estimator.getByLabel("Cache reads").fill("70000");
    assert.equal(await price(LARGE).textContent(), "0.0095000No cache 0.0147500");
    await estimator.getByLabel("Cache reads").fill("100000");
    assert.equal(await price(LARGE).textContent(), "0.0072500No cache 0.0147500");
    await estimator.getByLabel("Cache writes").fill("1");
    await estimator.getByRole("alert").getByText(/exceed total input/).waitFor();
    assert.equal(await price(LARGE).count(), 0);
    await estimator.getByLabel("Cache writes").fill("0");
    await estimator.getByLabel("Cache reads").fill("0");
    assert.equal(await price(LARGE).textContent(), "0.0147500");
  });

  test("the drawer shows the signed manifest and starts a chat on that GPU", async () => {
    const { large } = twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#models`);
    await button(page, `Details of ${LARGE}`).click();
    await sellerDetails(page, large.signer.stellarAddress).click();
    const drawer = page.getByRole("dialog", { name: "Model details" });
    await drawer.getByText("Performance tests", { exact: true }).click();
    await drawer.getByText("Model limits and hardware", { exact: true }).click();
    await drawer.getByText("Seller identity and verification", { exact: true }).click();
    await drawer.getByText("Your browser verified that this seller signed the offer.").waitFor();
    const manifest = large.manifest();
    for (const value of [manifest.seller_address, manifest.seller_ed25519_pk, manifest.encryption_x25519_pk!]) {
      await drawer.getByTitle(value, { exact: true }).first().waitFor();
    }
    await button(drawer, "Copy X25519 public key").waitFor();
    assert.equal(await field(drawer, "Context window").textContent(), "262,144 tokens");
    assert.equal(await field(drawer, "Tests passed").textContent(), "90% (9/10)");
    assert.equal(await field(drawer, "Quantization").textContent(), "FP8");
    const report = drawer.getByRole("link", { name: "Open report" });
    assert.equal(await report.getAttribute("href"), "https://example.com/attestation");
    assert.equal(await report.getAttribute("rel"), "noreferrer noopener");
    await drawer.getByText("The seller supplied this report. Starcast checks the offer signature only.").waitFor();
    assert.equal(await drawer.getByText("Unverified", { exact: true }).count(), 0);
    await button(drawer, "Chat with this seller").click();
    await drawer.waitFor({ state: "detached" });
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    await page.getByLabel("Message", { exact: true }).waitFor();
  });
});

describe("points and selling", () => {
  test("the epoch shows its progress, and reasons come in words", async () => {
    await prepareClipboard();
    const page = await context.newPage();
    await page.clock.setFixedTime(1_798_243_919_000);
    await page.goto(`${origin}/#points?section=audit&role=seller`);
    const epoch = page.getByRole("region", { name: "Weekly summary" });
    await epoch.getByText("1d 23h remaining").waitFor();
    await epoch.getByText("71.5% elapsed").waitFor();
    assert.equal(await epoch.getByRole("progressbar", { name: "Week progress" }).getAttribute("aria-valuenow"), "71");
    await button(epoch, "Copy audit hash").click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), "35".repeat(32));
    assert.equal(await page.getByRole("navigation", { name: "Points sections" }).count(), 0);
    const mechanics = page.getByRole("region", { name: "How points work" });
    for (const name of ["Seller reliability", "How payments count", "What doesn’t count"]) {
      await mechanics.getByRole("heading", { name, exact: true }).waitFor();
    }
    await page.getByText(/Points track activity and have no cash value/).waitFor();
    await page.getByRole("region", { name: "Wallet lookup" }).waitFor();

    await page.getByRole("table", { name: "Leaderboard" }).getByRole("button", { name: TOP_SELLER.slice(0, 5) }).first().click();
    await page.getByText("Below the minimum", { exact: true }).waitFor();
    await page.getByText("4 channels not counted as a seller").waitFor();
    assert.ok(!(await page.locator("body").innerText()).includes("micro_channel_spam"));

    await page.getByRole("combobox", { name: "Week" }).selectOption("2026-W51");
    await epoch.locator("strong").getByText("Finalized", { exact: true }).waitFor();
    await epoch.getByText("100% elapsed").waitFor();
  });

  test("a week that has ended is never marked active while the indexer catches up", async () => {
    const page = await context.newPage();
    await page.clock.setFixedTime(Date.UTC(2026, 11, 28, 1));
    await page.goto(`${origin}/#points?role=seller`);
    const epoch = page.getByRole("region", { name: "Weekly summary" });
    await epoch.getByText("In review").waitFor();
    assert.equal(await epoch.getByText("Active", { exact: true }).count(), 0);
    const board = page.getByRole("table", { name: "Leaderboard" });
    await board.getByText("Eligible").waitFor();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 690 });
      assert.ok(await board.evaluate(el => el.scrollWidth <= el.clientWidth && el.parentElement!.scrollWidth <= el.parentElement!.clientWidth));
      assert.ok(await board.locator("td[data-title=Channels]").first().isVisible());
    }
  });

  test("an empty final ranking links to the latest week and keeps the selected role", async () => {
    net.trouble = call => call === "/v1/epochs/2026-W51/leaderboard" ? Response.json({
      notice: "", epoch_id: "2026-W51", status: "finalized", history_complete: true, audit_hash: "35".repeat(32), role: "seller", total: 0, entries: [],
    }) : undefined;
    const page = await context.newPage();
    await page.goto(`${origin}/#points?epoch=2026-W51&role=seller`);
    await page.getByText("No sellers ranked for this week", { exact: true }).waitFor();
    assert.equal(await page.getByText(/Rankings appear after/).count(), 0);
    await page.getByRole("link", { name: "View latest week" }).click();
    await page.getByRole("table", { name: "Leaderboard" }).getByTitle(TOP_SELLER).waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Week" }).inputValue(), "2026-W52");
  });

  test("an epoch without a ranking invites people in", async () => {
    net.trouble = call => /^\/v1\/epochs\/2026-W52\/leaderboard$/.test(call) ? Response.json({
      notice: "", epoch_id: "2026-W52", status: "active", history_complete: true, audit_hash: "35".repeat(32), role: "seller", total: 0, entries: [],
    }) : undefined;
    const page = await openPage();
    await page.goto(`${origin}/#points?role=seller`);
    await page.getByText("No sellers ranked yet", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Start selling", exact: true }).click();
    await page.locator(".seller-setup").waitFor();
  });

  test("a forfeited seller gets an explanation, not an internal error", async () => {
    // What the points service sends: a forfeit has no count of channels.
    const epoch = { epoch_id: "2026-W52", status: "active", history_complete: true, audit_hash: "35".repeat(32) };
    const forfeit = { role: "seller", reason: "quality_below_minimum", effect: "forfeited", counterparty: null, channels: null };
    const seller = net.addSeller().signer.stellarAddress;
    const row = { address: seller, points: 0, channels: 7, distinct_buyers: 3, effective_buyers_ppm: 1, protocol_fee_stroops: "1574",
      credited_fee_stroops: "236", quality_multiplier_ppm: 0, diversity_multiplier_ppm: 1, tier_bonus_ppm: 1, forfeited: true,
      forfeit_reasons: ["quality_below_minimum"] };
    net.trouble = call => call === "/v1/epochs/2026-W52/leaderboard"
      ? Response.json({ notice: "", ...epoch, role: "seller", total: 1, entries: [{ rank: 1, ...row }] })
      : call === `/v1/accounts/${seller}/points`
        ? Response.json({ notice: "", address: seller, cumulative: { seller_points: 0, buyer_points: 0 },
          provisional: { seller_points: 0, buyer_points: 0 }, epochs: [{ ...epoch, seller: row, buyer: null, flags: [forfeit] }] })
        : undefined;
    const page = await openPage();
    await page.goto(`${origin}/#points?role=seller`);
    const board = page.getByRole("table", { name: "Leaderboard" });
    await board.getByText("Forfeited", { exact: true }).waitFor();
    await board.getByRole("button", { name: seller.slice(0, 5) }).first().click();
    const lookup = page.getByRole("region", { name: "Wallet lookup" });
    await lookup.getByText("No points this week as a seller", { exact: true }).waitFor();
    await lookup.getByText("Too many failed checks", { exact: true }).waitFor();
    await lookup.getByText(/must pass at least 80% of Starcast’s checks to earn points that week/).waitFor();
    const internals = /flag\.|must be an integer|quality_below_minimum|0 channels|couldn’t be loaded/;
    assert.doesNotMatch(await page.locator("body").innerText(), internals);

    await page.goto(`${origin}/#sell`);
    await button(page, "Check listing").click();
    const check = page.getByRole("region", { name: "Check your node" });
    await check.getByTitle(seller, { exact: true }).click();
    await check.getByText("No points this week", { exact: true }).waitFor();
    await check.getByText("Listed in the directory: passed").waitFor();
    // The service knows this seller. That it forfeited the epoch is a result, not a gap.
    await check.getByText("Points history: passed").waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), internals);
    // Another account still loads.
    await check.getByLabel("Stellar address or seller public key").fill(TOP_BUYER);
    await button(check, "Check").click();
    await check.getByText("Below the minimum", { exact: true }).waitFor();
  });

  test("the configurator keeps the model visible across protocols and blocks mismatched clients", async () => {
    const { small, large } = twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#connect`);
    const model = page.getByRole("combobox", { name: "Model" });
    const seller = page.getByRole("combobox", { name: "Seller" });
    const download = page.getByRole("button", { name: /Download profile/ });
    await model.selectOption(LARGE);
    await seller.selectOption(large.signer.publicKeyHex);
    await button(page, "Anthropic SDK").click();
    await page.getByText("Application code").click();
    const code = page.locator(".code-block pre code");
    await code.getByText(`model: "${LARGE}"`).waitFor();
    await model.selectOption(MODEL);
    await seller.selectOption(small.signer.publicKeyHex);
    assert.ok(await download.isDisabled());
    assert.equal(await code.count(), 0);
    await button(page, "OpenAI SDK").click();
    assert.ok(await download.isEnabled());
    await page.getByText("Application code").click();
    await code.getByText(`model: "${MODEL}"`).waitFor();
    assert.match((await code.textContent())!, /127\.0\.0\.1:8787\/v1/);
    await page.getByRole("link", { name: "Sell", exact: true }).click();
    await page.locator(".buyer-setup").waitFor({ state: "detached" });
    await page.locator(".seller-setup").waitFor();
  });

  test("the pages for tools and for sellers fit their steps, one below the other, at each size", async () => {
    const { large } = twoSellers();
    const page = await openPage();
    const layout = () => page.evaluate(() => {
      const scroller = document.querySelector(".page-scroll")!;
      const edge = document.querySelector(".connect-page")!.getBoundingClientRect().right;
      const steps = [...document.querySelectorAll(".guide > li, .seller-setup > section")].map(step => step.getBoundingClientRect());
      return {
        steps: steps.length,
        // Firefox rounds the two edges of the same divider independently by up to 0.00008 CSS px.
        inOrder: steps.slice(1).every((step, i) => step.top + 0.001 >= steps[i]!.bottom && step.left === steps[i]!.left),
        sticksOut: [...document.querySelectorAll(".connect-page :is(h1, h2, h3, p, dd, button:not(.tool-tabs *), .command, .panel)")]
          .filter(element => element.checkVisibility() && element.getBoundingClientRect().right > edge + 1).map(element => element.textContent),
        sideways: scroller.scrollWidth > scroller.clientWidth,
        cutOff: [...document.querySelectorAll(".revenue dd")].filter(value => {
          const text = document.createRange();
          text.selectNodeContents(value);
          return text.getBoundingClientRect().right > value.closest(".revenue")!.getBoundingClientRect().right + 1;
        }).map(value => value.textContent),
        // Firefox reports a 36.4px label as both 36.399994 and 36.400009 at different offsets.
        labelHeights: new Set([...document.querySelectorAll(".earnings-fields label > span:first-child")]
          .filter(label => label.checkVisibility()).map(label => label.getBoundingClientRect().height.toFixed(2))).size,
      };
    });
    const sizes = [[1680, 930], [1280, 800], [1100, 800], [1024, 768], [780, 800], [390, 844], [340, 700], [320, 568]] as const;
    const check = async (labelHeights: number) => {
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        assert.deepEqual(await layout(), { steps: 4, inOrder: true, sticksOut: [], sideways: false, cutOff: [], labelHeights }, `${width} x ${height}`);
      }
    };
    await page.goto(`${origin}/#connect`);
    await page.getByRole("combobox", { name: "Model" }).getByRole("option", { name: LARGE }).waitFor({ state: "attached" });
    await check(0);
    await page.goto(`${origin}/#sell`);
    await button(page, "Check listing").click();
    await page.getByTitle(large.signer.stellarAddress, { exact: true }).waitFor();
    await button(page, "Create an offer").click();
    await check(0);
    await button(page, "Continue to pricing").click();
    await check(1);
    // The largest numbers that the fields take.
    for (const [label, value] of [["Input price", "1000"], ["Output price", "1000"], ["Daily volume", "100000"]] as const) {
      await page.getByLabel(label).fill(value);
    }
    await check(1);
  });

  test("the earnings estimator calculates live and writes the command", async () => {
    twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#sell`);
    const estimator = page.getByRole("region", { name: "Earnings estimator" });
    const command = page.locator(".seller-setup .command code").filter({ hasText: "--dry-run" });
    await page.getByLabel("Exact model ID").fill(LARGE);
    await button(page, "Continue to pricing").click();
    const daily = field(estimator, "Per day");
    await daily.getByText("0.303264", { exact: true }).waitFor();
    assert.equal(await field(estimator, "Points per week").count(), 0);
    await estimator.getByText("Try a recorded sample").click();
    await button(estimator, "Qwen4 · 173.9 tok/s").click();
    assert.equal(await daily.textContent(), "3.296101");
    assert.match((await command.textContent())!, /--price-in 80 --price-out 450/);
    await button(estimator, "Qwen4 · 78.7 tok/s").click();
    assert.equal(await daily.textContent(), "1.491680");
    await estimator.getByLabel("Output price").fill("0.9");
    await estimator.getByLabel("Daily volume").fill("1");
    assert.match((await command.textContent())!, /--price-in 80 --price-out 900/);
    // A million output tokens at 90 cents, less the protocol fee.
    assert.equal(await daily.textContent(), "0.877500");
    await estimator.getByLabel("Input price").fill("cheap");
    await estimator.getByRole("status").getByText("Enter a valid number for the input price.").waitFor();
    assert.equal(await command.count(), 0);
  });

  test("a seller sees what is right and what is missing", async () => {
    const { large } = twoSellers();
    const plain = net.addSeller({ encrypts: false });
    const page = await openPage();
    await page.goto(`${origin}/#sell`);
    await button(page, "Check listing").click();
    const check = page.getByRole("region", { name: "Check your node" });
    const results = check.getByRole("list", { name: "Diagnostics" }).getByRole("listitem");
    await check.getByTitle(large.signer.stellarAddress, { exact: true }).click();
    for (const name of ["Listed in the directory", "Encryption key verified", "Passes test requests", "Points history"]) {
      await results.getByText(`${name}: passed`).waitFor();
    }
    await check.getByRole("heading", { name: LARGE }).waitFor();
    await check.getByText("Below the minimum", { exact: true }).waitFor();
    assert.ok(!(await check.innerText()).includes("micro_channel_spam"));

    await check.getByTitle(plain.signer.stellarAddress, { exact: true }).click();
    await results.getByText("Encryption key verified: failed").waitFor();
    const input = check.getByLabel("Stellar address or seller public key");
    await input.fill(TOP_SELLER);
    await button(check, "Check").click();
    await results.getByText("Listed in the directory: failed").waitFor();
    await input.fill("not an address");
    await button(check, "Check").click();
    await check.getByText("Enter a Stellar address starting with G or a 64-character public key in hex.").waitFor();
  });
});
