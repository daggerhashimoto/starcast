/** The command palette, the models observatory, Points and Connect & Sell, as people use them. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { Page } from "playwright";
import { MODEL, offering } from "../support.js";
import { TOP_BUYER, TOP_SELLER } from "../testnet.js";
import { button, context, field, forgive, net, openPage, openVault, origin, say, startDemo, walletAddress } from "./harness.js";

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

async function runCommand(page: Page, query: string, name: RegExp) {
  await page.keyboard.press("ControlOrMeta+k");
  await palette(page).getByRole("combobox").fill(query);
  await palette(page).getByRole("option", { name, selected: true }).waitFor();
  await page.keyboard.press("Enter");
}

/** What an empty chat cuts off or puts on top of its text. */
const misfits = (page: Page) => page.evaluate(() => {
  const found: string[] = [];
  const boxes = (selector: string) => [...document.querySelectorAll(selector)]
    .map(element => ({ name: element.textContent || element.className, box: element.getBoundingClientRect() }))
    .filter(({ box }) => box.width > 0);
  const page = document.querySelector(".conversation")!.getBoundingClientRect();
  const transcript = document.querySelector(".transcript")!;
  if (transcript.scrollHeight > transcript.clientHeight) found.push("the welcome scrolls");
  if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
  const texts = boxes(".hero > *, .composer");
  for (const [i, { name, box }] of texts.entries()) {
    if (box.left < page.left || box.right > page.right) found.push(`${name} sticks out`);
    if (texts.slice(i + 1).some(({ box: next }) => box.bottom > next.top + 0.5)) found.push(`${name} covers what is below it`);
  }
  const bar = boxes(".composer-controls button, .send");
  for (const [i, { name, box }] of bar.entries()) {
    if (bar.slice(i + 1).some(({ box: next }) => box.right > next.left + 0.5)) found.push(`${name} covers its neighbour`);
  }
  return found;
});

describe("the command palette", () => {
  test("opens by key and button, moves with the arrows and closes again", async () => {
    twoSellers();
    const page = await openPage();
    await page.getByText("2 GPUs online", { exact: true }).waitFor();
    await page.keyboard.press("ControlOrMeta+k");
    const options = palette(page).getByRole("option");
    const count = await options.count();
    assert.equal(count, 12);
    for (const group of ["Switch Model", "Navigate", "Actions"]) await palette(page).getByRole("group", { name: group }).waitFor();
    const selected = () => options.evaluateAll(all => all.findIndex(option => option.ariaSelected === "true"));
    assert.equal(await selected(), 0);
    await page.keyboard.press("ArrowDown");
    assert.equal(await selected(), 1);
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowUp");
    assert.equal(await selected(), count - 1);
    await page.keyboard.press("Escape");
    await palette(page).waitFor({ state: "detached" });

    await button(page, "Open command palette").click();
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
    await page.locator(".observatory").waitFor();
    assert.ok(await palette(page).isVisible());
  });

  test("switches the model, the view, the theme and encryption, and copies the proxy command", async () => {
    twoSellers();
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = await openPage();
    await page.getByText("2 GPUs online", { exact: true }).waitFor();

    await runCommand(page, "l4", new RegExp(MODEL));
    await page.getByTitle("Choose model").getByText(MODEL, { exact: true }).waitFor();
    await runCommand(page, "h100", new RegExp(LARGE));
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    await palette(page).waitFor({ state: "detached" });

    await runCommand(page, "points", /Points Explorer/);
    await page.getByRole("heading", { name: "Points explorer" }).waitFor();
    await palette(page).waitFor({ state: "detached" });

    const theme = () => page.evaluate(() => document.documentElement.dataset.theme);
    const before = await theme();
    await runCommand(page, "theme", /Toggle Dark\/Light Theme/);
    await palette(page).waitFor({ state: "detached" });
    assert.notEqual(await theme(), before);

    await runCommand(page, "require", /Toggle Require E2EE/);
    await palette(page).waitFor({ state: "detached" });
    await runCommand(page, "new chat", /New Chat/);
    await page.getByRole("switch", { name: "Require E2EE", checked: false }).waitFor();

    await runCommand(page, "proxy", /Copy Local E2EE Proxy Command/);
    await palette(page).getByRole("status").getByText(/^Proxy command copied\./).waitFor();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      "node dist/index.js v2-proxy --directory https://directory.0ai.run --require-e2ee --port 8787",
    );
    await page.keyboard.press("Escape");
    await runCommand(page, "vault", /Open Vault & Wallet/);
    await page.getByRole("dialog", { name: "Vault & Wallet" }).waitFor();
  });
});

describe("the chat cockpit", () => {
  test("the draft shows what it will cost with the model that was picked", async () => {
    const { large } = twoSellers();
    const page = await openPage();
    await page.getByTitle("Choose model").click();
    await models(page).getByRole("button", { name: /H100 TEE/ }).click();
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    const text = "How would you compare these two plans?";
    await page.getByLabel("Message", { exact: true }).fill(text);
    const tokens = Math.ceil(Buffer.byteLength(text) / 3);
    await page.getByText(`≈ ${tokens} tokens · ${Number(((tokens * 80) / 1_000).toPrecision(3))} µUSDC`).waitFor();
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
    await search.fill("l4");
    await search.press("Enter");
    await models(page).waitFor({ state: "detached" });
    await model.getByText(MODEL, { exact: true }).waitFor();
    assert.ok(await model.evaluate(element => element === document.activeElement));
    assert.equal(await message.inputValue(), "one");
    assert.equal(small.requests.length + large.requests.length, 0);
    assert.ok(await box.getByTitle("This model has no effort setting").isDisabled());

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
    await message.click();
    await levels.waitFor({ state: "detached" });
    await box.getByTitle("Reasoning effort: High").click();
    await levels.getByRole("button", { name: /^Auto/ }).click();
    await say(page, "two");
    assert.deepEqual(large.model.efforts, ["high", null]);
  });

  test("an empty chat fits its window, with nothing cut off or on top of its text", async () => {
    twoSellers();
    const page = await openPage();
    await page.getByText("2 GPUs online", { exact: true }).waitFor();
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
    const setup = page.getByRole("region", { name: "Wallet", exact: true });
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
    await setup.getByText(/^Delete the old demo wallet\?/).waitFor();
    await button(setup, "Cancel").click();
    assert.equal(await sealed(), before);

    await button(setup, "Start a new demo wallet").click();
    await button(setup, "Delete and start a new one").click();
    await setup.waitFor({ state: "detached" });
    assert.notEqual(await walletAddress(await openVault(page)), old);
  });

  test("the message box says whether the chat is encrypted, and the light holds still on request", async () => {
    net.addSeller({ encrypts: false });
    const page = await openPage();
    const moving = () => page.locator(".sc-rim").evaluate(rim =>
      rim.getAnimations({ subtree: true }).filter(animation => animation.playState === "running").length);
    await page.getByRole("switch", { name: "Require E2EE" }).click();
    await startDemo(page);
    const status = (text: string) => page.locator(".composer-bar").getByText(text, { exact: true });
    await status("Plaintext · Messages are unencrypted").waitFor();
    // On a phone such a status takes a line of its own, and leaves the other to the pickers.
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
    await runCommand(page, "require", /Toggle Require E2EE/);
    await status("E2EE unavailable · Choose an encrypted model").waitFor();
    await fits();
    await page.setViewportSize({ width: 1280, height: 720 });
    await runCommand(page, "require", /Toggle Require E2EE/);
    await status("Plaintext · Messages are unencrypted").waitFor();
    await page.getByLabel("Message", { exact: true }).fill("Pulse");
    assert.ok(await moving() > 0);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.waitForFunction(() => document.getAnimations().every(animation => animation.playState !== "running"));
    assert.equal(await moving(), 0);
    await page.waitForFunction(() => getComputedStyle(document.querySelector(".sc-rim canvas")!).opacity === "0");
    await page.getByLabel("Message", { exact: true }).fill("");
    assert.equal(await moving(), 0);
    net.addSeller();
    await page.reload();
    await page.locator(".composer-bar").getByText("End-to-end encrypted", { exact: true }).waitFor();
  });

  test("setup names its seven steps, and the vault has the faucet and copies the address", async () => {
    net.faucet = "limited";
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    const page = await openPage();
    await button(page, "Start Private Chat in 10s").click();
    const progress = page.locator('[data-step="needs_manual_faucet"]');
    await progress.waitFor();
    assert.deepEqual(await progress.locator(".stages li").allInnerTexts(),
      ["Keygen", "Friendbot", "Trustline", "0.25 USDC Drip", "Vault Deposit", "Session Key", "E2EE Ready"]);
    const address = (await page.getByText(/^G[A-Z2-7]{55}$/).textContent())!;
    net.accounts.get(address)!.usdc = 200_000_000n;
    await button(page, "Resume setup").click();
    await page.getByRole("region", { name: "Wallet", exact: true }).waitFor({ state: "detached" });
    const vault = await openVault(page);
    assert.equal(await vault.getByRole("link", { name: "Circle Testnet Faucet" }).getAttribute("href"), "https://faucet.circle.com");
    assert.equal(await walletAddress(vault), address);
    await button(vault, "Copy Stellar address").click();
    await vault.getByTitle("Copied", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), address);
    await button(vault, "Close drawer").click();
    await page.getByRole("link", { name: "Points", exact: true }).click();
    await button(page, "My Wallet").click();
    assert.equal(await page.getByLabel("Stellar address", { exact: true }).inputValue(), address);
    await page.getByRole("region", { name: "Look up an account" }).getByTitle(address, { exact: true }).waitFor();
    forgive(/status of 429 .*\/v1\/testnet\/faucet\)/);
  });

  test("the sidebar searches, counts and folds, and stays folded", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await say(page, "first question");
    await button(page, "New chat").click();
    await say(page, "second one");
    const threads = page.getByRole("list", { name: "Chats" });
    await threads.getByText("0.000001 USDC").or(threads.getByText("0.000002 USDC")).first().waitFor();
    await threads.getByText("1 turn", { exact: true }).first().waitFor();
    await page.getByLabel("Search chats").fill("first");
    await button(page, "second one").waitFor({ state: "detached" });
    await button(page, "first question").click();
    await page.getByText("You said: first question").waitFor();
    await button(page, "Collapse sidebar").click();
    await threads.waitFor({ state: "detached" });
    await page.getByRole("switch", { name: "Require E2EE", checked: true }).waitFor();
    await page.reload();
    await button(page, "Expand sidebar").click();
    await button(page, "second one").waitFor();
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
    const loaded = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...new Set([...document.fonts].filter(font => font.status === "loaded").map(font => font.family.replaceAll('"', "")))];
    });
    assert.deepEqual(loaded.sort(), ["Inter", "Plex"]);
    assert.ok(fonts.length >= 2 && fonts.every(url => url.startsWith(`${origin}/starcast/`) && url.endsWith(".woff2")), String(fonts));
  });
});

describe("the models observatory", () => {
  test("shows cards and a matrix, and filters both", async () => {
    twoSellers();
    const page = await openPage();
    await page.getByRole("link", { name: "Models", exact: true }).click();
    const cards = page.getByRole("list", { name: "Models" }).getByRole("listitem");
    await cards.nth(1).waitFor();
    assert.equal(await cards.count(), 2);
    await page.getByRole("img", { name: "Secret Shopper score: 90%" }).first().waitFor();
    await button(page, "TEE").click();
    await cards.nth(1).waitFor({ state: "detached" });
    await cards.getByRole("heading", { name: LARGE }).waitFor();
    await button(page, "Matrix").click();
    const rows = page.getByRole("table").getByRole("row");
    assert.equal(await rows.count(), 2);
    await rows.nth(1).getByText("TEE", { exact: true }).waitFor();
    await button(page, "TEE").click();
    await rows.nth(2).waitFor();
    await page.getByLabel("Search models, sellers or GPUs").fill("h100");
    await rows.nth(2).waitFor({ state: "detached" });
    await page.getByLabel("Search models, sellers or GPUs").fill("nothing like this");
    await page.getByRole("status").getByText("No models match these filters.").waitFor();
    await button(page, "Clear filters").click();
    await rows.nth(2).waitFor();
    await page.reload();
    await rows.nth(2).waitFor();
  });

  test("the estimator follows its presets and sliders, and says what a model cannot take", async () => {
    twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#models`);
    const estimator = page.getByRole("region", { name: "Token cost estimator" });
    const cost = (name: string) => estimator.getByRole("listitem").filter({ hasText: name });
    await cost(LARGE).getByText("$0.00308", { exact: true }).waitFor();
    await cost("Frontier API").getByText("$0.108", { exact: true }).waitFor();
    await cost("Frontier API").getByText("Reference benchmark").waitFor();
    await cost(MODEL).getByText("Too long for its context window").waitFor();
    await button(page, "Quick Chat").click();
    await cost(MODEL).getByText("$0.0002", { exact: true }).waitFor();
    assert.match((await estimator.getByRole("listitem").first().textContent())!, new RegExp(MODEL));
    await button(page, "Agent Loop").click();
    await cost(LARGE).getByText("$0.0095", { exact: true }).waitFor();
    // All of the input from the cache: 100,000 x 5 + 15,000 x 450 nanodollars.
    await estimator.getByRole("slider", { name: "Cache hit" }).press("End");
    await cost(LARGE).getByText("$0.00725", { exact: true }).waitFor();
  });

  test("the drawer shows the signed manifest and starts a chat on that GPU", async () => {
    const { large } = twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#models`);
    await button(page, `Inspect node ${LARGE}`).click();
    const drawer = page.getByRole("dialog", { name: "Inspect node" });
    await drawer.getByText("Ed25519 signature verified").waitFor();
    const manifest = large.manifest();
    for (const value of [manifest.seller_address, manifest.seller_ed25519_pk, manifest.encryption_x25519_pk!]) {
      await drawer.getByTitle(value, { exact: true }).waitFor();
    }
    await button(drawer, "Copy X25519 public key").waitFor();
    assert.equal(await field(drawer, "Context window").textContent(), "262,144 tokens");
    assert.equal(await field(drawer, "Pass rate").textContent(), "90% (9/10)");
    assert.equal(await field(drawer, "Quantization").textContent(), "FP8");
    const report = drawer.getByRole("link", { name: "Open report" });
    assert.equal(await report.getAttribute("href"), "https://example.com/attestation");
    assert.equal(await report.getAttribute("rel"), "noreferrer noopener");
    await button(drawer, "Chat on this GPU").click();
    await drawer.waitFor({ state: "detached" });
    await page.getByTitle("Choose model").getByText(LARGE, { exact: true }).waitFor();
    await page.getByLabel("Message", { exact: true }).waitFor();
  });
});

describe("points and selling", () => {
  test("the epoch shows its progress, and reasons come in words", async () => {
    const page = await context.newPage();
    await page.clock.setFixedTime(1_798_243_919_000);
    await page.goto(`${origin}/#points`);
    const epoch = page.getByRole("region", { name: "Epoch overview" });
    await epoch.getByText("1d 23h remaining").waitFor();
    await epoch.getByText("71.5% elapsed").waitFor();
    assert.equal(await epoch.getByRole("progressbar", { name: "Epoch progress" }).getAttribute("aria-valuenow"), "71");
    await button(epoch, "Copy audit hash").waitFor();
    const mechanics = page.getByRole("region", { name: "How points work" });
    for (const name of ["Verified Uptime", "Honest Metered Volume", "Anti-Sybil & Wash-Trade Guards"]) {
      await mechanics.getByRole("heading", { name, exact: true }).waitFor();
    }
    await page.getByText("Starcast Points track loyalty and reputation and have no monetary value.", { exact: true }).waitFor();

    await page.getByRole("table", { name: "Leaderboard" }).getByRole("button", { name: TOP_SELLER.slice(0, 5) }).first().click();
    await page.getByText("Micro-channel filter", { exact: true }).waitFor();
    await page.getByText("4 channels not counted as a seller").waitFor();
    assert.ok(!(await page.locator("body").innerText()).includes("micro_channel_spam"));

    await page.getByRole("combobox", { name: "Epoch" }).selectOption("2026-W51");
    await epoch.locator("strong").getByText("Finalized", { exact: true }).waitFor();
    await epoch.getByText("100% elapsed").waitFor();
  });

  test("an epoch without a ranking invites people in", async () => {
    net.trouble = call => /^\/v1\/epochs\/2026-W52\/leaderboard$/.test(call) ? Response.json({
      notice: "", epoch_id: "2026-W52", status: "active", history_complete: true, audit_hash: "35".repeat(32), role: "seller", total: 0, entries: [],
    }) : undefined;
    const page = await openPage();
    await page.goto(`${origin}/#points`);
    await page.getByText("No sellers ranked yet", { exact: true }).waitFor();
    await page.getByRole("link", { name: "Sell your GPU", exact: true }).click();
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
    await page.goto(`${origin}/#points`);
    const board = page.getByRole("table", { name: "Leaderboard" });
    await board.getByText("Forfeited", { exact: true }).waitFor();
    await board.getByRole("button", { name: seller.slice(0, 5) }).first().click();
    const lookup = page.getByRole("region", { name: "Look up an account" });
    await lookup.getByText("Epoch forfeited", { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /flag\.|must be an integer|quality_below_minimum/);

    await page.getByRole("link", { name: "Connect & Sell", exact: true }).click();
    const check = page.getByRole("region", { name: "Check My Seller Node" });
    await check.getByTitle(seller, { exact: true }).click();
    await check.getByText("Epoch forfeited", { exact: true }).waitFor();
    await check.getByText("Directory Listed: passed").waitFor();
    // The page cannot tell, so it must not call it a failure or blame the service.
    await check.getByText("Points Indexed: not known yet").waitFor();
    assert.doesNotMatch(await page.locator("body").innerText(), /flag\.|must be an integer|didn’t answer/);
    // Another account still loads.
    await check.getByLabel("Stellar address or seller public key").fill(TOP_BUYER);
    await button(check, "Check").click();
    await check.getByText("Micro-channel filter", { exact: true }).waitFor();
  });

  test("the configurator writes the model into each snippet", async () => {
    twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#connect`);
    const model = page.getByRole("combobox", { name: "Model" });
    const command = page.locator(".buyer-setup .command code").last();
    // Only one of the two speaks Anthropic's protocol.
    await command.getByText(`claude --model ${LARGE}`).waitFor();
    assert.deepEqual(await model.getByRole("option").allTextContents(), [LARGE]);
    await button(page, "cURL").click();
    await model.selectOption(MODEL);
    const code = page.locator(".code-block pre code");
    await code.getByText(`"model": "${MODEL}"`).waitFor();
    assert.match((await code.textContent())!, /^curl http:\/\/127\.0\.0\.1:8787\/v1\/chat\/completions /);
    await button(page, "OpenAI SDK").click();
    await code.getByText(`model: "${MODEL}"`).waitFor();
    await button(page, "Sell Your GPU").click();
    await page.locator(".buyer-setup").waitFor({ state: "detached" });
    await page.locator(".seller-setup").waitFor();
  });

  test("Connect & Sell fits its steps beside each other, and stacks them on a phone", async () => {
    const { large } = twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#connect`);
    await page.getByTitle(large.signer.stellarAddress, { exact: true }).waitFor();
    const layout = () => page.evaluate(() => {
      const scroller = document.querySelector(".page-scroll")!;
      const edge = document.querySelector(".connect-page")!.getBoundingClientRect().right;
      const boxes = (part: string) => [...document.querySelectorAll(`${part} .guide > li`)].map(step => step.getBoundingClientRect());
      const beside = (a: DOMRect, b: DOMRect) => a.right <= b.left && Math.abs(a.top - b.top) < 1;
      const [buyer, seller] = [boxes(".buyer-setup"), boxes(".seller-setup")];
      return {
        beside: [beside(buyer[0]!, buyer[2]!), beside(seller[0]!, seller[1]!)],
        inOrder: seller.slice(2).every((step, i) => step.top >= seller[i + 1]!.bottom),
        sticksOut: [...document.querySelectorAll(".connect-page :is(h2, h3, p, dd, button:not(.tool-tabs *), .command, .plate)")]
          .filter(element => element.getBoundingClientRect().right > edge + 1).map(element => element.textContent),
        sideways: scroller.scrollWidth > scroller.clientWidth,
        cutOff: [...document.querySelectorAll(".revenue dd")].filter(value => {
          const text = document.createRange();
          text.selectNodeContents(value);
          return text.getBoundingClientRect().right > value.closest(".revenue")!.getBoundingClientRect().right + 1;
        }).map(value => value.textContent),
        labelHeights: new Set([...document.querySelectorAll(".earnings-fields label > span:first-child")].map(label => label.getBoundingClientRect().height)).size,
        screens: scroller.scrollHeight / scroller.clientHeight,
      };
    });
    const sizes = [[1680, 930], [1280, 800], [1180, 800], [1120, 800], [1100, 800], [1024, 768], [390, 844], [340, 700]] as const;
    const check = async () => {
      for (const [width, height] of sizes) {
        await page.setViewportSize({ width, height });
        const { screens, ...rest } = await layout();
        const wide = width >= 1100;
        assert.deepEqual(rest, { beside: [wide, wide], inOrder: true, sticksOut: [], sideways: false, cutOff: [], labelHeights: 1 }, `${width} x ${height}`);
        if (width === 1680) assert.ok(screens < 1.5, `${screens} screens`);
      }
    };
    await check();
    // The largest numbers that the fields take.
    for (const [label, value] of [["Input price", "1000"], ["Output price", "1000"], ["Daily volume", "100000"]] as const) {
      await page.getByLabel(label).fill(value);
    }
    await check();
  });

  test("the earnings estimator calculates live and writes the command", async () => {
    twoSellers();
    const page = await openPage();
    await page.goto(`${origin}/#connect`);
    const estimator = page.getByRole("region", { name: "Earnings estimator" });
    const command = estimator.locator(".command code");
    await field(estimator, "Per month").getByText("7.02 USDC").waitFor();
    assert.equal(await field(estimator, "Per year").textContent(), "85.41");
    assert.equal(await field(estimator, "Points per week").textContent(), "420");
    await button(estimator, "H100 80GB TEE").click();
    assert.equal(await command.textContent(), "node cli/dist/index.js sell --price-in 80 --price-out 450");
    await estimator.getByText("TEE tier, points × 1.25").waitFor();
    await estimator.getByLabel("Output price").fill("0.9");
    await estimator.getByLabel("Daily volume").fill("10");
    assert.equal(await command.textContent(), "node cli/dist/index.js sell --price-in 80 --price-out 900");
    // 10M x (0.75 x 0.08 + 0.25 x 0.90) less 2.5%.
    await field(estimator, "Per day").getByText("2.78", { exact: true }).waitFor();
    await estimator.getByText(/above the directory average/).waitFor();
    await estimator.getByLabel("Input price").fill("cheap");
    await estimator.getByRole("status").getByText("Enter a number for the input price.").waitFor();
    assert.equal(await command.count(), 0);
  });

  test("a seller sees what is right and what is missing", async () => {
    const { large } = twoSellers();
    const plain = net.addSeller({ encrypts: false });
    const page = await openPage();
    await page.goto(`${origin}/#connect`);
    const check = page.getByRole("region", { name: "Check My Seller Node" });
    const results = check.getByRole("list", { name: "Diagnostics" }).getByRole("listitem");
    await check.getByTitle(large.signer.stellarAddress, { exact: true }).click();
    for (const name of ["Directory Listed", "E2EE Key Verified", "Secret-Shopper Probe", "Points Indexed"]) {
      await results.getByText(`${name}: passed`).waitFor();
    }
    await check.getByRole("heading", { name: LARGE }).waitFor();
    await check.getByText("Micro-channel filter", { exact: true }).waitFor();
    assert.ok(!(await check.innerText()).includes("micro_channel_spam"));

    await check.getByTitle(plain.signer.stellarAddress, { exact: true }).click();
    await results.getByText("E2EE Key Verified: failed").waitFor();
    const input = check.getByLabel("Stellar address or seller public key");
    await input.fill(TOP_SELLER);
    await button(check, "Check").click();
    await results.getByText("Directory Listed: failed").waitFor();
    await input.fill("not an address");
    await button(check, "Check").click();
    await check.getByText("Enter a Stellar G address or a 64-character public key in hex.").waitFor();
  });
});
