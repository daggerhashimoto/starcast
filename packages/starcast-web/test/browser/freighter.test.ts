/** A stand-in for the Freighter extension that speaks its message protocol. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import type { Page } from "playwright";
import { config } from "../testnet.js";
import { button, context, field, net, openPage, openVault, receipts, say, walletAddress, walletButton } from "./harness.js";

describe("Freighter", () => {
  /** What the extension puts into each page. Its answers come from `sign` below. */
  const installFreighter = async (key: Keypair) => {
    let windows = 0;
    await context.exposeFunction("signLikeFreighter", (xdr: string) => {
      windows += 1;
      const transaction = TransactionBuilder.fromXDR(xdr, config.networkPassphrase);
      transaction.sign(key);
      return transaction.toXDR();
    });
    await context.addInitScript(
      ({ publicKey, networkPassphrase }) => {
        const page = window as unknown as { freighter: boolean; signLikeFreighter: (xdr: string) => Promise<string> };
        page.freighter = true;
        window.addEventListener("message", async ({ data }) => {
          if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
          const answers: Record<string, () => Promise<object> | object> = {
            REQUEST_CONNECTION_STATUS: () => ({ isConnected: true }),
            REQUEST_ACCESS: () => ({ publicKey }),
            REQUEST_PUBLIC_KEY: () => ({ publicKey }),
            REQUEST_NETWORK_DETAILS: () => ({
              networkDetails: { network: "TESTNET", networkName: "Test Net", networkUrl: "", networkPassphrase },
            }),
            SUBMIT_TRANSACTION: async () => ({
              signedTransaction: await page.signLikeFreighter(data.transactionXdr),
              signerAddress: publicKey,
            }),
          };
          const answer = await answers[data.type]?.();
          window.postMessage({ source: "FREIGHTER_EXTERNAL_MSG_RESPONSE", messagedId: data.messageId, ...answer }, "*");
        });
      },
      { publicKey: key.publicKey(), networkPassphrase: config.networkPassphrase },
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
          stores[store] = entries.map((entry) => entry instanceof CryptoKey
            ? { type: entry.type, algorithm: entry.algorithm.name, extractable: entry.extractable, usages: entry.usages } : entry);
        }
        db.close();
      }
      return { databases, items: Object.entries(localStorage), session: sessionStorage.length };
    });
    const historyKey = { type: "secret", algorithm: "AES-GCM", extractable: false, usages: ["encrypt", "decrypt"] };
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
    await button(page, "Connect Freighter").click();
    await button(page, "Deposit USDC to chat").click();
    const vault = page.getByRole("dialog", { name: "Vault & Wallet" });
    await vault.getByRole("heading", { name: "Freighter" }).waitFor();
    assert.equal(await walletAddress(vault), key.publicKey());
    assert.equal(windows(), 0);
    await vault.getByLabel("USDC", { exact: true }).fill("0.3");
    await button(vault, "Deposit").click();
    await field(vault, "Available").getByText("0.30 USDC", { exact: true }).waitFor();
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
    await button(page, "Start Private Chat in 10s").waitFor();
    await button(page, "Connect Freighter").click();
    await walletButton(page).getByText("0.25 USDC").waitFor();
    await page.locator(".composer-bar").getByText("End-to-end encrypted", { exact: true }).waitFor();
    await openVault(page);
    await vault.getByRole("heading", { name: "Freighter" }).waitFor();
    assert.equal(await walletAddress(vault), key.publicKey());
    await button(vault, "Close drawer").click();
    assert.equal(windows(), 3);
    assert.deepEqual(net.writes, ["deposit", "approve_module", "rotate_signing_key"]);
    assert.notEqual(net.ledger.getBuyer(key.publicKey())!.buyerPkHex, sessionKey);
    await button(page, "Receipts & Channels").click();
    await button(receipts(page), "Settle Channel").click();
    await receipts(page).getByText(/^The key that opened this channel is gone\. Request a close/).waitFor();
    await button(receipts(page), "Reclaim Channel").waitFor();
    await button(receipts(page), "Close drawer").click();
    await say(page, "three");
    assert.equal(windows(), 3);
    await assertOnlyHistoryKey(page);

    await openVault(page);
    await button(vault, "Disconnect").click();
    await button(vault, "Connect Freighter").waitFor();
    assert.ok(await page.evaluate(() => window.dispatchEvent(new Event("beforeunload", { cancelable: true }))));
  });

  test("is asked for in words when it is missing", async () => {
    const page = await openPage();
    await button(page, "Connect Freighter").click();
    const alert = page.getByRole("region", { name: "Wallet" }).getByRole("alert");
    await alert.getByText("Freighter was not found. Install the extension and load the page again.", { exact: true }).waitFor();
  });
});
