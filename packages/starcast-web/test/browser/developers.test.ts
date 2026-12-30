import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { signReceipt } from "@starcast/protocol";
import type { Page } from "playwright";
import { marketLink } from "../../src/lib/navigation.js";
import type { Selection } from "../../src/lib/selection.js";
import { diagnosticFixture } from "../developerFixture.js";
import { MODEL, offering } from "../support.js";
import { button, context, forgive, net, openPage, origin, prepareClipboard, sellerDetails } from "./harness.js";

const download = (page: Page) => button(page, "Download profile");
const profileFile = async (page: Page) => {
  const [file] = await Promise.all([page.waitForEvent("download"), download(page).click()]);
  assert.equal(file.suggestedFilename(), "starcast-selection.json");
  return JSON.parse(await readFile(await file.path(), "utf8")) as Selection;
};
const shot = async (page: Page, name: string) => {
  if (process.env.STARCAST_WEB_PREVIEW) await page.screenshot({ path: `${process.env.STARCAST_WEB_PREVIEW}/${name}.png` });
};
const link = (seller: string) => origin + "/" + marketLink({ model: MODEL, seller }, "developers");

async function guide(page: Page, name: string) {
  const trigger = button(page.getByRole("group", { name: "Developer guides" }), name);
  await trigger.focus();
  await page.keyboard.press("Space");
  assert.equal(await trigger.getAttribute("aria-pressed"), "true");
}

async function checkWidth(page: Page) {
  const overflow = await page.locator(".page-scroll:visible, .developer-guides, .developer-section, .developer-page :is(.profile-head, .tool-route, .tool-export, .profile-ready, .tool-endpoint, .developer-guide-bar, button, .command, code, dd, summary, .key-limits, .proof-import):visible").evaluateAll(
    els => els.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
      .map(el => [el.className, el.clientWidth, el.scrollWidth]));
  assert.deepEqual(overflow, []);
}

test("an empty directory provides a way to recover without choosing a seller for the buyer", async () => {
  const page = await context.newPage();
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto(origin + "/#developers");
  const model = page.getByLabel("Model", { exact: true });
  const choice = page.getByLabel("Seller", { exact: true });
  await page.getByText(/No signed offers yet/).waitFor();
  assert.ok(await model.isDisabled());
  assert.ok(await choice.isDisabled());
  assert.ok(await download(page).isDisabled());
  await checkWidth(page);
  net.addSeller();
  await button(page.locator(".configurator"), "Refresh").click();
  await model.selectOption(MODEL);
  assert.equal(await choice.inputValue(), "");
  assert.ok(await download(page).isDisabled());
  await page.getByText(/1 seller available for cURL/).waitFor();
  assert.deepEqual(net.writes, []);
});

test("an explicit client switch keeps the seller and limits and never drops a required tool filter", async () => {
  // The seller offers text chat and does not declare support for tool calls.
  const seller = net.addSeller();
  const page = await context.newPage();
  await page.setViewportSize({ width: 320, height: 680 });
  await page.goto(link(seller.signer.publicKeyHex));
  await page.getByLabel("Max per request").fill("0.005");
  await button(page, "Cursor").click();
  const profile = page.locator(".configurator");
  await profile.locator(".notice").getByText(/Tool support is missing or unconfirmed/).waitFor();
  assert.ok(await download(page).isDisabled());
  await checkWidth(page);
  await button(page, "Switch to cURL").press("Enter");
  assert.ok(await button(page, "cURL").evaluate(el => el === document.activeElement));
  assert.equal(await page.getByLabel("Seller", { exact: true }).inputValue(), seller.signer.publicKeyHex);
  const selected = await profileFile(page);
  assert.equal(selected.max_turn_stroops, "50000");
  assert.equal(selected.required.tools, false);
  await checkWidth(page);
  await button(page, "Continue to Local setup").press("Enter");
  assert.ok(await button(page, "Local setup").evaluate(el => el === document.activeElement));
  await page.getByText("Run a paid test and export receipts").click();
  await button(page, "Copy approve test").waitFor();
  await button(page, "OpenAI SDK").click();
  assert.equal(await button(page, "Copy approve test").count(), 0);
  await page.goto(link(seller.signer.publicKeyHex) + "&require=Tools");
  await profile.getByText("Market filters · Tools").waitFor();
  await profile.locator(".notice").getByText(/Tool support is missing or unconfirmed/).waitFor();
  assert.equal(await profile.getByRole("button", { name: /^Switch to/ }).count(), 0);
  assert.ok(await download(page).isDisabled());
  assert.deepEqual(net.writes, []);
  assert.equal(seller.requests.length, 0);
});

test("custom ports update every guide, SDK language, manual setting and the command palette without changing the profile", async () => {
  const seller = net.addSeller();
  seller.offered = { ...offering, supports_tools: true, protocols: ["openai-chat", "openai-responses", "anthropic-messages"] };
  await prepareClipboard();
  const page = await context.newPage();
  await page.goto(link(seller.signer.publicKeyHex));
  const input = page.getByLabel("Local port", { exact: true });
  assert.equal(await input.inputValue(), "8787");
  await input.fill("8377");
  const profile = await profileFile(page);
  assert.doesNotMatch(JSON.stringify(profile), /"port":|127\.0\.0\.1:8377/);
  const exportLine = page.locator(".buyer-setup .command code").filter({ hasText: "activity export --proof" });
  assert.ok((await exportLine.textContent())?.includes("--selection-id " + profile.selection_id + " --client curl"));
  const palette = page.getByRole("dialog", { name: "Command palette" });
  const copyProxy = async (message: RegExp) => {
    await page.keyboard.press("ControlOrMeta+k");
    await palette.getByRole("combobox").fill("proxy");
    await palette.getByRole("option", { name: /^Copy the proxy command/, selected: true }).waitFor();
    await page.keyboard.press("Enter");
    await palette.getByRole("status").getByText(message).waitFor();
    await page.keyboard.press("Escape");
    await palette.waitFor({ state: "detached" });
    return page.evaluate(() => navigator.clipboard.readText());
  };
  const copied = await copyProxy(/^Copied/);
  assert.match(copied, /--port 8377 --require-e2ee --evidence encrypted/);
  await button(page, "Cursor").click();
  assert.equal(await exportLine.count(), 0, "changing clients clears the previous profile's export command");
  await page.getByText("http://127.0.0.1:8377/v1", { exact: true }).waitFor();
  for (const [client, base, ts, py] of [["OpenAI SDK", "/v1", "openai@7.82.1", "openai==3.76.1"],
    ["Anthropic SDK", "", "@anthropic-ai/sdk@1.25.0", "anthropic==2.25.0"]]) {
    await button(page, client).click();
    const code = page.locator(".code-block pre code");
    if (!await code.isVisible()) await page.getByText("Application code").click();
    for (const [language, pin] of [["TypeScript", ts], ["Python", py]]) {
      await button(page, language).click();
      await page.locator(".sdk-evidence").getByText(pin, { exact: true }).waitFor();
      assert.ok((await code.textContent())!.includes(`"http://127.0.0.1:8377${base}"`));
    }
    assert.doesNotMatch((await page.locator(".command code").allTextContents()).join("\n"), /--port 8787/);
  }
  await input.fill("65536");
  assert.equal(await input.getAttribute("aria-invalid"), "true");
  assert.equal(await page.locator(".developer-page .command, .tool-endpoint .copy-btn").count(), 0);
  assert.equal(await download(page).isDisabled(), true);
  assert.equal(await copyProxy(/Enter a valid local port/), copied);
  await button(page, "Use 8787").click();
  assert.equal(await input.inputValue(), "8787");
  assert.deepEqual(net.writes, []);
  assert.equal(seller.requests.length, 0);
});

test("diagnostic import is ephemeral, local and distinct from a checked receipt", async () => {
  const seller = net.addSeller();
  const page = await context.newPage();
  const listeners: string[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== origin && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) listeners.push(url.origin);
  });
  await page.goto(link(seller.signer.publicKeyHex));
  await page.setViewportSize({ width: 320, height: 658 });
  await guide(page, "Diagnose");
  const input = page.getByLabel("Read diagnostic file");
  const upload = (data: unknown) => input.setInputFiles({ name: "private-name.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(data)) });
  const report = diagnosticFixture(MODEL, 8787);
  const exportLine = page.locator(".developer-section .command code");
  assert.match((await exportLine.textContent())!, /^umask 077 && starcast diagnose .*--port 8787 > starcast-diagnose.json$/);
  await page.getByLabel("Also check agent.key on this computer").check();
  assert.match((await exportLine.textContent())!, /--key-file .\/agent.key/);
  await upload({ verified_client: true, success: true });
  await page.getByText(/Use the full Testnet report/).waitFor();
  await upload({ ...report, client: "openai" });
  await page.getByText(/Choose a report for this client/).waitFor();
  await upload(report);
  await page.getByText(/remaining limits and unresolved holds/).waitFor();
  assert.equal(await input.inputValue(), "");
  assert.doesNotMatch(await page.locator("body").innerText(), /private-|Verified test receipts/);
  await checkWidth(page);
  await shot(page, "developer-diagnosis");
  await upload({ ...report, issues: [], ok: true, ready_for_planned_workload: true, budgets: [{ workload_fits: true }] });
  await page.getByText(/No issues reported/).waitFor();
  assert.equal(await page.getByText("Verified test receipts").count(), 0);
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage])), /private-|starcast-diagnose/);
  const fresh = await profileFile(page);
  await page.locator(".diagnosis-result").waitFor({ state: "detached" });
  await upload(report);
  await page.getByText(/differs from the latest download/).waitFor();
  await upload({ ...report, offers: [{ model: MODEL, seller: seller.signer.publicKeyHex }],
    policy: { ...report.policy, selection_id: fresh.selection_id, max_turn_stroops: fresh.max_turn_stroops,
      daily_budget_stroops: fresh.daily_budget_stroops, max_output_tokens: fresh.max_output_tokens } });
  await page.getByText(/match your latest download/).waitFor();
  await page.getByLabel("Local port").fill("8377");
  assert.equal(await page.locator(".diagnosis-result").count(), 0);
  await upload(report);
  await page.getByText(/Choose a report for this client/).waitFor();
  await guide(page, "Local setup");
  assert.equal(await page.locator(".guide > li:visible").count(), 4);
  assert.deepEqual(listeners, []);
  assert.deepEqual(net.writes, []);
  assert.equal(seller.requests.length, 0);
});

test("keyboard access to key limits and gateway lifecycle commands remains usable at 320 pixels", async () => {
  const seller = net.addSeller();
  const page = await context.newPage();
  await page.goto(link(seller.signer.publicKeyHex));
  await page.setViewportSize({ width: 320, height: 702 });
  await page.getByLabel("Local port").fill("8377");
  const section = page.locator(".developer-section");
  const expand = async () => {
    for (const summary of await section.locator("summary").all()) {
      await summary.focus();
      await page.keyboard.press("Enter");
    }
  };
  await guide(page, "Tool keys");
  await expand();
  const issue = section.locator(".command code").filter({ hasText: "tools issue" });
  await section.getByLabel("Daily USDC").fill("1.0");
  await section.getByText(/cannot exceed/).waitFor();
  assert.equal(await issue.count(), 0);
  await section.getByLabel("Daily USDC").fill("0.05");
  await section.getByLabel("Requests per minute").fill("10");
  await section.getByLabel("Simultaneous requests").fill("2");
  await section.getByLabel("Expire this key after one hour").check();
  assert.match((await issue.textContent())!, /--port 8377 .*--daily-stroops 500000 --rpm 10 --concurrent 2 --expires-at-unix/);
  const keys = (await section.locator(".command code").allTextContents()).join("\n");
  for (const action of ["tools list", "tools rotate", "tools revoke", "setup restore", "activity reconcile"]) assert.ok(keys.includes(action));
  assert.doesNotMatch(keys, /--port 8787|--consent|--approve/);
  await checkWidth(page);
  await shot(page, "developer-keys");
  const restricted = await issue.textContent();
  await guide(page, "Local setup");
  assert.equal(await page.locator(".buyer-setup .command code").filter({ hasText: "tools issue" }).textContent(), restricted);
  await guide(page, "Gateway");
  await expand();
  const commands = await section.locator(".command code").allTextContents();
  assert.ok(commands.every(value => value.includes("starcast gateway") && value.includes("--state-dir")));
  assert.ok(commands.some(value => value.includes("gateway start") && value.includes("--port 8377 --require-e2ee")));
  assert.ok(commands.some(value => value.includes("tools issue") && value.includes("--port 8377") && value.includes("--client curl")));
  assert.doesNotMatch(commands.join("\n"), /--deposit|--approve|--port 8787|--wallet/);
  await checkWidth(page);
  await shot(page, "developer-gateway");
  assert.equal(await page.locator('.developer-section input, .developer-page input[type="password"]').count(), 0);
  assert.deepEqual(net.writes, []);
  assert.equal(seller.requests.length, 0);
});

test("handoff pins the seller, rechecks terms, and never treats an incompatible switch as consent", async () => {
  const seller = net.addSeller();
  const second = net.addSeller();
  const page = await openPage();
  await page.getByRole("link", { name: "Market", exact: true }).click();
  await button(page, "Details of " + MODEL).click();
  await sellerDetails(page, seller.signer.stellarAddress).click();
  await button(page, "Use in tools").click();
  const choice = page.getByLabel("Seller", { exact: true });
  await choice.waitFor();
  assert.equal(await choice.inputValue(), seller.signer.publicKeyHex);
  await button(page, "Codex").click();
  await page.getByText(/This seller doesn’t support your tool’s API/).filter({ visible: true }).first().waitFor();
  assert.equal(await download(page).isDisabled(), true);
  await button(page, "cURL").click();
  assert.equal(await choice.inputValue(), seller.signer.publicKeyHex);
  await page.getByLabel("Max per request").fill("0.0000001");
  await page.getByText(/This request could cost/).waitFor();
  assert.equal(await page.getByLabel("Max per request").getAttribute("aria-invalid"), "true");
  assert.equal(await download(page).isDisabled(), true);
  await page.getByLabel("Max per request").fill("0.0002");
  await page.getByText(/No room for input tokens/).waitFor();
  assert.equal(await download(page).isDisabled(), true);
  await page.getByLabel("Max per request").fill("0.005");
  await page.getByLabel("Daily budget").fill("0.004");
  assert.equal(await download(page).isDisabled(), true);
  await page.getByText(/daily budget at or above/).waitFor();
  await page.getByLabel("Daily budget").fill("0.10");
  await page.getByText("Token estimate", { exact: true }).click();
  const input = page.getByLabel("Total input", { exact: true });
  await input.fill("");
  assert.ok(await download(page).isDisabled());
  await input.pressSequentially("1000");
  assert.ok(await input.isVisible());
  assert.equal(await input.inputValue(), "1000");
  await page.getByText(/Maximum cost for these settings 0.0002000 USDC.*28,172 bytes/).waitFor();
  await page.getByText("Token estimate", { exact: true }).click();
  await page.getByText("Allow backup sellers").click();
  await page.getByText(/reuse the X-Starcast-Seller header/).waitFor();
  await page.getByRole("checkbox", { name: new RegExp(second.signer.stellarAddress) }).check();
  const profile = await profileFile(page);
  assert.deepEqual(profile.sellers.map(s => s.seller_id), [seller.signer.publicKeyHex, second.signer.publicKeyHex]);
  assert.equal(profile.max_turn_stroops, "50000");
  seller.offered = { ...offering, pricing_nusd: { ...offering.pricing_nusd, input: 950 } };
  await download(page).click();
  await page.getByText(/An offer changed/).waitFor();
  assert.equal(await download(page).isDisabled(), true);
  assert.equal(await choice.inputValue(), seller.signer.publicKeyHex);
  assert.deepEqual(net.writes, []);
  assert.equal(seller.requests.length + second.requests.length, 0);
});

test("the browser matches a signed CLI test after reload without trusting a success flag or persisting a key", async () => {
  const seller = net.addSeller();
  const page = await context.newPage();
  await page.goto(link(seller.signer.publicKeyHex));
  const profile = await profileFile(page);
  const id = profile.selection_id;
  const receipt = signReceipt(seller.signer, {
    receipt_version: 1, request_id: `sct_${id}_curl_00000000000000`, channel_id: "98".repeat(32),
    seller_ed25519_pk: seller.signer.publicKeyHex, service_id: MODEL, seq: "1",
    usage: { input_tokens: 18, cache_read_tokens: 0, cache_write_tokens: 0, output_tokens: 5, reasoning_tokens: 0 },
    pricing_nusd: offering.pricing_nusd, turn_nusd: "2640", cumulative_nusd: "2640", cumulative_amount_stroops: "27",
    request_hash: "ed".repeat(32), response_hash: "bd".repeat(32), finish_reason: "stop", issued_at_unix: Math.floor(Date.now() / 1000),
  });
  const proof = { schema: "starcast-cli-receipts-v1", network: "stellar-testnet", receipts: [
    { client: "curl", protocol: "openai-chat", selection_id: id, receipt },
  ] };
  await page.waitForFunction(key => Object.keys(localStorage).some(k => k.endsWith(key)), id);
  await page.reload();
  const input = page.getByLabel("Import test receipts");
  const load = (body: unknown) => input.setInputFiles({ name: "test.json", mimeType: "application/json",
    buffer: Buffer.from(JSON.stringify(body)) });
  await load({ success: true });
  await page.getByText(/Choose a Testnet receipt file/).waitFor();
  await load(proof);
  await page.getByText("Verified test receipts").waitFor();
  await page.getByText(/1 receipt checked · 1 added/).waitFor();
  await load(proof);
  await page.getByText(/1 receipt checked · 0 added/).waitFor();
  assert.doesNotMatch(await page.evaluate(() => JSON.stringify(Object.values(localStorage))), /sct_|selection_id|turn_nusd/);
  const requests: string[] = [];
  page.on("request", request => requests.push(request.url()));
  await page.reload();
  await page.getByText("Recent profile tests (1)").click();
  await page.locator(".tested-profiles").getByRole("button").click();
  const bill = page.getByRole("dialog", { name: "Request details" });
  await bill.getByTitle(id, { exact: true }).waitFor();
  await bill.getByTitle(receipt.request_id, { exact: true }).waitFor();
  assert.equal(new URL(page.url()).hash, "#activity/requests");
  await bill.getByText("Summary only", { exact: true }).waitFor();
  // The imported profile says what the client requested. The receipt alone cannot prove transport.
  assert.equal(await bill.getByText("Encrypted", { exact: true }).count(), 0);
  assert.doesNotMatch(await bill.innerText(), /can read|processing undeclared|not encrypted/i);
  await button(bill, "Check channel on Testnet").waitFor();
  assert.ok(!requests.some(url => url.includes(receipt.channel_id) || url.includes(receipt.request_id)));
  await button(bill, "Check channel on Testnet").click();
  await bill.getByText(/Couldn’t load channel history/).waitFor();
  assert.ok(requests.some(url => url.includes("/v1/channels/" + receipt.channel_id)));
  assert.ok(!requests.some(url => url.includes(receipt.request_id)));
  // The offline ledger never opened this example channel.
  forgive(new RegExp(`404 .*v1/channels/${receipt.channel_id}`));
  assert.deepEqual(net.writes, []);
});

test("the six clients share an endpoint with the correct protocol, fit narrow screens and keep test approval separate", async () => {
  const seller = net.addSeller();
  seller.offered = { ...offering, supports_tools: true, protocols: ["openai-chat", "openai-responses", "anthropic-messages"] };
  const page = await context.newPage();
  await page.goto(link(seller.signer.publicKeyHex));
  for (const [name, path] of [["Codex", "/v1/responses"], ["Claude Code", "/v1/messages"], ["cURL", "/v1/chat/completions"],
    ["Cursor", "/v1/chat/completions"], ["Anthropic SDK", "/v1/messages"], ["OpenAI SDK", "/v1/chat/completions"]] as const) {
    await button(page, name).click();
    await page.locator(".tool-endpoint").getByText("http://127.0.0.1:8787" + path).waitFor();
    assert.equal(await download(page).isEnabled(), true);
    assert.equal(await page.locator(".command:visible").filter({ hasText: "--approve" }).count(), 0);
    const report = page.getByText("Client test results", { exact: true });
    if (name === "Codex" || name === "Claude Code") {
      await report.click();
      await page.getByText(name === "Codex" ? "Codex 0.180.0" : "Claude Code 2.1.358", { exact: true }).waitFor();
      await page.getByText("npm run test:agents", { exact: true }).waitFor();
      await report.click();
    } else {
      assert.equal(await report.count(), 0);
      if (name === "Cursor") await page.getByText(/Check your version of Cursor separately/).waitFor();
    }
  }
  await page.getByText("Application code").click();
  await button(page, "Python").click();
  await page.locator("pre").filter({ hasText: "agent.key" }).waitFor();
  await page.locator(".page-scroll:visible").evaluate(el => { el.scrollTop = 0; });
  for (const width of [320, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 880 });
    await page.evaluate(() => document.fonts.ready);
    await shot(page, "developer-" + width);
    const overflow = await page.locator(".page:visible, .tool-fields, .configurator-body, .guide, .tool-endpoint, .proof-import").evaluateAll(
      els => els.filter(el => el.scrollWidth > el.clientWidth + 1).map(el => [el.className, el.clientWidth, el.scrollWidth]));
    assert.deepEqual(overflow, []);
  }
});
