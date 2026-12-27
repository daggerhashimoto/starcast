import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { waitFor } from "../support.js";
import * as h from "./desktop_harness.js";
import { button, openApp, purse, say, setUp } from "./desktop_harness.js";

describe("the first start", () => {
  test("goes from one button to a paid reply", async () => {
    const seller = h.net.addSeller();
    const page = await openApp();
    await page.getByRole("heading", { name: "Set up Starcast" }).waitFor();
    assert.equal(await page.getByRole("button").count(), 1);
    await setUp(page);
    assert.deepEqual(h.net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module", "deposit"]);
    await page.waitForFunction(() => document.activeElement?.tagName === "TEXTAREA");

    const reply = await say(page, "Hello over there, friend");
    assert.deepEqual(seller.model.prompts, ["Hello over there, friend"]);
    await button(reply, /0\.0+\d+ USDC/).waitFor();
    await purse(page).getByText("0.20 USDC").waitFor();
    assert.equal(await page.getByRole("heading", { level: 1 }).textContent(), "Hello over there, friend");
    // Encrypted on the way, and no key ever came to the page.
    assert.ok(!seller.requests.some(({ body }) => body.includes("friend")));
    const stored = await h.everythingStored(page);
    assert.doesNotMatch(stored, /demo_wallet|S[A-Z2-7]{55}/);
    assert.ok(stored.endsWith("[]]"), "the page keeps no database");
    await waitFor(() => !h.app.isBusy, "the app may close");
  });
});
