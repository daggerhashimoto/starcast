/** A stand-in for the Freighter extension that speaks its message protocol. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { config } from "../testnet.js";
import { button, context, net, openPage, output, say, shows } from "./harness.js";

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

  test("signs once, then chats go without it, and nothing of the session key is stored", async () => {
    net.addSeller();
    const key = Keypair.random();
    net.fund(key.publicKey(), 10_000_000n);
    const windows = await installFreighter(key);
    const page = await openPage();
    await button(page, "Connect Freighter").click();
    await shows(page, "Mode", "freighter");
    await shows(page, "Blocked by", "no_deposit");
    await page.getByLabel("USDC", { exact: true }).fill("0.3");
    await button(page, "Deposit").click();
    await shows(page, "Available", "0.3 USDC");
    assert.equal(windows(), 2);
    await say(page, "one");
    await say(page, "two");
    assert.equal(windows(), 2);
    const sessionKey = net.ledger.getBuyer(key.publicKey())!.buyerPkHex;
    assert.notEqual(sessionKey, Buffer.from(key.rawPublicKey()).toString("hex"));
    const databases = await page.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name));
    assert.deepEqual(databases, []);

    // The next page load has another key, and Freighter signs for it once.
    await page.reload();
    await shows(page, "Mode", "none");
    await button(page, "Connect Freighter").click();
    await shows(page, "Available", "0.25 USDC");
    await output(page, "Blocked by").waitFor({ state: "detached" });
    assert.equal(windows(), 3);
    assert.notEqual(net.ledger.getBuyer(key.publicKey())!.buyerPkHex, sessionKey);
    await say(page, "three");
    assert.equal(windows(), 3);
  });

  test("is asked for in words when it is missing", async () => {
    const page = await openPage();
    await button(page, "Connect Freighter").click();
    await page.getByRole("region", { name: "Wallet" }).getByRole("alert").filter({ hasText: "Freighter was not found" }).waitFor();
  });
});
