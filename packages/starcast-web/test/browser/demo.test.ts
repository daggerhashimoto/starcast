/** The demo wallet, from nothing to a settled channel, also in two tabs at once. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import {
  button, choice, closeSettings, everythingStored, field, forgive, net, openPage, openSettings, openVault, receipts, receiptsButton, say,
  startDemo, walletAddress, walletButton,
} from "./harness.js";

describe("the demo", () => {
  test("from nothing to an encrypted reply, over a page load, to a settled channel", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    await startDemo(page);
    const settings = await openSettings(page);
    await settings.getByRole("switch", { name: "Save chat history", checked: true }).waitFor();
    await settings.getByText("Kept encrypted in this browser.", { exact: true }).waitFor();
    await closeSettings(page);
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
    const vault = await openVault(page);
    await vault.getByRole("heading", { name: "Demo wallet", exact: true }).waitFor();
    await vault.getByText("0.20 USDC to spend on replies", { exact: true }).waitFor();
    const address = await walletAddress(vault);
    await button(vault, "Close drawer").click();

    const question = "a very private question";
    const reply = await say(page, question);
    const pill = reply.getByRole("button", { name: /Inspect receipt for 0\.00000176 USDC 10 tokens/ });
    await pill.getByText("10 tokens").waitFor();
    await pill.getByRole("img", { name: "End-to-end encrypted", exact: true }).waitFor();
    await pill.click();
    const drawer = receipts(page);
    await field(drawer, "Open channels").filter({ hasText: /^1$/ }).waitFor();
    assert.equal(await field(drawer, "Input tokens").textContent(), "4");
    assert.equal(await field(drawer, "Output tokens").textContent(), "6");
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
    await drawer.getByTitle(hash!).waitFor();
    await button(drawer, "Settle channels").click();
    await drawer.getByRole("list", { name: "Settled" }).getByText(/^Settled · 0\.00000\d+ USDC$/).waitFor();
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
    await page.getByText("Your conversations will appear here.").waitFor();
    assert.ok(!(await everythingStored(page)).includes(question));
    await openVault(page);
    await button(vault, "Delete demo wallet").click();
    await vault.getByText(/Delete this browser’s demo wallet/).waitFor();
    assert.ok((await everythingStored(page)).includes("enc.v1."));
    await button(vault, "Confirm deletion").click();
    await button(vault, "Create a demo wallet").waitFor();
    await button(vault, "Close drawer").click();
    await button(page, "Connect").waitFor();
    await choice(page, "Private").waitFor();
    assert.ok(!(await everythingStored(page)).includes("enc.v1."));
  });

  test("asks for USDC by hand if the faucet is empty", async () => {
    net.faucet = "limited";
    const page = await openPage();
    await choice(page, "Private").click();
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

  test("a seller's close error leads to a single, actionable reclaim instruction", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await say(page, "hello");
    await receiptsButton(page).click();
    const drawer = receipts(page);
    for (const [code, sentence] of [
      ["seller_offline", "The seller did not answer."],
      ["unknown_channel", "The seller does not know this channel."],
    ]) {
      net.trouble = (call) => call.endsWith("/close")
        ? Response.json({ error: { code, message: "untrusted seller text.", retryable: false } }, { status: 404 })
        : undefined;
      await button(drawer, "Settle channels").click();
      const expected = `${sentence} Request a close now, then reclaim the reserve after the waiting period.`;
      await drawer.getByText(expected, { exact: true }).waitFor();
    }
    await button(drawer, "Reclaim channel").click();
    await drawer.getByText(/Close requested\. Reclaim again at ledger/).waitFor();
    net.ledger.sequence += 180;
    await button(drawer, "Reclaim channel").click();
    await drawer.getByText("Channel closed. Reserve released.").waitFor();
    await field(drawer, "Open channels").filter({ hasText: /^0$/ }).waitFor();
    forgive(/status of 404 .*\/close\)/);
  });

  test("two tabs that start at once share one wallet, and its key cannot be read", async () => {
    // No faucet, so that both come to rest at the same step.
    net.faucet = "missing";
    const pages = await Promise.all([openPage(), openPage()]);
    await Promise.all(pages.map((page) => choice(page, "Private").click()));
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
