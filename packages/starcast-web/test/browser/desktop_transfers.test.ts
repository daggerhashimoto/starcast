import assert from "node:assert/strict";
import { test } from "node:test";
import type { Page } from "playwright";
import { waitFor } from "../support.js";
import * as h from "./desktop_harness.js";
import { button, openApp, purse, sheet } from "./desktop_harness.js";

const balance = (page: Page, usdc: string) => purse(page).getByText(usdc + " USDC", { exact: true }).waitFor();
const reminders = (page: Page) => page.evaluate(() =>
  Object.keys(localStorage).filter(key => key.startsWith("starcast.v2.transfer.v1.")).map(key => localStorage.getItem(key)));
const delay = () => Response.json({ jsonrpc: "2.0", error: { code: -1, message: "delay" } });

/** Let the fake ledger accept the payment. Only the confirmation polling delay is shortened. */
async function loseConfirmation(page: Page) {
  h.net.losesSendReplies = true;
  h.net.trouble = call => call === "getTransaction" ? delay() : undefined;
  await page.evaluate(() => {
    const clock: Window = window;
    const later = clock.setTimeout.bind(clock);
    clock.setTimeout = (run, ms, ...args) => later(run, ms === 1_500 ? 0 : ms, ...args);
  });
}

function restoreConfirmation() {
  h.net.losesSendReplies = false;
  h.net.trouble = () => undefined;
}

async function withdraw(page: Page) {
  await purse(page).click();
  await button(page, "Withdraw…").click();
  const dialog = sheet(page, "Withdraw");
  await dialog.getByRole("textbox").fill("0.1");
  await button(dialog, "Withdraw").click();
  return dialog;
}

test("lost withdrawal acknowledgement, failed check and relaunch keep only the withdrawn money out", async () => {
  h.net.addSeller();
  const address = h.giveWallet();
  const page = await openApp();
  await balance(page, "0.25");
  await loseConfirmation(page);
  const dialog = await withdraw(page);
  await dialog.getByText("Withdrawal awaiting confirmation").waitFor();
  assert.ok(await button(dialog, "Withdraw").isDisabled());
  const hash = await dialog.getByText(/^[0-9a-f]{64}$/).innerText();
  assert.deepEqual(await reminders(page), [hash]);
  assert.equal(h.net.accounts.get(address)!.usdc, 1_000_000n);
  const signed = [...h.app.signed];
  await button(dialog, "Check status").click();
  await dialog.getByText(/We can’t confirm this transfer yet/).waitFor();
  assert.deepEqual(await reminders(page), [hash]);
  assert.deepEqual(h.net.writes, ["withdraw"]);
  await page.close();

  const again = await openApp();
  await balance(again, "0.15");
  await purse(again).click();
  await button(again, "Review Transfer…").click();
  const recovered = sheet(again, "Withdraw");
  await recovered.getByText(hash, { exact: true }).waitFor();
  restoreConfirmation();
  await button(recovered, "Check status").click();
  await recovered.getByText(/Withdrawal confirmed on Testnet/).waitFor();
  assert.deepEqual(await reminders(again), []);
  assert.deepEqual(h.app.signed, signed, "neither checking nor reopening signs anything");
  await button(recovered, "Cancel").click();
  await purse(again).click();
  await button(again, "Add Funds…").click();
  h.net.accounts.get(address)!.usdc = 4_000_000n;
  await sheet(again, "Add funds").getByText("0.30 USDC added.").waitFor();
  assert.equal(h.net.accounts.get(address)!.usdc, 1_000_000n);
  assert.deepEqual(h.net.writes, ["withdraw", "deposit"]);
});

test("clearing a deposit reminder does not sign or automatically submit a second deposit", async () => {
  h.net.addSeller();
  const address = h.giveWallet();
  const page = await openApp();
  await balance(page, "0.25");
  await loseConfirmation(page);
  await purse(page).click();
  await button(page, "Add Funds…").click();
  const dialog = sheet(page, "Add funds");
  h.net.accounts.get(address)!.usdc = 5_000_000n;
  await dialog.getByText("Deposit awaiting confirmation").waitFor();
  h.net.accounts.get(address)!.usdc = 3_000_000n;
  const signed = [...h.app.signed];
  await button(dialog, "I checked it elsewhere").click();
  await button(dialog, "Keep reminder").click();
  assert.equal((await reminders(page)).length, 1);
  await button(dialog, "I checked it elsewhere").click();
  await button(dialog, "Clear reminder").click();
  await dialog.getByText(/Reminder cleared/).waitFor();
  await button(dialog, "Add 0.30 USDC").waitFor();
  assert.deepEqual(await reminders(page), []);
  await page.close();

  restoreConfirmation();
  const again = await openApp();
  await balance(again, "0.75");
  await purse(again).click();
  await button(again, "Review Deposit…").click();
  const recovered = sheet(again, "Add funds");
  await button(recovered, "Add 0.30 USDC").waitFor();
  assert.deepEqual(h.net.writes, ["deposit"]);
  assert.deepEqual(h.app.signed, signed);
  await button(recovered, "Add 0.30 USDC").click();
  await recovered.getByText("0.30 USDC added.").waitFor();
  assert.deepEqual(h.net.writes, ["deposit", "deposit"]);
});

test("an interrupted first deposit is checked before separately finishing setup", async () => {
  h.net.addSeller();
  const page = await openApp();
  let failedLookups = 0;
  h.net.trouble = call => {
    if (call !== "getTransaction" || !h.net.writes.includes("deposit")) return undefined;
    failedLookups++;
    return delay();
  };
  await button(page, "Set Up").click();
  await page.waitForFunction(() => Object.keys(localStorage).some(key =>
    key.startsWith("starcast.v2.transfer.v1.") && key.endsWith(".deposit")));
  await waitFor(() => failedLookups > 0, "the first confirmation lookup failed");
  const signed = [...h.app.signed];
  await page.close();

  const again = await openApp();
  const recovery = sheet(again, "Add funds");
  await recovery.getByText("Deposit awaiting confirmation").waitFor();
  restoreConfirmation();
  await button(recovery, "Check status").click();
  await recovery.getByText(/Deposit confirmed on Testnet/).waitFor();
  await button(recovery, "Finish setup").waitFor();
  assert.deepEqual(await reminders(again), []);
  await again.close();

  const afterCheck = await openApp();
  const setup = sheet(afterCheck, "Add funds");
  await button(setup, "Finish setup").waitFor();
  assert.deepEqual(h.net.writes, ["friendbot", "change_trust", "faucet", "deposit"]);
  assert.deepEqual(h.app.signed, signed, "a status check must not sign the remaining setup steps");
  await button(setup, "Finish setup").click();
  await balance(afterCheck, "0.25");
  await button(setup, "Done").click();
  assert.deepEqual(h.net.writes, ["friendbot", "change_trust", "faucet", "deposit", "approve_module", "deposit"]);
});

test("temporary withdrawal reminders need consent and the amount remains protected in memory", async () => {
  h.net.addSeller();
  const address = h.giveWallet();
  const page = await openApp();
  await balance(page, "0.25");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith("starcast.desktop.kept.") || key.startsWith("starcast.v2.transfer.")) return;
      write.call(this, key, value);
    };
  });
  await loseConfirmation(page);
  const signed = [...h.app.signed];
  const dialog = await withdraw(page);
  await button(dialog, "Go Back").click();
  assert.deepEqual(h.app.signed, signed);
  await button(dialog, "Withdraw").click();
  await button(dialog, "Withdraw anyway").click();
  const review = sheet(page, "Withdraw 0.1 Testnet USDC?");
  await button(review, "Cancel").click();
  await dialog.getByText(/Transfer cancelled/).waitFor();
  assert.deepEqual(h.app.signed, signed);
  await button(dialog, "Withdraw").click();
  await button(dialog, "Withdraw anyway").click();
  await button(review, "Withdraw without saving").click();
  await dialog.getByText(/This reminder disappears when you close the window/).waitFor();
  assert.deepEqual(await reminders(page), []);
  restoreConfirmation();
  await button(dialog, "Check status").click();
  await dialog.getByText(/Withdrawal confirmed on Testnet/).waitFor();
  await dialog.getByText(/After a restart, withdrawn funds may move back/).waitFor();
  assert.equal(h.net.accounts.get(address)!.usdc, 1_000_000n);
  assert.deepEqual(h.net.writes, ["withdraw"]);
});

test("a saved hash with no withdrawal amount requires a choice before automatic deposits resume", async () => {
  h.net.addSeller();
  const address = h.giveWallet();
  const page = await openApp();
  await balance(page, "0.25");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (!key.startsWith("starcast.desktop.kept.")) write.call(this, key, value);
    };
  });
  await loseConfirmation(page);
  const dialog = await withdraw(page);
  await dialog.getByText(/automatic deposits could move/).waitFor();
  assert.deepEqual(h.net.writes, []);
  await button(dialog, "Withdraw anyway").click();
  await dialog.getByText("Withdrawal awaiting confirmation").waitFor();
  assert.equal((await reminders(page)).length, 1);
  await page.close();

  restoreConfirmation();
  const again = await openApp();
  await balance(again, "0.15");
  await purse(again).click();
  await button(again, "Review Transfer…").click();
  await button(sheet(again, "Withdraw"), "Check status").click();
  const keep = "Keep 0.10 USDC in wallet and resume";
  await button(again, keep).waitFor();
  assert.deepEqual(await reminders(again), []);
  await again.close();

  const reviewed = await openApp();
  await balance(reviewed, "0.15");
  await purse(reviewed).click();
  await button(reviewed, "Review Withdrawal…").click();
  await button(reviewed, keep).click();
  await button(reviewed, "Add to Chat Balance").waitFor();
  assert.deepEqual(h.net.writes, ["withdraw"]);
  assert.equal(h.net.accounts.get(address)!.usdc, 1_000_000n);
});

test("when kept amounts cannot be read, only an explicit decision can add the wallet balance", async () => {
  h.net.addSeller();
  const address = h.giveWallet();
  const ready = await openApp();
  await balance(ready, "0.25");
  await ready.close();
  h.net.accounts.get(address)!.usdc = 1_000_000n;
  await h.context.addInitScript(() => {
    const read = Storage.prototype.getItem;
    Storage.prototype.getItem = function (key) {
      if (key.startsWith("starcast.desktop.kept.")) throw new DOMException("unavailable", "SecurityError");
      return read.call(this, key);
    };
  });
  const page = await openApp();
  await balance(page, "0.25");
  await purse(page).click();
  await button(page, "Add Funds…").click();
  const dialog = sheet(page, "Add funds");
  await dialog.getByText(/couldn’t check how much to leave/).waitFor();
  assert.deepEqual(h.net.writes, []);
  await button(dialog, "Add 0.10 USDC and resume").click();
  await dialog.getByText("0.10 USDC added.").waitFor();
  assert.deepEqual(h.net.writes, ["deposit"]);
  assert.equal(h.net.accounts.get(address)!.usdc, 0n);
});
