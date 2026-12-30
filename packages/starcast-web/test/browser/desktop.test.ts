import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import type { Page } from "playwright";
import { waitFor } from "../support.js";
import * as h from "./desktop_harness.js";
import { button, command, message, openApp, purse, say, setUp, sheet } from "./desktop_harness.js";

const deposits = () => h.net.writes.filter((write) => write === "deposit").length;
const balance = (page: Page, usdc: string) => purse(page).getByText(`${usdc} USDC`, { exact: true }).waitFor();
/** USDC that somebody sends to the account. */
const arrive = (address: string, stroops: bigint) => {
  const account = h.net.accounts.get(address)!;
  account.usdc = (account.usdc ?? 0n) + stroops;
};
/** A wallet that finished its setup in an earlier run, opened again. */
async function openReady(stroops?: bigint): Promise<{ page: Page; address: string }> {
  const address = h.giveWallet(stroops);
  const page = await openApp();
  await purse(page).getByText(/\d USDC/).waitFor();
  return { page, address };
}

describe("the first start", () => {
  test("a hosted seller shows the upstream route before a message leaves the desktop", async () => {
    const seller = h.net.addSeller();
    seller.offered = { ...seller.offered, service_id: "claude-opus-5.5", aliases: ["starcast/hosted/partner/claude-opus-5.5"] };
    const { page } = await openReady();
    await page.getByText("partner", { exact: true }).waitFor();
    assert.deepEqual(seller.model.prompts, []);
  });

  test("goes from one button to a paid reply", async () => {
    const seller = h.net.addSeller();
    const page = await openApp();
    await page.getByRole("heading", { name: "Set up Starcast" }).waitFor();
    assert.equal(await page.getByRole("button").count(), 1);
    // Return is enough.
    await page.keyboard.press("Enter");
    await balance(page, "0.25");
    assert.deepEqual(h.net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module", "deposit"]);
    await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");

    const reply = await say(page, "Hello over there, friend");
    assert.deepEqual(seller.model.prompts, ["Hello over there, friend"]);
    await button(reply, /0\.0+\d+ USDC/).waitFor();
    await balance(page, "0.20");
    assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Hello over there, friend");
    // Encrypted on the way, and no key ever came to the page.
    assert.ok(!seller.requests.some(({ body }) => body.includes("friend")));
    const stored = await h.everythingStored(page);
    assert.doesNotMatch(stored, /demo_wallet|S[A-Z2-7]{55}/);
    assert.ok(stored.endsWith("[]]"), "the page keeps no database");
    await waitFor(() => !h.app.isBusy, "the app may close");

    // Everything is there after a restart, and nothing is set up twice.
    const writes = h.net.writes.length;
    await page.close();
    const again = await openApp();
    await balance(again, "0.20");
    await button(again, "Hello over there, friend").click();
    await again.getByText("You said: Hello over there, friend").waitFor();
    assert.equal(h.net.writes.length, writes);
  });

  test("waits for money when there is no free USDC, and goes on by itself", async () => {
    h.net.addSeller();
    h.net.faucet = "limited";
    const page = await openApp();
    await button(page, "Set Up").click();
    await page.getByRole("heading", { name: "Add test USDC" }).waitFor();
    const address = h.app.key!.publicKey();
    await page.getByText(address).waitFor();
    assert.match((await page.getByRole("link", { name: "Open Circle’s Faucet" }).getAttribute("href"))!, /^https:\/\/faucet\.circle\.com/);
    assert.equal(deposits(), 0);
    arrive(address, 10_000_000n);
    await balance(page, "1.00");
    await say(page, "Hello");
  });

  test("can be left for later, with a way back", async () => {
    const seller = h.net.addSeller();
    h.net.faucet = "limited";
    const page = await openApp();
    await button(page, "Set Up").click();
    await button(page, "Do this later").click();
    await message(page).fill("Hello");
    assert.equal(await button(page, "Send").isDisabled(), true);
    await button(page, "Add Funds…").click();
    await button(page, "Do this later").click();
    assert.equal(await message(page).inputValue(), "Hello");
    assert.deepEqual(seller.model.prompts, []);
    await page.reload();
    await button(page, "Set Up…").click();
    await page.getByRole("heading", { name: "Add test USDC" }).waitFor();
  });

  test("says what went wrong and goes on where it stopped", async () => {
    h.net.addSeller();
    let isDown = true;
    h.net.trouble = (call) => (isDown && call === "/" ? "offline" : undefined);
    const page = await openApp();
    await button(page, "Set Up").click();
    await page.getByRole("alert").waitFor();
    isDown = false;
    await button(page, "Try Again").click();
    await balance(page, "0.25");
  });
});

describe("the wallet", () => {
  test("that the keychain keeps shut can be tried again, and nothing is made in its place", async () => {
    h.net.addSeller();
    const address = h.giveWallet();
    h.app.isLocked = true;
    const page = await openApp();
    await page.getByRole("heading", { name: "Your wallet didn’t open" }).waitFor();
    h.app.isLocked = false;
    await button(page, "Try Again").click();
    await balance(page, "0.25");
    assert.equal(h.app.key!.publicKey(), address);
  });

  test("takes in what arrives, once, and says so when that fails", async () => {
    h.net.addSeller();
    const { page, address } = await openReady();
    await purse(page).click();
    await button(page, "Add Funds…").click();
    await sheet(page, "Add funds").getByText(address).waitFor();
    let attempts = 0;
    let isDown = true;
    h.net.trouble = (call) => {
      if (!isDown || call !== "deposit") return undefined;
      attempts += 1;
      return "offline";
    };
    arrive(address, 5_000_000n);
    await sheet(page, "Add funds").getByText(/couldn’t be added/).waitFor();
    const after = attempts;
    assert.ok(after > 0);
    await page.waitForTimeout(6_000);
    assert.equal(attempts, after, "it is not tried again by itself");
    isDown = false;
    await button(sheet(page, "Add funds"), "Try Again").click();
    await sheet(page, "Add funds").getByText("0.50 USDC added.").waitFor();
    await button(page, "Done").click();
    await balance(page, "0.75");
    assert.equal(deposits(), 1);
  });

  test("gives back what the user withdraws and leaves it there", async () => {
    h.net.addSeller();
    const { page, address } = await openReady();
    await purse(page).click();
    await button(page, "Withdraw…").click();
    const dialog = sheet(page, "Withdraw");
    await dialog.getByRole("textbox").fill("9");
    await dialog.getByRole("textbox").press("Enter");
    await dialog.getByText("You can withdraw up to 0.25 USDC.").waitFor();
    await dialog.getByRole("textbox").fill("0.1");
    await dialog.getByRole("textbox").press("Enter");
    await dialog.getByText(/0\.10 USDC moved from your chat balance to your wallet/).waitFor();
    assert.equal(h.net.accounts.get(address)!.usdc, 1_000_000n);
    await button(dialog, "Show Secret Key…").click();
    await waitFor(() => h.app.secretShown === 1, "the app shows the key");
    await button(dialog, "Done").click();
    await balance(page, "0.15");

    // The account is read again after this. Only the new money goes into the balance.
    await purse(page).click();
    await button(page, "Add Funds…").click();
    arrive(address, 3_000_000n);
    await sheet(page, "Add funds").getByText("0.30 USDC added.").waitFor();
    assert.equal(h.net.accounts.get(address)!.usdc, 1_000_000n);
    await button(page, "Done").click();
    await balance(page, "0.45");

    await purse(page).click();
    await button(page, "Withdraw…").click();
    await button(dialog, "Add to Chat Balance").click();
    await balance(page, "0.55");
    assert.equal(h.net.accounts.get(address)!.usdc, 0n);
  });

  test("is deleted only after the app has asked, and after open payments are settled", async () => {
    h.net.addSeller();
    // Deliver a resize that was queued while the conversation was still on screen.
    type ChatWindow = typeof window & { deliverLastResize: () => void };
    await h.context.addInitScript(() => {
      window.ResizeObserver = class extends ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          super(callback);
          const observe = this.observe.bind(this);
          this.observe = (target, options) => {
            if (target.matches(".talk")) (window as ChatWindow).deliverLastResize = () => callback([], this);
            observe(target, options);
          };
        }
      };
    });
    const page = await openApp();
    await setUp(page);
    await say(page, "Hello");
    await command(page, { type: "settings" });
    await page.getByRole("tab", { name: "Wallet" }).click();
    h.app.answer = false;
    await button(page, "Delete…").click();
    await waitFor(() => h.app.removalsAsked === 1, "the app asks");
    assert.ok(h.app.key);
    await button(page, "Done").click();
    await balance(page, "0.2499");
    await command(page, { type: "settings" });
    await page.getByRole("tab", { name: "Wallet" }).click();
    h.app.answer = true;
    await button(page, "Delete…").click();
    await page.getByRole("heading", { name: "Set up Starcast" }).waitFor();
    await page.evaluate(() => (window as ChatWindow).deliverLastResize());
    assert.equal(h.app.key, null);
  });

  test("leaves alone what another key and an earlier version stored", async () => {
    h.net.addSeller();
    const [buyer, sellerAddress] = [Keypair.random().publicKey(), Keypair.random().publicKey()];
    const other = {
      "starcast.v2.demo_state": "ready",
      "starcast.v2.demo_wallet": "enc.v1.something",
      [`starcast.v2.channel.${"ab".repeat(32)}`]: JSON.stringify({
        channelIdHex: "ab".repeat(32), buyer, signingKeyHex: "cd".repeat(32),
        sellerPk: "ef".repeat(32), sellerAddress, deadlineLedger: 5, createdAtUnix: 1,
      }),
    };
    await h.context.addInitScript((items) => {
      if (location.protocol === "http:") for (const [key, value] of Object.entries(items)) localStorage.setItem(key, value);
    }, other);
    const page = await openApp();
    await setUp(page);
    await say(page, "Hello");
    await waitFor(() => h.app.menu?.canSettle === true, "the menu offers it");
    await command(page, { type: "settle" });
    await page.getByText(/^Closed\. The seller reports/).first().waitFor();
    assert.deepEqual(
      await page.evaluate((keys) => Object.fromEntries(keys.map((key) => [key, localStorage.getItem(key)])), Object.keys(other)),
      other,
    );
  });
});

describe("a chat", () => {
  test("stops, keeps the app open meanwhile, and is paid with the next message", async () => {
    const seller = h.net.addSeller();
    const { page } = await openReady();
    seller.model.behaviour = "hangs";
    await message(page).fill("Hello");
    await message(page).press("Enter");
    await page.getByText("You said:").waitFor();
    await waitFor(() => h.app.isBusy && h.app.menu?.isReplying === true, "the app knows of the reply");
    // Even while a sheet is open.
    await command(page, { type: "settings" });
    await sheet(page, "Settings").waitFor();
    await command(page, { type: "stop-reply" });
    await button(page, "Done").click();
    await page.getByText(/^Stopped\./).waitFor();
    await waitFor(() => !h.app.isBusy, "the app may close");
    assert.deepEqual(h.app.notes, []);
    seller.model.behaviour = "good";
    await say(page, "Again");
    await waitFor(() => h.app.notes.length === 1, "the app tells of the reply");
    assert.doesNotMatch(JSON.stringify(h.app.notes), /Again|Hello/);
  });

  test("that is deleted while it gets a reply still pays its seller", async () => {
    const seller = h.net.addSeller();
    const { page } = await openReady();
    seller.model.behaviour = "hangs";
    await message(page).fill("Hello");
    await message(page).press("Enter");
    await page.getByText("You said:").waitFor();
    await command(page, { type: "delete-chat" });
    await button(sheet(page, "Delete “Hello”?"), "Delete").click();
    await waitFor(() => !h.app.isBusy && h.app.menu?.canSettle === true, "the reply ends and can be settled");
    await command(page, { type: "settle" });
    await page.getByText(/^Closed\. The seller reports 0\.0+[1-9]\d* USDC\.$/).waitFor();
  });

  test("that failed says so and can be sent again", async () => {
    const seller = h.net.addSeller();
    const { page } = await openReady();
    seller.model.behaviour = "breaks_off";
    await message(page).fill("Hello");
    await message(page).press("Enter");
    await page.getByRole("alert").waitFor();
    seller.model.behaviour = "good";
    await button(page, "Edit and Send Again").click();
    assert.equal(await message(page).inputValue(), "Hello");
    await say(page, "Hello");
  });

  test("shows what it cost, settles, and saves its receipts", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    const reply = await say(page, "Hello");
    await button(reply, /USDC/).click();
    const details = page.getByRole("complementary", { name: "Details" });
    await details.getByText("0.05 USDC").waitFor();
    await details.getByText("Encrypted", { exact: true }).waitFor();
    await button(details, "Pay Sellers and Close Channels").click();
    await details.getByText(/^Closed\. The seller reports 0\.0+\d+ USDC\.$/).waitFor();
    await details.getByText("Check final payments and refunds in Activity.").waitFor();
    await details.getByText("0.00 USDC").waitFor();
    await balance(page, "0.2499");
    await button(details, "Save Receipts…").click();
    await waitFor(() => h.app.files.length === 1, "the file is saved");
    assert.equal(h.app.files[0]!.name, "Receipts for Hello.json");
    assert.equal(JSON.parse(h.app.files[0]!.text).receipts.length, 1);
  });

  test("draws formulas with what the web view has, without a style or a font that the policy refuses", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    await message(page).fill("Euler wrote $e^{i\\pi} + 1 = 0$ and\n\n$$\\frac{a}{b}$$\n\nbut not $\\frac{1$");
    await message(page).press("Enter");
    const reply = page.locator('[data-role="assistant"][data-status="complete"]');
    await reply.locator("div.math mfrac").waitFor();
    assert.equal(await reply.locator("span.math math annotation").textContent(), "e^{i\\pi} + 1 = 0");
    assert.equal(await reply.locator(".math-raw").textContent(), "$\\frac{1$");
    assert.equal(await reply.locator(".math [style], .katex-html").count(), 0);
    const { width, height } = (await reply.locator("mfrac").boundingBox())!;
    assert.ok(width > 0 && height > 15, "the fraction has a line between its two parts");
  });

  test("has a place for sellers that are gone, a directory that is down, and an empty balance", async () => {
    const { page } = await openReady();
    await page.getByText("No models are available right now").waitFor();
    h.net.addSeller();
    await page.close();
    h.net.trouble = (call) => (call.includes("offerings") || call.includes("directory") ? "offline" : undefined);
    const down = await openApp();
    await button(down, /Try Again|Reload/).first().waitFor();
    h.net.trouble = () => undefined;
    await button(down, /Try Again|Reload/).first().click();
    await down.getByText("Qwen3-8B").waitFor();
    await down.close();
    // Withdraws all of it.
    const last = await openApp();
    await purse(last).click();
    await button(last, "Withdraw…").click();
    await button(sheet(last, "Withdraw"), "All").click();
    await button(sheet(last, "Withdraw"), "Withdraw").click();
    await button(last, "Done").click();
    await last.getByText("No balance left for replies.").waitFor();
    await button(last, "Add Funds…").click();
    await sheet(last, "Add funds").waitFor();
  });
});

describe("desktop market and activity", () => {
  const history = async (page: Page) => {
    await button(page, "Activity").click();
    const activity = sheet(page, "Activity");
    await activity.waitFor();
    return activity;
  };

  test("checks the full draft and output limit, keeps a declined draft, and only sends after a new review", async () => {
    const seller = h.net.addSeller();
    const output: number[] = [];
    const infer = seller.model.infer.bind(seller.model);
    seller.model.infer = async function* (request, signal) {
      output.push(request.max_output_tokens);
      yield* infer(request, signal);
    };
    const { page } = await openReady();
    const text = "keep this unsent";
    await message(page).fill(text);
    const quote = page.getByLabel("Price of this request");
    await quote.getByText(/^Max 0\./).waitFor();
    await quote.getByText("Hold up to 0.05 USDC").waitFor();
    await button(page, "Price & Limit…").click();
    const price = sheet(page, "Price and limit");
    await price.getByText(seller.signer.stellarAddress).waitFor();
    const limit = price.getByRole("spinbutton", { name: "Output limit" });
    await limit.fill("8193");
    await price.getByText(/Choose a smaller output limit/).waitFor();
    await button(price, "Done").click();
    assert.ok(await button(page, "Send").isDisabled());
    await button(page, "Price & Limit…").click();
    await limit.fill("72");
    await price.getByText("Maximum extra reserve").waitFor();
    await button(price, "Done").click();
    await quote.getByText("72 output limit").waitFor();
    const signed = [...h.app.signed];
    seller.offered = { ...seller.offered, pricing_nusd: { ...seller.offered.pricing_nusd, output: 450 } };
    await message(page).press("Enter");
    await page.getByText(/The signed offer changed/).waitFor();
    await button(page, "Review Changes…").waitFor();
    assert.equal(await message(page).inputValue(), text);
    assert.ok(await button(page, "Send").isDisabled());
    assert.deepEqual(h.app.signed, signed);
    assert.deepEqual(output, []);
    await button(page, "Review Changes…").click();
    await price.getByText("$0.08 / $0.45", { exact: true }).waitFor();
    await button(price, "Accept New Terms").click();
    assert.deepEqual(output, []);
    await say(page, text);
    assert.deepEqual(output, [72]);
    assert.deepEqual(seller.model.prompts, [text]);

    // Restore the saved review, not the terms of the first listing seen on relaunch.
    seller.offered = { ...seller.offered, pricing_nusd: { ...seller.offered.pricing_nusd, output: 475 } };
    await page.reload();
    await purse(page).waitFor();
    await button(page, text).click();
    await quote.getByText("72 output limit").waitFor();
    await message(page).fill("Review before continuing");
    await button(page, "Review Changes…").waitFor();
    await message(page).press("Enter");
    assert.equal(await message(page).inputValue(), "Review before continuing");
    assert.deepEqual(output, [72]);
    await button(page, "Review Changes…").click();
    await price.getByText("$0.08 / $0.475", { exact: true }).waitFor();
    await button(price, "Accept New Terms").click();
    await say(page, "Review before continuing");
    assert.deepEqual(output, [72, 72]);
  });

  test("a seller switch through the native menu carries the draft but withholds earlier turns", async () => {
    const first = h.net.addSeller();
    const other = h.net.addSeller();
    const prompts: number[] = [];
    const infer = other.model.infer.bind(other.model);
    other.model.infer = async function* (request, signal) {
      prompts.push(request.messages.length);
      yield* infer(request, signal);
    };
    const { page } = await openReady();
    const choose = (key: string) => command(page, { type: "select-model", id: h.app.menu!.models.find(m => m.id.startsWith(key))!.id });
    await waitFor(() => h.app.menu?.models.length === 2, "the menu has both signed offers");
    await choose(first.signer.publicKeyHex);
    await say(page, "private first conversation");
    await message(page).fill("ask the other seller");
    await choose(other.signer.publicKeyHex);
    await button(page, "Review Changes…").waitFor();
    assert.equal(await message(page).inputValue(), "ask the other seller");
    assert.equal(await page.locator('[data-role="user"]').count(), 0);
    await message(page).press("Enter");
    assert.deepEqual(prompts, []);
    await button(page, "Review Changes…").click();
    await sheet(page, "Price and limit").getByText(other.signer.stellarAddress).waitFor();
    await button(page, "Accept New Terms").click();
    await say(page, "ask the other seller");
    assert.deepEqual(prompts, [1]);
    assert.deepEqual(first.model.prompts, ["private first conversation"]);
  });

  test("signed bills, exact reply navigation, redacted metadata, and the separate plaintext history controls", async () => {
    const seller = h.net.addSeller();
    await h.newContext({ viewport: { width: 760, height: 520 } });
    const { page } = await openReady();
    const privacy = async () => {
      await command(page, { type: "settings" });
      await page.getByRole("tab", { name: "Privacy" }).click();
      return sheet(page, "Settings");
    };
    const settings = await privacy();
    await settings.getByRole("switch", { name: "Keep signed bills" }).click();
    await button(settings, "Done").click();
    const reply = await say(page, "private marker one");
    const target = await reply.getAttribute("data-turn");
    await say(page, "private marker two");
    await page.reload();
    await purse(page).waitFor();
    const activity = await history(page);
    const rows = activity.getByRole("navigation", { name: "Requests" }).getByRole("button");
    await rows.nth(1).click();
    await activity.getByText("Seller signature verified").waitFor();
    await activity.getByText("Encrypted", { exact: true }).waitFor();
    assert.doesNotMatch(await activity.innerText(), /processing undeclared|can read/i);
    await activity.getByText("Request charge").waitFor();
    await activity.getByText("Open", { exact: true }).waitFor();
    const overflow = await activity.locator(".activity-body, .activity-detail, nav, section, footer").evaluateAll(
      els => els.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className));
    assert.deepEqual(overflow, []);
    await activity.getByRole("searchbox").fill(seller.signer.stellarAddress);
    assert.equal(await rows.count(), 2);
    await button(activity, "Save Activity…").click();
    await waitFor(() => h.app.files.length === 1, "the system saves the activity file");
    const exported = h.app.files[0]!.text;
    assert.doesNotMatch(exported, /private|marker|channel_id|request_id|authorization|signature|hash|[a-f0-9]{64}/);
    const requests = JSON.parse(exported).requests;
    assert.equal(requests.length, 2);
    assert.equal(requests[0].client, "desktop");
    assert.equal(requests[0].status, "authorized");
    assert.ok(BigInt(requests[0].turn_nusd) > 0n);
    await button(activity, "Open Chat").click();
    await page.locator("[data-turn]:focus").waitFor();
    assert.equal(await page.locator("[data-turn]:focus").getAttribute("data-turn"), target);
    await privacy();
    await settings.getByRole("switch", { name: "Keep signed bills" }).click();
    await button(settings, "Remove Signatures").click();
    await settings.getByRole("switch", { name: "Keep signed bills", checked: false }).waitFor();
    await button(settings, "Done").click();
    await history(page);
    await activity.getByText("Summary only", { exact: true }).waitFor();
    await button(activity, "Done").click();
    await privacy();
    await button(settings, "Clear Activity…").click();
    await button(page, "Clear").click();
    await button(settings, "Done").click();
    await history(page);
    await activity.getByText("Your requests will appear here.").waitFor();
    await button(activity, "Channels").click();
    await activity.getByText("Open", { exact: true }).waitFor();
    await button(activity, "Done").click();
    await page.getByText("You said: private marker one", { exact: true }).waitFor();
    assert.doesNotMatch(await h.everythingStored(page), /S[A-Z2-7]{55}/);
  });

  test("an interrupted reply can acquire its bill later, while a disputed bill is never authorized", async () => {
    const seller = h.net.addSeller();
    seller.model.behaviour = "hangs";
    const { page } = await openReady();
    await message(page).fill("stop early");
    await message(page).press("Enter");
    await page.getByText("You said:").waitFor();
    await button(page, "Stop").click();
    await page.getByText(/^Stopped\./).waitFor();
    const activity = await history(page);
    await activity.getByText("Interrupted · Partial reply", { exact: true }).waitFor();
    await button(activity, "Done").click();
    const id = [...h.net.ledger.events.keys()][0]!;
    await waitFor(() => seller.book.find(id)!.state.unpaid.length === 1, "the seller has written the partial bill");
    // This test seller's clock stands still until we advance its voucher grace period.
    seller.now = () => Date.now() + 11_000;
    seller.model.behaviour = "good";
    await say(page, "next request");
    await history(page);
    const rows = activity.getByRole("navigation", { name: "Requests" }).getByRole("button");
    await rows.nth(1).click();
    await activity.getByText("Authorized · Partial reply", { exact: true }).waitFor();
    await button(activity, "Done").click();
    const count = () => h.app.signed.filter(tag => tag === "STARCAST_V2_SPD1").length;
    const paid = count();
    seller.model.behaviour = "overbills";
    await message(page).fill("check the bill");
    await message(page).press("Enter");
    await page.getByText(/bill didn’t match/).waitFor();
    await history(page);
    await activity.getByRole("heading", { name: "Disputed" }).waitFor();
    await activity.getByText(/didn’t approve the disputed charge/).waitFor();
    assert.equal(await rows.count(), 3);
    assert.equal(count(), paid);
  });
});

describe("desktop channel recovery", () => {
  async function channels(page: Page) {
    await button(page, "Activity").click();
    const activity = sheet(page, "Activity");
    await button(activity, "Channels").click();
    return activity;
  }

  test("only the chosen seller settles, and the second reserve survives seller loss, RPC failure, restart and timeout", async () => {
    const first = h.net.addSeller();
    const second = h.net.addSeller();
    const { page, address } = await openReady();
    await waitFor(() => h.app.menu?.models.length === 2, "both signed offers are listed");
    for (const seller of [first, second]) {
      const model = h.app.menu!.models.find(m => m.id.startsWith(seller.signer.publicKeyHex))!;
      await command(page, { type: "select-model", id: model.id });
      await waitFor(() => h.app.menu!.modelId === model.id, "seller selected");
      await say(page, seller === first ? "first job" : "second job");
    }
    const [a, b] = [...h.net.ledger.events.keys()];
    assert.ok(a && b);
    const buyer = () => h.net.ledger.getBuyer(address)!;
    assert.equal(buyer().activeChannels, 2);
    const activity = await channels(page);
    await button(activity, "Inspect channel " + a).click();
    await button(activity, "Pay and Close").click();
    assert.equal(buyer().activeChannels, 2);
    await button(activity, "Confirm Payment").click();
    await activity.getByText("Seller collected payment", { exact: true }).waitFor();
    await activity.locator("summary").last().click();
    await activity.getByText("Seller payout").waitFor();
    assert.equal(h.net.ledger.getChannel(a)!.status, "closed");
    assert.equal(h.net.ledger.getChannel(b)!.status, "active");
    assert.equal(buyer().activeChannels, 1);
    await button(activity, "Requests").click();
    await activity.getByRole("navigation", { name: "Requests" }).getByRole("button").nth(1).click();
    await activity.getByText(/payment matches this final receipt/).waitFor();

    h.net.sellers.splice(1);
    h.net.ledger.stale = true;
    h.net.trouble = call => call === "get_channel" ? Response.json({
      jsonrpc: "2.0", error: { code: -1, message: "rpc unavailable" },
    }) : undefined;
    await page.reload();
    await purse(page).waitFor();
    await channels(page);
    await button(activity, "Inspect channel " + b).click();
    await activity.getByText(/Can’t reach Stellar/).waitFor();
    await activity.getByText(/This history is out of date/).waitFor();
    assert.equal(await button(activity, "Request Closure").count(), 0);
    h.net.trouble = () => undefined;
    await button(activity, "Refresh Ledger").click();
    await button(activity, "Pay and Close").click();
    await button(activity, "Confirm Payment").click();
    await activity.getByText(/without the seller/).waitFor();
    await button(activity, "Request Closure").click();
    await button(activity, "Confirm Close Request").click();
    await activity.getByText(/Close requested. Check again at ledger/).waitFor();
    assert.equal(h.net.ledger.getChannel(b)!.status, "close_requested");
    const unlock = h.net.ledger.getChannel(b)!.closeRequestedLedger! + 180;
    await page.reload();
    await purse(page).waitFor();
    await channels(page);
    await activity.getByText(/seller can still collect payment/).waitFor();
    assert.equal(await button(activity, "Claim Refund").count(), 0);
    h.net.ledger.sequence = unlock;
    h.net.ledger.stale = false;
    await button(activity, "Refresh Ledger").click();
    await button(activity, "Claim Refund").click();
    await button(activity, "Confirm Refund").click();
    await activity.getByText(/Refund confirmed\./).waitFor();
    await activity.getByText("Refund after timeout", { exact: true }).waitFor();
    assert.equal(await button(activity, "Claim Refund").count(), 0);
    assert.equal(buyer().activeChannels, 0);
    assert.equal(buyer().lockedStroops, 0n);
    assert.equal(h.net.ledger.payouts.get(second.signer.stellarAddress), 0n);
    assert.ok(h.net.ledger.payouts.get(first.signer.stellarAddress)! > 0n);
    assert.deepEqual(h.net.writes.filter(w => w.endsWith("close")), ["request_close", "finalize_timeout_close"]);
    assert.equal(h.app.signed.filter(s => s === "transaction").length, 2);
  });

  test("expiry after review sends no signature to the desktop wallet until a refund is confirmed", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    await say(page, "a reserve at expiry");
    const id = [...h.net.ledger.events.keys()][0]!;
    const activity = await channels(page);
    await button(activity, "Inspect channel " + id).click();
    await button(activity, "Request Closure").click();
    await button(activity, "Confirm Close Request").waitFor();
    const signed = [...h.app.signed];
    h.net.ledger.sequence = h.net.ledger.getChannel(id)!.expiryLedger + 1;
    await button(activity, "Confirm Close Request").click();
    await activity.getByText(/The channel changed\. Nothing was signed/).waitFor();
    await button(activity, "Claim Refund").waitFor();
    assert.deepEqual(h.app.signed, signed);
    assert.equal(h.net.ledger.getChannel(id)!.status, "active");
    await button(activity, "Claim Refund").click();
    await button(activity, "Confirm Refund").click();
    await activity.getByText(/Refund confirmed\./).waitFor();
    assert.deepEqual(h.app.signed, [...signed, "transaction"]);
    assert.deepEqual(h.net.writes.filter(w => w.endsWith("close")), ["finalize_timeout_close"]);
  });

  test("an explicit index lookup finds a lost record, and wrong-account or missing channels never enable recovery", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    await say(page, "find this payment");
    const id = [...h.net.ledger.events.keys()][0]!;
    await page.evaluate(key => localStorage.removeItem("starcast.v2.channel." + key), id);
    await page.reload();
    await purse(page).waitFor();
    const activity = await channels(page);
    assert.equal(await button(activity, "Inspect channel " + id).count(), 0);
    await button(activity, "Find My Channels").click();
    await button(activity, "Inspect channel " + id).click();
    await activity.getByText("Open", { exact: true }).waitFor();
    await button(activity, "Done").click();
    await command(page, { type: "settings" });
    await page.getByRole("tab", { name: "Wallet" }).click();
    await button(page, "Delete…").click();
    await page.getByText(/0\.05 USDC is still reserved/).waitFor();
    assert.equal(h.app.removalsAsked, 0);
    await button(page, "Cancel").click();

    const signed = [...h.app.signed];
    h.giveWallet();
    h.net.trouble = call => call.startsWith("/v1/channels/") ? Response.json({
      network: "stellar-mainnet", contract: "untrusted",
    }) : undefined;
    await page.reload();
    await balance(page, "0.25");
    await channels(page);
    await activity.getByRole("searchbox").fill(id);
    await activity.getByText(/Connect the wallet that opened this channel/).waitFor();
    await activity.getByText(/Couldn’t verify channel history/).waitFor();
    assert.equal(await button(activity, "Request Closure").count(), 0);
    assert.equal(await button(activity, "Pay and Close").count(), 0);
    await activity.getByRole("searchbox").fill("fe".repeat(32));
    await activity.getByText("No record found", { exact: true }).waitFor();
    assert.equal(await button(activity, "Request Closure").count(), 0);
    assert.deepEqual(h.app.signed, signed);
  });
});

describe("the menus and the keyboard", () => {
  test("every command does its work, and nothing behind a sheet", async () => {
    const [first, second] = [h.net.addSeller(), h.net.addSeller()];
    first.offered = { ...first.offered, hardware_hint: { gpu: "NVIDIA L4", vram_gb: 24 } };
    second.offered = { ...second.offered, hardware_hint: { gpu: "H100", vram_gb: 80 } };
    const { page } = await openReady();
    await say(page, "Hello");
    await waitFor(() => h.app.menu?.hasChat === true && h.app.menu.canSettle && h.app.menu.balance === "0.20 USDC", "the menu follows");
    assert.equal(h.app.menu!.models.length, 2);

    await command(page, { type: "export-chat" });
    await command(page, { type: "save-receipts" });
    await waitFor(() => h.app.files.length === 2, "both files are saved");
    assert.deepEqual(h.app.files.map(({ name }) => name), ["Hello.md", "Receipts for Hello.json"]);

    await command(page, { type: "toggle-details" });
    await page.getByRole("complementary", { name: "Details" }).waitFor();
    await command(page, { type: "toggle-sidebar" });
    await purse(page).waitFor({ state: "detached" });
    await command(page, { type: "find" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Search chats");
    const search = page.getByLabel("Search chats");
    await search.fill("Hello");
    await message(page).focus();
    await command(page, { type: "find" });
    await page.waitForFunction(() => {
      const input = document.activeElement;
      return input instanceof HTMLInputElement && input.value === "Hello" && input.selectionStart === 0 && input.selectionEnd === 5;
    });
    await search.fill("");

    const other = h.app.menu!.models.find(({ id }) => id !== h.app.menu!.modelId)!;
    await command(page, { type: "select-model", id: other.id });
    await waitFor(() => h.app.menu!.modelId === other.id, "the model is chosen");
    // A new recipient cannot receive the old thread, even from the native menu.
    assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "New chat");
    assert.equal(await page.locator('[data-role="user"]').count(), 0);
    await button(page, "Hello").click();
    await page.getByText("You said: Hello").waitFor();

    await command(page, { type: "settings" });
    await sheet(page, "Settings").waitFor();
    await command(page, { type: "new-chat" });
    await page.keyboard.press("Escape");
    await sheet(page, "Settings").waitFor({ state: "detached" });
    assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Hello");

    for (const answer of ["Cancel", "Delete"]) {
      await command(page, { type: "delete-chat" });
      const question = sheet(page, "Delete “Hello”?");
      await question.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Cancel");
      await button(question, answer).click();
      await question.waitFor({ state: "detached" });
    }
    assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "New chat");
    await waitFor(() => h.app.menu?.hasChat === false, "the menu follows");
  });

  test("sheets open again after Escape, as often as one likes", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    for (let i = 0; i < 4; i++) {
      await command(page, { type: "settings" });
      await sheet(page, "Settings").waitFor();
      await page.keyboard.press("Escape");
      await page.keyboard.press("Escape");
      await sheet(page, "Settings").waitFor({ state: "detached" });
    }
  });

  test("settings are those of the app, and a refusal shows", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    await command(page, { type: "settings" });
    h.app.refuses = "openAtLogin";
    await page.getByRole("switch", { name: "Open at login" }).click();
    await page.getByText("Your system blocked this change").waitFor();
    await page.getByRole("switch", { name: "Tell me when a reply is ready" }).click();
    await waitFor(() => !h.app.settings.notifyWhenReady, "the setting is changed");
    // Chat storage controls stay separate from the connection setting.
    await page.getByRole("tab", { name: "Privacy" }).click();
    const privacy = page.getByRole("tabpanel", { name: "Privacy" });
    await privacy.getByText(/^Chat history/).waitFor();
    await privacy.getByText(/^Manage chats saved on this (Mac|computer)\.$/).waitFor();
    await page.getByRole("tab", { name: "General" }).click();
    await button(page, "Dark").click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
    await page.reload();
    await purse(page).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), "dark");
  });

  test("the theme is there before anything else, and follows the system unless the user chose one", async () => {
    h.net.addSeller();
    h.giveWallet();
    const theme = (page: Page) => page.evaluate(() => document.documentElement.dataset.theme);
    await h.newContext({ colorScheme: "light" });
    // The keychain may wait for the user. The window must not wait for that.
    const { publicKey } = h.app.calls;
    let answer = () => {};
    const asked = new Promise<void>((resolve) => (answer = resolve));
    h.app.calls.publicKey = async () => {
      await asked;
      return publicKey!();
    };
    const page = await openApp();
    assert.equal(await theme(page), "light");
    assert.equal(await page.getByRole("button").count(), 0);
    await page.emulateMedia({ colorScheme: "dark" });
    await waitFor(async () => (await theme(page)) === "dark", "the theme follows the system");
    // Behind the system's question, the window says what it waits for.
    await page.getByText("Waiting for your keychain…").waitFor();
    answer();
    await purse(page).waitFor();
    assert.equal(await theme(page), "dark");

    await command(page, { type: "settings" });
    await button(page, "Light").click();
    assert.equal(await theme(page), "light");
    await button(page, "System").click();
    assert.equal(await theme(page), "dark");
    await page.emulateMedia({ colorScheme: "light" });
    await waitFor(async () => (await theme(page)) === "light", "the theme follows the system");
  });

  test("keys that the menus have do nothing in the page itself", async () => {
    h.net.addSeller();
    const { page } = await openReady();
    await say(page, "Hello");
    const before = await page.locator("#root").ariaSnapshot();
    for (const keys of ["Meta+n", "Meta+f", "Meta+,", "Meta+.", "Control+Meta+s", "Alt+Meta+i", "Shift+Meta+e"]) {
      await page.keyboard.press(keys);
    }
    assert.equal(await page.locator("#root").ariaSnapshot(), before);
    assert.deepEqual(h.app.files, []);
  });

  test("models are found, sorted and chosen without the mouse", async () => {
    h.net.addSeller();
    const dear = h.net.addSeller();
    dear.offered = {
      ...dear.offered, service_id: "Qwen/Qwen4-35B-A3B", aliases: [], pricing_nusd: { ...dear.offered.pricing_nusd, output: 450 },
    };
    const { page } = await openReady();
    const picker = page.locator(".pick").first();
    await picker.focus();
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Search models");
    const options = page.getByRole("option");
    assert.deepEqual((await options.allTextContents()).map((text) => /Qwen\d/.exec(text)![0]), ["Qwen3", "Qwen4"]);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await picker.getByText("Qwen4-35B-A3B").waitFor();
    await picker.click();
    await page.keyboard.type("qwen3");
    await page.keyboard.press("Enter");
    await picker.getByText("Qwen3-8B").waitFor();
    await picker.click();
    await page.keyboard.press("Escape");
    await options.first().waitFor({ state: "detached" });
    assert.equal(await picker.evaluate((element) => element === document.activeElement), true);
  });

  test("everything has a name and fits into the smallest window", async () => {
    h.net.addSeller();
    await h.newContext({ viewport: { width: 760, height: 520 } });
    const { page } = await openReady();
    await say(page, "Hello");
    await command(page, { type: "toggle-details" });
    const nameless = await page.getByRole("button", { name: /^$/ }).count();
    assert.equal(nameless, 0);
    const sizes = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.scrollHeight, innerWidth, innerHeight]);
    assert.deepEqual(sizes, [760, 520, 760, 520]);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).webkitUserSelect), "none");
    assert.equal(await page.evaluate(() => getComputedStyle(document.querySelector(".reply .text")!).webkitUserSelect), "text");
  });
});
