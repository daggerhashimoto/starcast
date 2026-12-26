/** The demo wallet, from nothing to a settled channel, also in two tabs at once. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Keypair } from "@stellar/stellar-sdk";
import { button, everythingStored, forgive, net, openPage, output, say, shows } from "./harness.js";

describe("the demo", () => {
  test("from nothing to an encrypted reply, over a page load, to a settled channel", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    await button(page, "Start demo").click();
    await shows(page, "Step", "ready");
    await shows(page, "Available", "0.2 USDC");
    assert.deepEqual(net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module"]);
    const address = (await output(page, "Account").textContent())!;

    await say(page, "a very private question");
    await page.getByText(/^Receipt [0-9a-f]{12}: 0\.00000\d+ USDC for 4 tokens in and 6 out$/).waitFor();
    await shows(page, "Open channels", "1");
    const [request] = seller.requests;
    assert.ok(request!.headers["x-starcast-e2ee"]);
    assert.ok(seller.requests.every(({ body }) => !body.includes("private")));

    await button(page, "Show secret key").click();
    const secret = (await page.locator("code").textContent())!;
    assert.equal(Keypair.fromSecret(secret).publicKey(), address);
    const seed = Buffer.from(Keypair.fromSecret(secret).rawSecretKey());
    const stored = await everythingStored(page);
    assert.ok(stored.includes("enc.v1."));
    for (const form of [secret, seed.toString("hex"), seed.toString("base64")]) assert.ok(!stored.includes(form));

    await page.reload();
    await shows(page, "Account", address);
    await shows(page, "Step", "ready");
    await shows(page, "Available", "0.15 USDC");
    await button(page, "a very private question").click();
    await page.getByText("You said: a very private question").waitFor();
    await button(page, "Settle open channels").click();
    await page.getByRole("list", { name: "Settled" }).getByText(/: settled$/).waitFor();
    await shows(page, "Open channels", "0");
    assert.equal(net.ledger.getBuyer(address)!.lockedStroops, 0n);
    // Loading the page signed nothing.
    assert.equal(net.writes.length, 5);

    await page.getByLabel("USDC", { exact: true }).fill("0.1");
    await button(page, "Withdraw").click();
    await shows(page, "Available", "0.09\\d+ USDC");
    await button(page, "Delete a very private question").click();
    await button(page, "Delete demo wallet").click();
    await shows(page, "Mode", "none");
    assert.ok(!(await everythingStored(page)).includes("enc.v1."));
  });

  test("asks for USDC by hand if the faucet is empty", async () => {
    net.faucet = "limited";
    const page = await openPage();
    await button(page, "Start demo").click();
    await shows(page, "Step", "needs_manual_faucet");
    await page.getByRole("link", { name: "https://faucet.circle.com" }).waitFor();
    const address = (await output(page, "Account").textContent())!;
    net.accounts.get(address)!.usdc = 200_000_000n;
    await button(page, "Start demo").click();
    await shows(page, "Step", "ready");
    forgive(/429/);
  });

  test("two tabs that start at once share one wallet, and its key cannot be read", async () => {
    // No faucet, so that both come to rest at the same step.
    net.faucet = "missing";
    const pages = await Promise.all([openPage(), openPage()]);
    await Promise.all(pages.map((page) => button(page, "Start demo").click()));
    await Promise.all(pages.map((page) => output(page, "Account").waitFor()));
    const [a, b] = await Promise.all(pages.map((page) => output(page, "Account").textContent()));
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
    await button(first, "Start demo").click();
    await shows(first, "Step", "ready");
    const second = await openPage();
    await say(first, "hello");
    await button(second, "hello").waitFor();
  });
});
