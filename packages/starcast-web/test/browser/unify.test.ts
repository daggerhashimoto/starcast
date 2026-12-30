/** The free relay, web search, files and kept chats, as people use them next to paid sellers. */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, test } from "node:test";
import type { Locator, Page } from "playwright";
import { makePdf } from "../pdf.js";
import { RELAY_MODEL } from "../relay.js";
import { MODEL, offering } from "../support.js";
import { config } from "../testnet.js";
import {
  button, closeSettings, everythingStored, forgive, misfits, net, openPage, openSettings, origin, receipts, receiptsButton, say, send, startDemo,
  walletButton,
} from "./harness.js";

const LABEL = "Free";
const PAUSED = "Web search is paused while this chat includes files.";
const ENCRYPTED = /\bencrypted\b|unencrypted|encryption active|x25519|verified e2ee|can read|may see|processing undeclared/i;

const composer = (page: Page) => page.locator(".composer");
const picker = (page: Page) => page.getByRole("dialog", { name: "Choose model" });
const searchToggle = (page: Page) => composer(page).getByRole("button", { name: "Search", exact: true });
const message = (page: Page) => page.getByLabel("Message", { exact: true });
const filePicker = (page: Page) => page.getByLabel("Choose files to attach");
const textFile = (name: string, text: string) => ({ name, mimeType: "text/plain", buffer: Buffer.from(text) });
const pdfFile = (name: string, options: Parameters<typeof makePdf>[0]) => ({ name, mimeType: "application/pdf", buffer: makePdf(options) });

async function startFree(page: Page) {
  await button(page, "Try free").click();
  await page.getByTitle("Choose model").getByText(LABEL, { exact: true }).waitFor({ state: "attached" });
  await assertNotCalledEncrypted(composer(page));
}

async function pick(page: Page, name: RegExp) {
  await page.getByTitle("Choose model").click();
  await picker(page).getByRole("button", { name }).click();
  await picker(page).waitFor({ state: "detached" });
}

/** The words of the page and its tooltips, without the tools for paid sellers. */
async function assertNotCalledEncrypted(scope: Locator) {
  const words = await scope.evaluate(element => [
    (element as HTMLElement).innerText,
    ...[...element.querySelectorAll("[title], [aria-label]")].flatMap(({ title, ariaLabel }: Element & { title?: string }) => [title, ariaLabel]),
  ].join("\n"));
  assert.doesNotMatch(words, ENCRYPTED);
  assert.equal(await scope.locator('.badge.secure, .seal, .positive:not([title="Wallet ready"]) .sc-icon').count(), 0);
}

test("the composer and model details skip missing provider information", async () => {
  const seller = net.addSeller();
  const page = await openPage();
  await composer(page).getByText("Encrypted", { exact: true }).waitFor();
  assert.equal(await composer(page).locator(".recipient > span").count(), 0);
  await page.locator(".composer-foot").getByRole("button", { name: /^Seller / }).click();
  const details = page.getByRole("dialog", { name: "Model details" });
  await details.getByText("Encrypted", { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /processing undeclared|seller runs the model|can read|may see|hasn’t said/i);
  assert.deepEqual(seller.model.prompts, []);
});

test("the composer shows a named provider only for its own model", async () => {
  const seller = net.addSeller();
  seller.offered = { ...offering, service_id: "gpt-6.2-sol", aliases: ["starcast/hosted/partner/gpt-6.2-sol"] };
  net.relay.isOn = true;
  const page = await openPage();
  const notice = composer(page).getByText("partner", { exact: true });
  await notice.waitFor();
  await composer(page).getByText("Encrypted", { exact: true }).waitFor();
  await assertNotCalledEncrypted(button(page, "Try free"));
  await page.getByTitle("Choose model").click();
  await picker(page).getByText("partner", { exact: true }).waitFor();
  await page.keyboard.press("Escape");
  assert.deepEqual(seller.model.prompts, []);
  await startFree(page);
  await notice.waitFor({ state: "detached" });
});

describe("the free relay", () => {
  test("marks free replies and their details without an encryption label", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    const scripts: string[] = [];
    page.on("request", request => scripts.push(request.url()));
    await button(page, "Try free").waitFor();
    await page.getByRole("group", { name: "Get started" }).waitFor();
    assert.equal(await page.getByRole("group", { name: "How to start" }).count(), 0);
    await startFree(page);
    await page.getByText("25/25 free replies left", { exact: true }).waitFor();
    const reply = await say(page, "Hello relay");
    await page.getByText("24/25 free replies left", { exact: true }).waitFor();

    await assertNotCalledEncrypted(page.locator(".chat-head"));
    await reply.locator(".relay-pill").getByText(LABEL, { exact: true }).waitFor();
    await page.getByTitle("Choose model").getByText(LABEL, { exact: true }).waitFor();
    await assertNotCalledEncrypted(page.locator("#root"));
    const settings = await openSettings(page);
    await settings.getByRole("switch", { name: "Require encryption", checked: true }).waitFor();
    await settings.getByText("Applies to paid chats only.", { exact: true }).waitFor();
    await assertNotCalledEncrypted(settings);
    await closeSettings(page);

    await reply.getByRole("button", { name: /^Inspect free reply Free / }).click();
    const drawer = receipts(page);
    await drawer.getByText(LABEL, { exact: true }).waitFor();
    await drawer.getByText(/^Free replies have no signed receipt or payment channel/).waitFor();
    await drawer.getByText("Free replies don’t use payment channels.", { exact: true }).waitFor();
    assert.equal(await drawer.getByText(LABEL, { exact: true }).count(), 1);
    await assertNotCalledEncrypted(drawer);

    // One plain request, with nothing in it that says who asked.
    const [request] = net.relay.requests;
    assert.deepEqual(request!.messages.at(-1), { role: "user", content: "Hello relay" });
    assert.equal(request!.free_tier, true);
    assert.equal(request!.tool_choice, "none");
    assert.ok(!Object.keys(request!).some(key => key.startsWith("free_wallet")));
    assert.ok(!scripts.some(url => /\/esm-|index\.min-|pdf/i.test(new URL(url).pathname)), scripts.join("\n"));
  });

  test("is told apart in the picker, the palette and the models page", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await button(page, "Try free").waitFor();

    await page.getByTitle("Choose model").click();
    const paid = picker(page).getByRole("group", { name: "Paid · Encrypted", exact: true });
    await paid.getByText("Paid · Encrypted", { exact: true }).waitFor();
    const free = picker(page).getByRole("group", { name: LABEL, exact: true });
    const row = free.getByRole("button", { name: new RegExp(`^${RELAY_MODEL}`) });
    await row.getByText("25 free replies a day", { exact: true }).waitFor();
    await row.getByText("up to 2,048 tokens each", { exact: true }).waitFor();
    await assertNotCalledEncrypted(free);
    // The label of the group stays in sight, also while the last of its models is the only one that shows.
    await page.setViewportSize({ width: 1280, height: 420 });
    // The menu moves a moment after the window does.
    await page.waitForFunction(([label, last]) => {
      last!.scrollIntoView({ block: "end" });
      return [label!, last!].every(element => {
        const { left, top, height } = element.getBoundingClientRect();
        return element.contains(document.elementFromPoint(left + 12, top + height / 2));
      });
    }, [await free.locator(".pick-label").getByText(LABEL, { exact: true }).elementHandle(), await free.getByRole("button").last().elementHandle()] as const);
    await page.setViewportSize({ width: 1280, height: 720 });
    await picker(page).getByLabel("Search models").fill("llama");
    assert.equal(await paid.count(), 0);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.getByTitle("Choose model").getByText("Llama 3.1 8B (abliterated)", { exact: true }).waitFor();
    // This one cannot search.
    assert.ok(await searchToggle(page).isDisabled());
    assert.equal(await searchToggle(page).getAttribute("title"), "This model can’t search the web");

    await page.keyboard.press("ControlOrMeta+k");
    const palette = page.getByRole("dialog", { name: "Command palette" });
    await palette.getByRole("option", { name: new RegExp(MODEL) }).locator(".badge.secure").waitFor();
    await palette.getByRole("combobox").fill("free relay");
    assert.equal(await palette.getByRole("option").count(), 2);
    assert.equal(await palette.getByRole("option").getByText(LABEL, { exact: true }).count(), 2);
    await assertNotCalledEncrypted(palette);
    await page.keyboard.press("Escape");

    await page.getByRole("link", { name: "Market", exact: true }).click();
    await button(page, "Free").click();
    const section = page.getByRole("table", { name: "Models" });
    await section.locator("tbody tr").nth(1).waitFor();
    assert.equal(await section.locator("tbody tr").count(), 2);
    await assertNotCalledEncrypted(section);
    assert.equal(await button(page, "Encrypted").count(), 0);
    await button(page, "Paid").click();
    assert.equal(await section.locator(".free-row").count(), 0);
    await button(page, "Sort & filter").click();
    await page.getByText("Encrypted only", { exact: true }).waitFor();
    await button(page, "Verified hardware").click();
    assert.equal(await page.getByRole("button", { name: /^Details of/ }).count(), 0);
    await button(page, "Free").click();
    await section.waitFor();
    assert.equal(await button(page, "Verified hardware").count(), 0);
    assert.equal(await page.getByRole("button", { name: /^Chat with/ }).count(), 0);
    await button(section, `Chat free with ${RELAY_MODEL}`).click();
    await message(page).waitFor();
    await page.getByTitle("Choose model").getByText(RELAY_MODEL, { exact: true }).waitFor();
    await say(page, "From the models page");
  });

  test("never gets a message that was encrypted to a seller, and leaves paid chats encrypted", async () => {
    const seller = net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await startDemo(page);
    await say(page, "My private plan");
    await pick(page, new RegExp(`^${RELAY_MODEL}`));
    await page.getByTitle("Choose model").getByText(LABEL, { exact: true }).waitFor();
    await assertNotCalledEncrypted(composer(page));
    await say(page, "An open question");
    assert.equal(await page.locator(".messages li[data-role]").count(), 2);
    assert.equal(await page.locator(".messages").getByText(/private plan/i).count(), 0);
    assert.equal(net.relay.requests.length, 1);
    assert.doesNotMatch(JSON.stringify(net.relay.requests), /private plan/i);
    // The paid reply and its seal stay with their original recipient.
    assert.equal(await page.locator(".receipt-pill .seal").count(), 0);
    assert.equal(await page.locator(".receipt-pill .badge.relay").count(), 1);

    // With a wallet connected, nothing around the chat wears a seal either.
    assert.equal(await page.locator("header .positive .sc-icon, header .sc-icon.positive").count(), 0);
    await assertNotCalledEncrypted(page.locator(".desktop-rail"));
    await assertNotCalledEncrypted(page.locator(".chat-head"));
    await page.keyboard.press("ControlOrMeta+k");
    const command = page.getByRole("option", { name: /^Require encryption/ });
    await command.getByText("On, paid offers only", { exact: true }).waitFor();
    await assertNotCalledEncrypted(command);
    await page.keyboard.press("Escape");
    // Keep the receipt total accessible beside a long title on a small phone.
    await page.setViewportSize({ width: 320, height: 568 });
    const head = page.locator(".chat-head");
    await assertNotCalledEncrypted(head);
    assert.ok(await head.evaluate(element => element.scrollWidth <= element.clientWidth));
    await receiptsButton(page).click();
    const replies = receipts(page);
    assert.equal(await button(replies, "Previous reply").count(), 0);
    await replies.getByText(LABEL, { exact: true }).waitFor();
    await assertNotCalledEncrypted(replies);
    assert.equal(await replies.getByText("Receipt SHA-256", { exact: true }).count(), 0);
    assert.ok(await replies.locator(".drawer-scroll").evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.keyboard.press("Escape");
    await receipts(page).waitFor({ state: "detached" });
    await page.setViewportSize({ width: 390, height: 844 });
    await button(page, "Open chat history").click();
    await assertNotCalledEncrypted(page.getByRole("dialog", { name: "Chats", exact: true }));
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1440, height: 900 });

    // The paid chat still has its own receipt inspection and settlement, isolated from the free chat.
    await button(page, "My private plan").click();
    await page.locator(".receipt-pill .seal").waitFor();
    assert.equal(await page.locator(".receipt-pill .badge.relay").count(), 0);
    await say(page, "Another paid question");
    await receiptsButton(page).click();
    const drawer = receipts(page);
    await drawer.getByText("Reply 2 of 2").waitFor();
    assert.ok(await button(drawer, "Next reply").isDisabled());
    await button(drawer, "Previous reply").click();
    await drawer.getByText("Reply 1 of 2").waitFor();
    await drawer.getByText("Receipt details", { exact: true }).click();
    await drawer.getByText("Receipt SHA-256", { exact: true }).waitFor();
    assert.ok(await button(drawer, "Previous reply").isDisabled());
    await button(drawer, "Next reply").click();
    await drawer.getByText("How this channel works", { exact: true }).click();
    await drawer.locator(".lifecycle .current").getByText("Paying per reply", { exact: true }).waitFor();
    await button(drawer, "Pay sellers and close channels").click();
    await drawer.getByRole("list", { name: "Payment results" }).getByText(/^Closed\. The seller reports 0\.\d+ USDC\.$/).waitFor();
    await drawer.locator(".lifecycle .done").nth(2).waitFor();
    await page.keyboard.press("Escape");
    await drawer.waitFor({ state: "detached" });

    await button(page, "An open question").click();
    await pick(page, new RegExp(`^${MODEL}`));
    await composer(page).getByText("Encrypted", { exact: true }).waitFor();
    await say(page, "Back in private");
    assert.equal(net.relay.requests.length, 1);
    const wire = JSON.stringify(seller.requests);
    assert.doesNotMatch(wire, /private plan|Back in private|open question/i);
    assert.equal(seller.model.prompts.at(-1), "Back in private");
  });

  test("counts by the wallet only when asked to, and says when nothing is left", async () => {
    net.addSeller();
    net.relay.isOn = true;
    net.relay.models[0]!.guest_daily_turns = 1;
    const page = await openPage();
    await startFree(page);
    await say(page, "The only one");
    await composer(page).getByRole("link", { name: /^No free replies left today/ }).waitFor();
    await message(page).fill("Another");
    assert.ok(await button(page, "Send").isDisabled());

    await button(page, "Connect").click();
    const vault = page.getByRole("dialog", { name: "Wallet", exact: true });
    await button(vault, "Create a demo wallet").click();
    await walletButton(page).getByText("0.20 USDC", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await vault.waitFor({ state: "detached" });
    // A wallet alone changes nothing: the relay would learn its key.
    await composer(page).getByRole("link", { name: /^No free replies left today/ }).waitFor();
    await page.getByTitle("Choose model").click();
    await picker(page).getByRole("switch", { name: "Use my wallet’s free replies", checked: false }).click();
    await page.keyboard.press("Escape");
    await page.getByText("120/120 free replies left", { exact: true }).waitFor();
    await say(page, "With my key");
    await page.getByText("119/120 free replies left", { exact: true }).waitFor();
    // The relay of the test checks the signature.
    assert.match(net.relay.requests.at(-1)!.free_wallet_pk_hex!, /^[0-9a-f]{64}$/);
    assert.equal(net.relay.requests[0]!.free_wallet_pk_hex, undefined);
  });

  test("that is down leaves no trace, and paid chats work as before", async () => {
    net.addSeller();
    net.trouble = call => call === "/api/mpp/info" ? "offline" : undefined;
    const page = await openPage();
    await startDemo(page);
    await say(page, "Still here");
    assert.equal(await page.getByText(/relay/i).count(), 0);
    assert.equal(await searchToggle(page).count(), 0);
    await page.getByTitle("Choose model").click();
    assert.equal(await picker(page).locator(".pick-group").count(), 1);
    // The browser logs a request that reached nobody. The page adds nothing to that.
    forgive(new RegExp(`(?:net::ERR_FAILED.*|Cross-Origin Request Blocked: .* at )${config.relayUrl}/api/mpp/info\\b`));
  });
});

test("switching to a seller without encryption leaves the badge and the earlier messages behind", async () => {
  const seller = net.addSeller();
  const plain = net.addSeller({ encrypts: false });
  plain.offered = { ...offering, service_id: "Open/Plain-1", aliases: [] };
  const page = await openPage();
  await startDemo(page);
  await say(page, "My private plan");
  const HANDOFF = "Switching sellers starts a new chat. Your earlier messages stay here.";
  await (await openSettings(page)).getByRole("switch", { name: "Require encryption", checked: true }).click();
  await closeSettings(page);
  await page.getByTitle("Choose model").click();
  await picker(page).getByText("Switching models or sellers starts a new chat.", { exact: false }).waitFor();
  await page.keyboard.press("Escape");
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("dialog", { name: "Command palette" }).getByRole("combobox").fill("Plain-1");
  await page.getByRole("dialog", { name: "Command palette" }).getByText(HANDOFF, { exact: true }).waitFor();
  await page.keyboard.press("Enter");
  await page.getByTitle("Choose model").getByText("Open/Plain-1", { exact: true }).waitFor();
  await assertNotCalledEncrypted(composer(page));
  for (const [width, height] of [[390, 844], [320, 568], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    assert.deepEqual((await misfits(page)).filter(found => /neighbour|sideways|sticks/.test(found)), [], `${width} x ${height}`);
  }
  await say(page, "An open question");
  assert.equal(await page.locator(".messages li[data-role]").count(), 2);
  await assertNotCalledEncrypted(page.locator(".messages"));
  assert.equal(await page.locator(".messages").getByText(/private plan/i).count(), 0);
  assert.match(JSON.stringify(plain.requests), /An open question/);
  assert.doesNotMatch(JSON.stringify(plain.requests), /private plan/i);

  // A new thread on the encrypted seller gets neither of the previous transcripts.
  await pick(page, new RegExp(`^${MODEL}`));
  await composer(page).getByText("Encrypted", { exact: true }).waitFor();
  await say(page, "Back in private");
  assert.doesNotMatch(JSON.stringify(seller.requests), /private plan|open question|Back in private/i);
});

describe("web search", () => {
  const steps = [
    { stage: "planning" },
    { stage: "searching", queries: ["gaussian integral"] },
    { stage: "reading", domains: ["en.wikipedia.org", "dlmf.nist.gov"], count: 6 },
    { stage: "verifying" },
  ];
  const names = ["en.wikipedia.org", "mathworld.wolfram.com", "dlmf.nist.gov", "tutorial.math.lamar.edu", "stats.stackexchange.com", "www.statlect.com", "kconrad.math.uconn.edu"];
  const sources = [
    ...names.map((name, i) => ({ index: i + 1, title: `Page ${i + 1}`, url: `https://${name}/page` })),
    { index: 8, title: "A trap", url: "javascript:alert(1)" },
    { index: 9, title: "Another", url: "http://192.168.0.1/admin" },
  ];

  test("shows each step as it happens, then its sources in one row and in the text", async () => {
    net.addSeller();
    net.relay.isOn = true;
    net.relay.answer = () => ({ steps, sources, tokens: ["It is $\\sqrt{\\pi}$", " [1][3].", " Not this one [8]."] });
    const page = await openPage();
    const asked: string[] = [];
    page.on("request", request => asked.push(new URL(request.url()).origin));
    // There, but off, while the model is a seller's.
    await page.getByRole("group", { name: "Get started" }).waitFor();
    assert.equal(await searchToggle(page).count(), 0, "There is no search control until a free model is chosen");
    await startFree(page);
    await searchToggle(page).click();
    assert.equal(await searchToggle(page).getAttribute("aria-pressed"), "true");
    await page.evaluate(() => {
      // The harness sends a reply in one piece. Hand it over a frame at a time, when the test says so.
      const request = window.fetch;
      window.fetch = async (...args) => {
        const response = await request(...args);
        if (!response.url.endsWith("/api/mpp/stream")) return response;
        const frames = (await response.text()).split("\n\n").filter(Boolean);
        return new Response(new ReadableStream({
          async pull(controller) {
            const frame = frames.shift();
            if (frame === undefined) return controller.close();
            controller.enqueue(new TextEncoder().encode(`${frame}\n\n`));
            if (frame.startsWith("event: status")) {
              await new Promise(resolve => window.addEventListener("next-frame", resolve, { once: true }));
            }
          },
        }), { headers: response.headers });
      };
    });
    await message(page).fill("Look it up");
    await button(page, "Send").click();
    const activity = page.locator(".search-activity");
    const next = () => page.evaluate(() => window.dispatchEvent(new Event("next-frame")));
    await activity.getByText("Planning the search", { exact: true }).waitFor();
    await assertNotCalledEncrypted(page.locator(".chat-head"));
    await page.getByTitle("Choose model").getByText(LABEL, { exact: true }).waitFor({ state: "attached" });
    await next();
    await activity.getByText("Searching the web", { exact: true }).waitFor();
    await activity.getByText("“gaussian integral”", { exact: true }).waitFor();
    await next();
    await activity.getByText("Reading 6 pages", { exact: true }).waitFor();
    await activity.getByText("en.wikipedia.org, dlmf.nist.gov", { exact: true }).waitFor();
    await next();
    await activity.getByText("Checking the sources", { exact: true }).waitFor();
    await next();
    const reply = page.locator('[data-role="assistant"][data-status="complete"]');
    await reply.locator(".katex").waitFor();
    assert.equal(await activity.count(), 0);
    assert.ok(!("tools" in net.relay.requests[0]!));

    const row = reply.getByRole("list", { name: "Sources" });
    assert.equal(await row.getByRole("link").count(), names.length);
    assert.deepEqual(await reply.locator(".markdown a").evaluateAll(links => links.map(link => (link as HTMLAnchorElement).href)),
      ["https://en.wikipedia.org/page", "https://dlmf.nist.gov/page"]);
    for (const link of await reply.getByRole("link").all()) {
      assert.match((await link.getAttribute("href"))!, /^https:\/\//);
      assert.equal(await link.getAttribute("rel"), "noopener noreferrer");
    }
    assert.equal(await reply.locator("img").count(), 0);
    assert.deepEqual(asked.filter(address => names.some(name => address.includes(name))), []);

    for (const [width, height, size] of [[1440, 900, 28], [390, 844, 40]] as const) {
      await page.setViewportSize({ width, height });
      const boxes = await row.getByRole("link").evaluateAll(links => links.map(link => link.getBoundingClientRect().toJSON() as DOMRect));
      assert.deepEqual([...new Set(boxes.map(({ top }) => Math.round(top)))].length, 1, `one row at ${width}`);
      assert.deepEqual([...new Set(boxes.map(box => Math.round(box.height)))], [size]);
      const { scrolls, page: overflow } = await row.evaluate(list => ({
        scrolls: list.scrollWidth > list.clientWidth, page: document.documentElement.scrollWidth - innerWidth,
      }));
      assert.ok(scrolls);
      assert.ok(overflow <= 0, `the page is ${overflow}px too wide at ${width}`);
      await page.locator('.sources-row[data-fade="right"]').waitFor();
    }
    await row.evaluate(list => { list.scrollLeft = list.scrollWidth; });
    await page.locator('.sources-row[data-fade="left"]').waitFor();

    // The links are still there, and still safe, after they were stored.
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.reload();
    await page.locator(".threads button").first().click();
    assert.equal(await page.getByRole("list", { name: "Sources" }).getByRole("link").count(), names.length);
  });
});

describe("files", () => {
  test("go encrypted to a paid seller, stay on the message, and load the PDF reader only for a PDF", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    const loaded: string[] = [];
    page.on("request", request => loaded.push(request.url()));
    await startDemo(page);
    const tray = composer(page).getByRole("list", { name: "Attached files" });
    await filePicker(page).setInputFiles([textFile("margins.csv", "quarter,margin\nQ3,0.61\n"), textFile("draft.md", "# Draft")]);
    await tray.getByText("draft.md", { exact: true }).waitFor();
    assert.ok(!loaded.some(url => /pdf/i.test(url)));
    await button(tray, "Remove draft.md").click();
    await filePicker(page).setInputFiles(pdfFile("report.pdf", { pages: ["Gross margin was 61 percent", "Outlook is flat"] }));
    await tray.getByText(/^2 pages · /).waitFor();
    assert.ok(loaded.some(url => /pdfExtract/.test(url)) && loaded.some(url => /pdf\.worker/.test(url)));
    assert.ok(loaded.filter(url => /pdf/i.test(url)).every(url => url.startsWith(origin)));
    await composer(page).getByText("Encrypted", { exact: true }).waitFor();
    assert.doesNotMatch(await composer(page).innerText(), /can read|file[s]? (are|will be) encrypted/i);
    assert.deepEqual(await tray.locator(".file-name").allInnerTexts(), ["margins.csv", "report.pdf"]);

    await send(page, "Do they agree?");
    assert.equal(await tray.count(), 0);
    const sent = page.locator(".user-turn");
    assert.deepEqual(await sent.locator(".file-name").allInnerTexts(), ["margins.csv", "report.pdf"]);
    assert.equal(await sent.locator(".user-text").innerText(), "Do they agree?");
    await page.locator(".receipt-pill .seal").waitFor();
    const prompt = seller.model.prompts.at(-1)!;
    assert.match(prompt, /^Do they agree\?\n\n--- Attached file: margins\.csv ---\nquarter,margin\nQ3,0\.61\n/);
    assert.match(prompt, /--- Attached file: report\.pdf \(2 pages\) ---[^]*Gross margin was 61 percent[^]*Outlook is flat/);
    assert.doesNotMatch(JSON.stringify(seller.requests), /Gross margin|0\.61|report\.pdf/);

    await page.reload();
    await page.locator(".threads button").first().click();
    assert.deepEqual(await sent.locator(".file-name").allInnerTexts(), ["margins.csv", "report.pdf"]);
    // Kept, but not in the clear.
    assert.doesNotMatch(await everythingStored(page), /Gross margin|report\.pdf|Do they agree/);
  });

  test("of a PDF with a scanned page say so before and after they are sent, and in what the model reads", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    await startDemo(page);
    const tray = composer(page).getByRole("list", { name: "Attached files" });
    const name = "a-contract-with-a-rather-long-name-that-goes-on-for-a-while.pdf";
    await filePicker(page).setInputFiles([
      pdfFile(name, { pages: ["Contract page one", null, "Signature page"] }),
      pdfFile("whole.pdf", { pages: ["All of it"] }), pdfFile("b.pdf", { pages: ["One", null, "Three", null] }),
    ]);
    const notes = ["page 2 had no selectable text", "pages 2, 4 had no selectable text"];
    for (const note of notes) await tray.getByText(note, { exact: true }).waitFor();
    // On two rows, and still nothing of a notice is hidden below the edge of the list.
    const { rows, hidden } = await tray.evaluate(list => ({
      rows: new Set([...list.querySelectorAll(".file-blank")].map(note => note.getBoundingClientRect().top)).size,
      hidden: list.scrollHeight - list.clientHeight,
    }));
    assert.deepEqual([rows, hidden], [2, 0]);
    assert.deepEqual(await tray.locator(".file-blank").allInnerTexts(), notes);
    assert.match((await tray.getByRole("listitem").first().getAttribute("title"))!, /· 3 pages · \d+ chars · page 2 had no selectable text$/);
    for (const [width, height] of [[1440, 900], [390, 844], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      assert.deepEqual((await misfits(page)).filter(found => /neighbour|sideways|sticks/.test(found)), [], `${width} x ${height}`);
      const box = (await composer(page).boundingBox())!;
      assert.ok(box.y >= 0 && box.y + box.height <= height, `the message box leaves the window at ${width} x ${height}`);
      for (const chip of await tray.locator(".file-chip").all()) {
        const { cut, right } = await chip.evaluate(element => ({
          cut: [element, ...element.querySelectorAll(".file-blank")].some(part => part.scrollWidth > part.clientWidth || part.scrollHeight > part.clientHeight),
          right: element.getBoundingClientRect().right,
        }));
        assert.ok(!cut && right <= box.x + box.width, `a chip does not fit at ${width}`);
      }
    }
    await page.setViewportSize({ width: 1440, height: 900 });

    await send(page, "Is there a penalty clause?");
    const sent = page.locator(".user-turn");
    assert.deepEqual(await sent.locator(".file-blank").allInnerTexts(), notes);
    assert.ok(seller.model.prompts.at(-1)!.includes(
      `--- Attached file: ${name} (3 pages) ---\n[Page 1]\nContract page one\n\n[Page 2: no selectable text]\n\n[Page 3]\nSignature page\n---`));
    await page.reload();
    await page.locator(".threads button").first().click();
    assert.deepEqual(await sent.locator(".file-blank").allInnerTexts(), notes);
    const settings = await openSettings(page);
    const [download] = await Promise.all([page.waitForEvent("download"), settings.getByRole("button", { name: /^Export chats .*as JSON/ }).click()]);
    const { chats } = JSON.parse(await readFile(await download.path(), "utf8")) as { chats: { messages: { attachments?: { blank_pages?: number[] }[] }[] }[] };
    assert.deepEqual(chats[0]!.messages[0]!.attachments!.map(file => file.blank_pages), [[2], undefined, [2, 4]]);
  });

  test("in Japanese are read with character maps of this site", async () => {
    const seller = net.addSeller();
    const page = await openPage();
    await startDemo(page);
    const loaded: string[] = [];
    page.on("request", request => loaded.push(request.url()));
    await filePicker(page).setInputFiles(pdfFile("invoice.pdf", { pages: ["Invoice total"], hasJapanese: true }));
    await button(composer(page), "Remove invoice.pdf").waitFor();
    await send(page, "How much?");
    assert.match(seller.model.prompts.at(-1)!, /invoice\.pdf \(1 page\) ---\nInvoice total[^]*日本語/);
    assert.ok(loaded.includes(`${origin}/pdfjs/cmaps/90ms-RKSJ-H.bcmap`), loaded.join("\n"));
    assert.deepEqual(loaded.filter(url => /pdf|cmap/i.test(url) && !url.startsWith(`${origin}/`)), []);
  });

  test("that hang their reader are given up, and block no chat", async () => {
    net.addSeller();
    const page = await openPage();
    await startDemo(page);
    await page.clock.install();
    const script = /\/pdf\.worker[^/]*\.mjs$/;
    await page.route(script, route => route.fulfill({ contentType: "text/javascript", body: "for (;;);" }));
    const [worker] = await Promise.all([
      page.waitForEvent("worker"),
      filePicker(page).setInputFiles(pdfFile("trap.pdf", { pages: ["words"] })),
    ]);
    await composer(page).getByText("Reading…", { exact: true }).waitFor();
    const ended = new Promise(resolve => worker.once("close", resolve));
    await page.clock.fastForward(44_000);
    assert.equal(await composer(page).getByRole("alert").count(), 0);
    await page.clock.fastForward(1_500);
    await composer(page).getByRole("alert").getByText(/“trap\.pdf” took too long to read/).waitFor();
    await ended;
    await page.unroute(script);
    await filePicker(page).setInputFiles(pdfFile("good.pdf", { pages: ["words"] }));
    await button(composer(page), "Remove good.pdf").waitFor();
    await send(page, "Still here?");
  });

  test("pause the web search of a relay chat, however they come in", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    await startFree(page);
    await searchToggle(page).click();
    const drop = (type: string) => page.evaluate(name => {
      const data = new DataTransfer();
      data.items.add(new File(["the secret number is 42"], "dropped.txt", { type: "text/plain" }));
      document.querySelector(".transcript")!.dispatchEvent(new DragEvent(name, { bubbles: true, cancelable: true, dataTransfer: data }));
    }, type);
    await drop("dragenter");
    await page.getByText("Drop files to attach them", { exact: true }).waitFor();
    await drop("drop");
    await page.getByText("Drop files to attach them", { exact: true }).waitFor({ state: "detached" });
    await composer(page).getByText("dropped.txt", { exact: true }).waitFor();
    await composer(page).getByText(PAUSED, { exact: true }).waitFor();
    assert.equal(await searchToggle(page).getAttribute("title"), PAUSED);
    await message(page).evaluate(box => {
      // Firefox supplies its own transfer object for a constructed clipboard event.
      const paste = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() });
      paste.clipboardData!.items.add(new File(["pasted words"], "pasted.txt", { type: "text/plain" }));
      box.dispatchEvent(paste);
    });
    await composer(page).getByText("pasted.txt", { exact: true }).waitFor();

    // A file alone is a message.
    await button(page, "Send").click();
    await page.locator('[data-role="assistant"][data-status="complete"]').waitFor();
    const [first] = net.relay.requests;
    assert.match(first!.messages.at(-1)!.content, /the secret number is 42[^]*pasted words/);
    assert.equal(first!.tool_choice, "none");
    // The file is still in the chat, so the next question must not reach a search either.
    await composer(page).getByText(PAUSED, { exact: true }).waitFor();
    await send(page, "And now?");
    assert.equal(net.relay.requests[1]!.tool_choice, "none");
    await button(page, "New chat").first().click();
    await composer(page).getByText(PAUSED, { exact: true }).waitFor({ state: "detached" });
  });

  test("that cannot be read are refused with a reason, and the others stay", async () => {
    net.addSeller();
    const page = await openPage();
    await filePicker(page).setInputFiles([
      textFile("good.txt", "fine"),
      { name: "photo.png", mimeType: "image/png", buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
      { name: "tool.bin", mimeType: "", buffer: Buffer.from([0, 1, 2, 3, 0, 255]) },
      textFile("huge.txt", "x".repeat(48_001)),
      pdfFile("scan.pdf", { pages: [null] }),
      pdfFile("locked.pdf", { pages: ["Nobody reads this"], isLocked: true }),
      { name: "broken.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4 and then nothing") },
    ]);
    const problems = composer(page).getByRole("alert");
    await problems.getByText(/broken\.pdf/).waitFor();
    const reasons = await problems.getByRole("listitem").allInnerTexts();
    assert.equal(reasons.length, 6);
    for (const reason of [/photo\.png.*image/, /tool\.bin.*not a text file/, /huge\.txt.*48,000 characters/, /scan\.pdf.*(scan|no text|selectable)/i, /locked\.pdf.*password/]) {
      assert.ok(reasons.some(text => reason.test(text)), `${reason} is not among:\n${reasons.join("\n")}`);
    }
    assert.deepEqual(await composer(page).locator(".file-name").allInnerTexts(), ["good.txt"]);
    await button(problems, "Dismiss").click();
    await problems.waitFor({ state: "detached" });
  });
});

describe("chat history", () => {
  test("is kept without a question, can be exported without secrets, and ends when it is turned off", async () => {
    net.addSeller();
    net.relay.isOn = true;
    const page = await openPage();
    const keeps = (checked: boolean) => page.getByRole("switch", { name: "Save chat history", checked });
    await page.getByRole("group", { name: "Get started" }).waitFor();
    assert.equal(await page.getByRole("dialog").count(), 0);
    await openSettings(page);
    await keeps(true).waitFor();
    assert.ok(await page.getByRole("button", { name: /^Export chats .*as JSON/ }).isDisabled());
    await closeSettings(page);
    await startDemo(page);
    await say(page, "Paid words");
    await button(page, "New chat").first().click();
    await pick(page, new RegExp(`^${RELAY_MODEL}`));
    await say(page, "Free words");
    await page.reload();
    const threads = page.locator(".threads").getByText(/^(Paid|Free) words$/);
    await threads.nth(1).waitFor();
    await page.locator(".threads").getByText(LABEL, { exact: true }).waitFor();

    await openSettings(page);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: /^Export chats .*as JSON/ }).click()]);
    assert.match(download.suggestedFilename(), /^starcast-chats-\d{4}-\d\d-\d\d\.json$/);
    const text = await readFile(await download.path(), "utf8");
    const file = JSON.parse(text) as { format: string; chats: { title: string; messages: { role: string; text: string; sent_as: string }[] }[] };
    assert.equal(file.format, "starcast-chats");
    assert.deepEqual(file.chats.map(({ title }) => title).sort(), ["Free words", "Paid words"]);
    const sentAs = (title: string) => file.chats.find(chat => chat.title === title)!.messages.map(({ sent_as }) => sent_as);
    assert.deepEqual(sentAs("Free words"), ["not_end_to_end_encrypted", "not_end_to_end_encrypted"]);
    assert.deepEqual(sentAs("Paid words"), ["end_to_end_encrypted", "end_to_end_encrypted"]);
    assert.doesNotMatch(text, /\bS[A-Z2-7]{55}\b|secret|seed|private|signature|session_key|enc\.v1/i);

    await keeps(true).click();
    await keeps(false).waitFor();
    await page.getByText("History is off. Closing this tab clears your chats.", { exact: true }).waitFor();
    assert.doesNotMatch(await everythingStored(page), /enc\.chat\.v1|(Paid|Free) words/);
    assert.equal(await threads.count(), 2);
    await page.reload();
    await openSettings(page);
    await keeps(false).waitFor();
    await closeSettings(page);
    await page.getByText("Start a chat to see it here.", { exact: false }).waitFor();
    assert.equal(await threads.count(), 0);
  });
});

test("the message box fits a relay chat with everything on, at each size", async () => {
  net.addSeller();
  net.relay.isOn = true;
  const page = await openPage();
  await button(page, "Try free").waitFor();
  const sizes = [[1680, 930], [1440, 900], [1280, 720], [1024, 768], [820, 1180], [390, 844], [360, 740], [320, 568]] as const;
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    assert.deepEqual((await misfits(page)).filter(found => height > 740 || /neighbour|sideways|sticks/.test(found)), [], `first visit, ${width} x ${height}`);
  }
  await startFree(page);
  await searchToggle(page).click();
  await filePicker(page).setInputFiles([
    textFile("a-file-with-a-rather-long-name-that-goes-on-and-on-for-a-while.typescript.txt", "a"),
    pdfFile("b.pdf", { pages: ["words"] }), textFile("c.csv", "1,2"), textFile("d.json", "{}"),
  ]);
  await button(composer(page), "Remove d.json").waitFor();
  assert.equal(await composer(page).locator(".file-chip").count(), 4);
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    const found = (await misfits(page)).filter(text => height > 740 || /neighbour|sideways|sticks/.test(text));
    assert.deepEqual(found, [], `with files, ${width} x ${height}`);
    await assertNotCalledEncrypted(composer(page));
    assert.ok(await composer(page).getByText(PAUSED, { exact: true }).isVisible());
    const box = (await composer(page).boundingBox())!;
    assert.ok(box.y >= 0 && box.y + box.height <= height, `the message box leaves the window at ${width} x ${height}`);
    for (const chip of await composer(page).locator(".file-chip").all()) {
      const { x, width: size } = (await chip.boundingBox())!;
      assert.ok(x >= box.x && x + size <= box.x + box.width, `a chip sticks out at ${width}`);
    }
  }
});
