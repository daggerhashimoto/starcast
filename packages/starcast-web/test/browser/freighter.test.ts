/** A stand-in for the Freighter extension that speaks its message protocol. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Page } from "playwright";
import { config } from "../testnet.js";
import { beginWallet, button, context, net, openPage, openVault, receipts, receiptsButton, say, walletAddress, walletButton } from "./harness.js";

describe("Freighter", () => {
  /** What the extension puts into each page. Its answers come from `sign` below. */
  const installFreighter = async (key: Keypair, options: { network?: string; declineAt?: number; access?: Promise<void> } = {}) => {
    let windows = 0;
    await context.exposeFunction("waitForAccess", () => options.access);
    await context.exposeFunction("signLikeFreighter", (xdr: string) => {
      windows += 1;
      const transaction = TransactionBuilder.fromXDR(xdr, config.networkPassphrase);
      transaction.sign(key);
      return transaction.toXDR();
    });
    await context.addInitScript(
      ({ publicKey, networkPassphrase, declineAt }) => {
        let submissions = 0;
        const page = window as unknown as { freighter: boolean; waitForAccess: () => Promise<void>;
          signLikeFreighter: (xdr: string) => Promise<string> };
        page.freighter = true;
        window.addEventListener("message", async ({ data }) => {
          if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
          const answers: Record<string, () => Promise<object> | object> = {
            REQUEST_CONNECTION_STATUS: () => ({ isConnected: true }),
            REQUEST_ACCESS: async () => { await page.waitForAccess(); return { publicKey }; },
            REQUEST_PUBLIC_KEY: () => ({ publicKey }),
            REQUEST_NETWORK_DETAILS: () => ({
              networkDetails: { network: "TESTNET", networkName: "Test Net", networkUrl: "", networkPassphrase },
            }),
            SUBMIT_TRANSACTION: async () => ++submissions === declineAt ? {
              error: { code: -4, message: "Rejected" }, signedTransaction: "",
            } : ({
              signedTransaction: await page.signLikeFreighter(data.transactionXdr),
              signerAddress: publicKey,
            }),
          };
          const answer = await answers[data.type]?.();
          window.postMessage({ source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: data.messageId, ...answer }, "*");
        });
      },
      { publicKey: key.publicKey(), networkPassphrase: options.network ?? config.networkPassphrase, declineAt: options.declineAt },
    );
    return () => windows;
  };

  /**
   * The one thing in IndexedDB is the key that seals saved chats. It encrypts and cannot sign, no
   * script can take it out, and Freighter's session key is nowhere: not here, and not in the storage.
   */
  async function assertOnlyHistoryKey(page: Page) {
    const stored = await page.evaluate(async () => {
      const databases: Record<string, Record<string, unknown[]>> = {};
      for (const { name } of await indexedDB.databases()) {
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const request = indexedDB.open(name!);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error!);
        });
        const stores: Record<string, unknown[]> = (databases[name!] = {});
        for (const store of db.objectStoreNames) {
          const entries = await new Promise<unknown[]>((resolve) => {
            const request = db.transaction(store).objectStore(store).getAll();
            request.onsuccess = () => resolve(request.result);
          });
          // WebKit and Chromium enumerate the same permissions in different orders.
          stores[store] = entries.map((entry) => entry instanceof CryptoKey
            ? { type: entry.type, algorithm: entry.algorithm.name, extractable: entry.extractable, usages: [...entry.usages].sort() } : entry);
        }
        db.close();
      }
      return { databases, items: Object.entries(localStorage), session: sessionStorage.length };
    });
    const historyKey = { type: "secret", algorithm: "AES-GCM", extractable: false, usages: ["decrypt", "encrypt"] };
    assert.deepEqual(stored.databases, { "starcast-v2": { "chat-history": [historyKey], "demo-wallet": [] } });
    assert.equal(stored.session, 0);
    for (const [name, value] of stored.items) {
      if (name.startsWith("starcast.v2.chat.")) assert.match(value, /^enc\.chat\.v1\./);
      else assert.doesNotMatch(value, /\bS[A-Z2-7]{55}\b|enc\.v1\.|secret|seed|private/i, name);
    }
  }

  test("signs once, then chats go without it, and nothing of the session key is stored", async () => {
    net.addSeller();
    const key = Keypair.random();
    net.fund(key.publicKey(), 10_000_000n);
    const windows = await installFreighter(key);
    const page = await openPage();
    const dialogs: string[] = [];
    page.on("dialog", async (dialog) => {
      dialogs.push(dialog.type());
      await dialog.accept();
    });
    await beginWallet(page, "freighter");
    await button(page, "Deposit USDC to chat").click();
    const vault = page.getByRole("dialog", { name: "Wallet", exact: true });
    await vault.getByRole("heading", { name: "Freighter" }).waitFor();
    assert.equal(await walletAddress(vault), key.publicKey());
    assert.equal(windows(), 0);
    await vault.getByLabel("USDC", { exact: true }).fill("0.3");
    await button(vault, "Deposit").click();
    await vault.getByText("0.30 USDC to spend on replies", { exact: true }).waitFor();
    await button(vault, "Close drawer").click();
    assert.deepEqual(net.writes, ["deposit", "approve_module"]);
    assert.equal(windows(), 2);
    assert.ok(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))));
    // Neither connecting nor paying makes a database. The first message does, for the key of the saved chats.
    assert.deepEqual(await page.evaluate(() => indexedDB.databases()), []);
    await say(page, "one");
    await say(page, "two");
    await walletButton(page).getByText("0.25 USDC").waitFor();
    assert.equal(windows(), 2);
    const sessionKey = net.ledger.getBuyer(key.publicKey())!.buyerPkHex;
    assert.notEqual(sessionKey, Buffer.from(key.rawPublicKey()).toString("hex"));
    await assertOnlyHistoryKey(page);

    // The next page load has another key, and Freighter signs for it once.
    await page.reload();
    assert.deepEqual(dialogs, ["beforeunload"]);
    await button(page, "Connect").waitFor();
    await beginWallet(page, "freighter");
    await walletButton(page).getByText("0.25 USDC").waitFor();
    await page.locator(".composer-bar").getByText("Encrypted", { exact: true }).waitFor();
    await openVault(page);
    await vault.getByRole("heading", { name: "Freighter" }).waitFor();
    assert.equal(await walletAddress(vault), key.publicKey());
    await button(vault, "Close drawer").click();
    assert.equal(windows(), 3);
    assert.deepEqual(net.writes, ["deposit", "approve_module", "rotate_signing_key"]);
    assert.notEqual(net.ledger.getBuyer(key.publicKey())!.buyerPkHex, sessionKey);
    await receiptsButton(page).click();
    await button(receipts(page), "Pay sellers and close channels").click();
    await receipts(page).getByText(/^The signing key for this channel is no longer available\. Request closure now/).waitFor();
    await button(receipts(page), "Review refund options").waitFor();
    await button(receipts(page), "Close drawer").click();
    await say(page, "three");
    assert.equal(windows(), 3);
    await assertOnlyHistoryKey(page);

    await openVault(page);
    await button(vault, "Disconnect").click();
    await button(vault, "Connect Freighter").waitFor();
    assert.ok(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))));
  });

  test("a refused second signature leaves a funded buyer able to withdraw or retry approval without a second deposit", async () => {
    net.addSeller();
    const key = Keypair.random();
    net.fund(key.publicKey(), 10_000_000n);
    await installFreighter(key, { declineAt: 2 });
    const page = await openPage();
    await beginWallet(page, "freighter");
    await button(page, "Deposit USDC to chat").click();
    const drawer = page.getByRole("dialog", { name: "Wallet", exact: true });
    await drawer.getByLabel("USDC", { exact: true }).fill("0.3010023");
    await button(drawer, "Deposit").click();
    await drawer.getByText(/Your deposit went through.*retry approval/).waitFor();
    await drawer.getByText("Not approved", { exact: true }).waitFor();
    assert.deepEqual(net.writes, ["deposit"]);
    assert.ok(await button(drawer, "Withdraw").isEnabled());
    await button(drawer, "Approve this session").click();
    await drawer.getByText("Approved", { exact: true }).waitFor();
    assert.deepEqual(net.writes, ["deposit", "approve_module"]);
    net.moduleFrozen = true;
    await button(drawer, "Refresh").click();
    await drawer.getByText("Frozen", { exact: true }).waitFor();
    assert.ok(await button(drawer, "Deposit").isDisabled());
    const input = drawer.getByLabel("USDC", { exact: true });
    await input.fill("0.302");
    assert.ok(await button(drawer, "Withdraw").isDisabled());
    await drawer.getByText("Testnet contracts").click();
    await drawer.getByTitle(config.depositsContract).waitFor();
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 720 });
      assert.ok(await drawer.locator(".drawer-scroll").evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    }
    await button(drawer, "Use available amount · 0.3010023 USDC").click();
    assert.equal(await input.inputValue(), "0.3010023");
    await button(drawer, "Withdraw").click();
    await drawer.getByText("Withdrew 0.3010023 USDC").waitFor();
    assert.deepEqual(net.writes, ["deposit", "approve_module", "withdraw"]);
    assert.equal(net.ledger.getBuyer(key.publicKey())!.availableStroops, 0n);
  });

  test("after a failed demo, Enter during Freighter connection cannot queue a paid send", async () => {
    const seller = net.addSeller();
    const key = Keypair.random();
    net.fund(key.publicKey());
    net.ledger.deposit(key.publicKey(), Buffer.from(key.rawPublicKey()).toString("hex"), 2_000_000n);
    net.ledger.approveModule(key.publicKey());
    let allow = () => {};
    const access = new Promise<void>(resolve => { allow = resolve; });
    await installFreighter(key, { access });
    const page = await openPage();
    net.trouble = call => call === "get_buyer"
      ? Response.json({ jsonrpc: "2.0", error: { code: -1, message: "unavailable" } }) : undefined;
    await beginWallet(page);
    await page.getByRole("region", { name: "Wallet setup" }).getByRole("alert").waitFor();
    net.trouble = () => undefined;
    const message = page.getByLabel("Message", { exact: true });
    try {
      await button(page, "Connect Freighter").click();
      await walletButton(page).getByText("Connecting…").waitFor();
      await message.fill("Review manually");
      await message.press("Enter");
      assert.equal(await page.getByText("Sends once your wallet is ready").count(), 0);
    } finally { allow(); }
    await walletButton(page).getByText("0.20 USDC").waitFor();
    await page.getByRole("region", { name: "Wallet setup" }).waitFor({ state: "detached" });
    assert.equal(seller.requests.length, 0);
    assert.equal(await message.inputValue(), "Review manually");
    await message.press("Enter");
    await page.getByText("You said: Review manually", { exact: true }).waitFor();
    assert.deepEqual(seller.model.prompts, ["Review manually"]);
    assert.equal(seller.requests.filter(request => request.op === "infer").length, 1);
  });

  test("a wrong network tells the buyer to reconnect on Testnet without requesting a signature", async () => {
    const windows = await installFreighter(Keypair.random(), { network: "unrelated fixture" });
    const page = await openPage();
    await beginWallet(page, "freighter");
    await page.getByText(/Switch Freighter to Stellar Testnet and reconnect/).waitFor();
    assert.equal(windows(), 0);
    assert.deepEqual(net.writes, []);
  });

  test("is asked for in words when it is missing", async () => {
    const page = await openPage();
    await beginWallet(page, "freighter");
    const alert = page.getByRole("region", { name: "Wallet setup" }).getByRole("alert");
    await alert.getByText("Can’t find Freighter. Install or enable the extension, then reload this page.", { exact: true }).waitFor();
  });
});
