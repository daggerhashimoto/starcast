/** The demo wallet, from nothing to a settled channel, also in two tabs at once. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  beginWallet, button, closeSettings, everythingStored, field, forgive, net, openPage, openSettings, openVault, receipts, receiptsButton, say,
  startDemo, walletAddress, walletButton,
} from "./harness.js";

describe("the demo", () => {
  test("from nothing to an encrypted reply, over a page load, to a settled channel", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    await startDemo(page);
    const settings = await openSettings(page);
    await settings.getByRole("switch", { name: "Save chat history", checked: true }).waitFor();
    await settings.getByText(/This browser encrypts your chats, activity, profiles and saved models/).waitFor();
    await closeSettings(page);
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
    const vault = await openVault(page);
    await vault.getByRole("heading", { name: "Demo wallet", exact: true }).waitFor();
    await vault.getByText("0.20 USDC to spend on replies", { exact: true }).waitFor();
    const amount = vault.getByLabel("USDC", { exact: true });
    assert.equal(await amount.inputValue(), "");
    assert.ok(await button(vault, "Deposit").isDisabled());
    assert.ok(await button(vault, "Withdraw").isDisabled());
    assert.equal(await vault.locator(".transfer-preview").count(), 0);
    await button(vault, "0.05").press("Enter");
    assert.equal(await amount.inputValue(), "0.05");
    assert.ok(await button(vault, "Deposit").isEnabled());
    assert.ok(await button(vault, "Withdraw").isEnabled());
    await vault.getByText(/^0\.05 Testnet USDC · Wallet/).waitFor();
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
    const address = await walletAddress(vault);
    await button(vault, "Close drawer").click();

    const question = "a very private question";
    const reply = await say(page, question);
    const pill = reply.getByRole("button", { name: /Inspect receipt for 0\.00000176 USDC 10 tokens/ });
    await pill.getByText("10 tokens").waitFor();
    await pill.getByRole("img", { name: "Encrypted", exact: true }).waitFor();
    await pill.click();
    const drawer = receipts(page);
    await field(drawer, "Open channels").filter({ hasText: /^1$/ }).waitFor();
    assert.equal(await field(drawer, "Input tokens").textContent(), "4");
    assert.equal(await field(drawer, "Output tokens").textContent(), "6");
    await drawer.getByText("Receipt details", { exact: true }).click();
    assert.equal(await field(drawer, "Encryption").getAttribute("title"), "STARCAST_E2EE_V1");
    await drawer.getByText(/^0\.00000176 USDC$/).waitFor();
    const hash = await field(drawer, "Receipt SHA-256").locator(".mono").getAttribute("title");
    assert.match(hash!, /^[0-9a-f]{64}$/);
    await button(drawer, "Close drawer").click();
    const [request] = seller.requests;
    assert.ok(request!.headers["x-starcast-e2ee"]);
    assert.ok(seller.requests.every(({ body }) => !body.includes("private")));

    await openVault(page);
    await button(vault, "Export secret key").click();
    const secret = (await vault.locator("code.secret").textContent())!;
    assert.equal(Keypair.fromSecret(secret).publicKey(), address);
    const seed = Buffer.from(Keypair.fromSecret(secret).rawSecretKey());
    const stored = await everythingStored(page);
    assert.ok(stored.includes("enc.v1."));
    for (const form of [secret, seed.toString("hex"), seed.toString("base64")]) assert.ok(!stored.includes(form));

    await page.reload();
    await walletButton(page).getByText("0.15 USDC").waitFor();
    await openVault(page);
    assert.equal(await walletAddress(vault), address);
    await vault.getByText("0.15 USDC to spend on replies", { exact: true }).waitFor();
    assert.equal(await vault.getByRole("region", { name: "Wallet setup" }).count(), 0);
    assert.equal(await vault.locator("code.secret").count(), 0);
    await button(vault, "Close drawer").click();
    await button(page, question).click();
    await page.getByText(`You said: ${question}`).waitFor();
    await receiptsButton(page).click();
    await drawer.getByText("Receipt details", { exact: true }).click();
    await drawer.getByTitle(hash!).waitFor();
    await button(drawer, "Pay sellers and close channels").click();
    await drawer.getByRole("list", { name: "Payment results" }).getByText(/^Closed\. The seller reports 0\.00000\d+ USDC\.$/).waitFor();
    await drawer.getByRole("link", { name: "Check the payment or refund in Activity" }).waitFor();
    await field(drawer, "Open channels").filter({ hasText: /^0$/ }).waitFor();
    assert.equal(net.ledger.getBuyer(address)!.lockedStroops, 0n);
    // Loading the page signed nothing.
    assert.equal(net.writes.length, 5);
    await button(drawer, "Close drawer").click();

    await openVault(page);
    await vault.getByLabel("USDC", { exact: true }).fill("0.1");
    await button(vault, "Withdraw").click();
    await vault.getByRole("status").filter({ hasText: "Withdrew 0.1 USDC" }).waitFor();
    await vault.getByText(/^0\.09\d+ USDC to spend on replies$/).waitFor();
    assert.equal(net.writes.at(-1), "withdraw");
    await button(vault, "Close drawer").click();
    await button(page, `Delete ${question}`).click();
    await button(page, "Confirm chat deletion").click();
    await page.getByText("Start a chat to see it here.").waitFor();
    assert.ok(!(await everythingStored(page)).includes(question));
    await openVault(page);
    await button(vault, "Delete demo wallet").click();
    await vault.getByText(/^Delete this demo wallet from the browser\? You’ll need its secret key to access the funds again\.$/).waitFor();
    assert.ok((await everythingStored(page)).includes("enc.v1."));
    await button(vault, "Confirm deletion").click();
    await button(vault, "Create a demo wallet").waitFor();
    await button(vault, "Close drawer").click();
    await button(page, "Connect").waitFor();
    await page.getByRole("group", { name: "Get started" }).waitFor();
    assert.ok(!(await everythingStored(page)).includes("enc.v1."));
  });

  test("asks for USDC by hand if the faucet is empty", async () => {
    net.faucet = "limited";
    const page = await openPage();
    await beginWallet(page);
    await page.locator('[data-step="needs_manual_faucet"]').getByText("Add Testnet USDC to continue").waitFor();
    const faucet = page.getByRole("link", { name: "Circle Testnet Faucet" });
    assert.equal(await faucet.getAttribute("href"), "https://faucet.circle.com");
    const address = (await page.getByText(/^G[A-Z2-7]{55}$/).textContent())!;
    net.accounts.get(address)!.usdc = 200_000_000n;
    await button(page, "Resume setup").click();
    await walletButton(page).getByText("0.20 USDC").waitFor();
    await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "deposit", "approve_module"]);
    forgive(/status of 429 .*\/v1\/testnet\/faucet\)/);
  });

  test("a failed reminder asks before withdrawal, fits a narrow phone and can be cancelled", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await page.setViewportSize({ width: 320, height: 600 });
    await page.evaluate(() => {
      const write = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("starcast.v2.transfer.v1.")) throw new DOMException("full", "QuotaExceededError");
        write.call(this, key, value);
      };
    });
    const drawer = await openVault(page);
    const address = await walletAddress(drawer);
    await drawer.getByLabel("USDC", { exact: true }).fill("0.1");
    const dialog = page.getByRole("dialog", { name: "Withdraw 0.1 Testnet USDC?" });
    for (const cancel of ["escape", "button"]) {
      await button(drawer, "Withdraw").click();
      await dialog.getByText(address, { exact: true }).waitFor();
      await dialog.getByText(/^[0-9a-f]{64}$/).waitFor();
      assert.equal(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth), true);
      assert.equal(await button(dialog, "Cancel").evaluate(el => el === document.activeElement), true);
      if (cancel === "escape") await page.keyboard.press("Escape");
      else await button(dialog, "Cancel").click();
      await dialog.waitFor({ state: "detached" });
      await drawer.getByText(/Transfer cancelled/).waitFor();
      assert.equal(net.writes.includes("withdraw"), false);
    }
    await button(drawer, "Withdraw").click();
    await button(dialog, "Withdraw without saving").click();
    await drawer.getByText("Withdrew 0.1 USDC").waitFor();
    await drawer.getByText("0.10 USDC to spend on replies").waitFor();
    assert.equal(net.writes.filter(write => write === "withdraw").length, 1);
  });

  test("reopening during the setup deposit leads to a check before a single remaining approval", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    const poll = page.waitForRequest(req =>
      net.writes.at(-1) === "deposit" && !!req.postData()?.includes('"getTransaction"'));
    net.trouble = call => call === "getTransaction" && net.writes.at(-1) === "deposit"
      ? Response.json({ jsonrpc: "2.0", error: { code: -1, message: "delay" } }) : undefined;
    await beginWallet(page);
    await poll;
    await page.reload();
    const before = ["friendbot", "change_trust", "faucet", "deposit"];
    await button(page, "Check transfer").waitFor();
    await page.getByRole("button", { name: /^Check deposit/ }).click();
    const drawer = page.getByRole("dialog", { name: "Wallet", exact: true });
    await drawer.getByText("Deposit awaiting confirmation").waitFor();
    assert.equal(await button(drawer, "Resume demo wallet").count(), 0);
    assert.equal(await button(drawer, "Deposit").isDisabled(), true);
    await button(drawer, "Check status").click();
    await drawer.getByText(/We can’t confirm this transfer yet/).waitFor();
    assert.deepEqual(net.writes, before);
    net.trouble = () => undefined;
    await button(drawer, "Check status").click();
    await drawer.getByText(/Deposit confirmed on Testnet/).waitFor();
    assert.deepEqual(net.writes, before);
    await button(drawer, "Resume demo wallet").click();
    await drawer.getByText("Approved", { exact: true }).waitFor();
    await button(drawer, "Close drawer").click();
    await walletButton(page).getByText("0.20 USDC").waitFor();
    assert.deepEqual(net.writes, [...before, "approve_module"]);
    assert.equal(seller.requests.length, 0);
  });

  test("a reload during withdrawal exposes a read-only check and never repeats the transfer", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    const drawer = await openVault(page);
    await drawer.getByLabel("USDC", { exact: true }).fill("0.1");
    net.trouble = call => call === "getTransaction"
      ? Response.json({ jsonrpc: "2.0", error: { code: -1, message: "delay" } }) : undefined;
    const pending = page.waitForRequest(req => req.postData()?.includes('"getTransaction"') ?? false);
    await button(drawer, "Withdraw").click();
    await pending;
    await page.reload();
    await walletButton(page).getByText("0.10 USDC", { exact: true }).waitFor();
    await openVault(page);
    const check = drawer.getByRole("region", { name: "Check transaction" });
    await check.getByText("Withdrawal awaiting confirmation").waitFor();
    const amount = drawer.getByLabel("USDC", { exact: true });
    assert.equal(await amount.inputValue(), "");
    // A valid amount must still be blocked by the unresolved withdrawal.
    await amount.fill("0.05");
    assert.ok(await button(drawer, "Withdraw").isDisabled());
    await button(check, "Check status").click();
    await drawer.getByText(/We can’t confirm this transfer yet/).waitFor();
    net.trouble = () => undefined;
    await button(check, "Check status").click();
    await drawer.getByText(/Withdrawal confirmed on Testnet/).waitFor();
    await check.waitFor({ state: "detached" });
    assert.equal(await amount.inputValue(), "0.05");
    assert.ok(await button(drawer, "Withdraw").isEnabled());
    assert.equal(net.writes.filter(write => write === "withdraw").length, 1);
    assert.deepEqual(await page.evaluate(() => Object.keys(localStorage).filter(s => s.startsWith("starcast.v2.transfer."))), []);
  });

  test("a seller's close error leads to a single, actionable reclaim instruction", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await say(page, "hello");
    await receiptsButton(page).click();
    const drawer = receipts(page);
    for (const [code, sentence] of [
      ["seller_offline", "The seller did not answer."],
      ["unknown_channel", "The seller couldn’t find this channel."],
    ]) {
      net.trouble = (call) => call.endsWith("/close")
        ? Response.json({ error: { code, message: "untrusted seller text.", retryable: false } }, { status: 404 })
        : undefined;
      await button(drawer, "Pay sellers and close channels").click();
      const expected = `${sentence} Request closure now. You can reclaim any unpaid balance after the waiting period.`;
      await drawer.getByText(expected, { exact: true }).waitFor();
    }
    await button(drawer, "Review refund options").click();
    const details = drawer.getByRole("region", { name: "Channel details" });
    await button(details, "Request closure").click();
    assert.equal(net.writes.includes("request_close"), false);
    await button(details, "Confirm close request").click();
    await details.getByText(/Close requested\. Check again at ledger/).waitFor();
    net.ledger.sequence += 180;
    await button(details, "Refresh").click();
    await button(details, "Claim refund").click();
    assert.equal(net.writes.includes("finalize_timeout_close"), false);
    await button(details, "Confirm refund").click();
    await details.getByText(/Refund confirmed\./).waitFor();
    await field(drawer, "Open channels").filter({ hasText: /^0$/ }).waitFor();
    forgive(/status of 404 .*\/close\)/);
  });

  test("a close request reviewed before expiry cannot turn into a refund during confirmation", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await say(page, "review this reserve");
    const id = [...net.ledger.events.keys()][0]!;
    await receiptsButton(page).click();
    await receipts(page).getByRole("link", { name: "View or close a single channel" }).click();
    await button(page, "Inspect channel " + id).click();
    const details = page.getByRole("dialog", { name: "Channel", exact: true });
    await button(details, "Request closure").click();
    await button(details, "Confirm close request").waitFor();
    const writes = net.writes.length;
    net.ledger.sequence = net.ledger.getChannel(id)!.expiryLedger + 1;
    await button(details, "Confirm close request").click();
    await details.getByText(/The channel changed\. Nothing was signed/).waitFor();
    await button(details, "Claim refund").waitFor();
    assert.equal(net.writes.length, writes);
    assert.equal(net.ledger.getChannel(id)!.status, "active");
    await button(details, "Claim refund").click();
    await button(details, "Confirm refund").click();
    await details.getByText(/Refund confirmed\./).waitFor();
    assert.deepEqual(net.writes.slice(writes), ["finalize_timeout_close"]);
  });

  test("two tabs that start at once share one wallet, and its key cannot be read", async () => {
    // No faucet, so that both come to rest at the same step.
    net.faucet = "missing";
    const pages = await Promise.all([openPage(), openPage()]);
    await Promise.all(pages.map((page) => beginWallet(page)));
    const [a, b] = await Promise.all(pages.map(async (page) => walletAddress(await openVault(page))));
    assert.equal(a, b);
    const key = await pages[0]!.evaluate(async () => {
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = indexedDB.open("starcast-v2");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const keys = await new Promise<CryptoKey[]>((resolve) => {
        const request = db.transaction("demo-wallet").objectStore("demo-wallet").getAll();
        request.onsuccess = () => resolve((request.result as unknown[]).filter((entry) => entry instanceof CryptoKey));
      });
      const exported = await crypto.subtle.exportKey("raw", keys[0]!).then(
        () => true,
        () => false,
      );
      return { count: keys.length, extractable: keys[0]!.extractable, exported };
    });
    assert.deepEqual(key, { count: 1, extractable: false, exported: false });
    // What the two do at the same time may fail for one of them, which it then shows.
    await Promise.all(pages.map((page) => page.close()));
    forgive(/status of 40[04]/);
  });

  test("a chat of one tab shows up in the other", async () => {
    net.addSeller();
    const first = await openPage();
    await startDemo(first);
    const second = await openPage();
    await walletButton(second).getByText("0.20 USDC").waitFor();
    await say(first, "hello");
    await button(second, "hello").click();
    await second.getByText("You said: hello", { exact: true }).waitFor();
  });
});
