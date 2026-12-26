import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { chromium } from "playwright";
import { SLOT_4_MODEL } from "./gateway.mjs";
import {
  approve,
  browser,
  button,
  capture,
  dialog,
  engine,
  fits,
  input,
  received,
  send,
  server,
  visit,
  visitUrl,
  waitForSheetMotion,
} from "./helpers.mjs";

// Rates are units of 1e-7 USDC per token, so a price per 1M tokens is `units / 10` USDC, with no
// exchange rate in between.
const usdPer1M = (units) => `$${(units / 10).toFixed(2)}`;
const usdcPer1M = (units) => `${units / 10} USDC / 1M`;

async function inspectChannel(page) {
  await page.locator(".sc-channel-key").click();
  await dialog(page).getByRole("heading", { name: "Orbit", exact: true }).waitFor();
  await button(dialog(page), "Inspect channel").click();
}

const answer = [
  "A Stellar payment channel lets you **pay for a whole conversation with one deposit**. You don’t need to approve a transaction for every token.",
  "1. **Open** a channel with 2 test USDC.\n2. **Stream** the answer. Your wallet signs vouchers as tokens arrive.\n3. **Settle** when you’re done. The provider gets paid and the rest returns to you.",
  "At 0.0001 USDC per token, a 500-token reply costs **0.05 USDC**. You’d have 1.95 USDC left for follow-ups.",
].join("\n\n");

test("opens once, renders the stream, keeps context and settles the channel", async (t) => {
  const page = await visit(t);
  const gateway = server.state;
  gateway.reply = answer;
  gateway.delay = 7;
  await button(page, "Starter prompts").click();
  await button(dialog(page), "Explain payment channels").click();
  const prompt = await input(page).inputValue();
  await input(page).press("Enter");
  assert.equal(gateway.challenges.length, 0);
  await dialog(page).getByText("0.2048 USDC").waitFor();
  await approve(page);
  await button(page, "Stop").waitFor();
  await received(page);
  assert.equal(gateway.challenges[0].prompt, "MPP channel discovery");
  assert.equal(await page.locator(".sc-prose li").count(), 3);
  await fits(page);
  await capture(page, "thread");
  // One voucher every 32 tokens while the reply streams, then the final one.
  const during = gateway.vouchers.slice(0, -1).map((v) => v.cumulative_tokens);
  assert.deepEqual(during.slice(0, 2), [32, 64]);
  assert.ok(during.every((tokens) => tokens % 32 === 0));
  for (const [i, v] of gateway.vouchers.entries()) {
    assert.equal(v.voucher_seq, i + 1);
    assert.match(v.client_sig_hex, /^[0-9a-f]{128}$/);
  }
  const first = gateway.vouchers.at(-1);
  assert.notEqual(first.trace_root_hex, "0".repeat(64));
  if (engine === chromium) {
    await button(page, "Copy answer").click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), answer);
  }
  await page.locator(".sc-receipt").click();
  await dialog(page).getByRole("img", { name: "48 model layers", exact: true }).waitFor();
  await button(dialog(page), "Check signature").click();
  await dialog(page).getByText("Signature valid").waitFor();
  await button(dialog(page), "Signed vouchers").click();
  await dialog(page).getByText("Signature valid").waitFor();
  await button(dialog(page), "Close panel").click();
  await button(page, "Top up").click();
  await button(dialog(page), "Confirm top-up").click();
  await page.locator(".sc-chat-bar .sc-button:enabled").waitFor();
  assert.equal(gateway.toppedUp[0].new_deposit_stroops, 40000000);
  gateway.reply = "Here is an example.\n\n```js\nconst cost = 500 * 0.0001;\n```";
  await send(page, "Show me the math in JavaScript.");
  await received(page, 2);
  assert.equal(gateway.challenges.length, 1);
  assert.equal(gateway.streams[1].messages[0].role, "system");
  assert.deepEqual(
    gateway.streams[1].messages.filter((m) => m.role !== "system"),
    [
      { role: "user", content: prompt },
      { role: "assistant", content: answer },
      { role: "user", content: "Show me the math in JavaScript." },
    ],
  );
  assert.equal(gateway.streams[1].expected_prior_channel_tokens, first.cumulative_tokens);
  assert.equal(gateway.streams[1].deposit_stroops, 40000000);
  assert.equal(
    (await page.locator(".sc-code pre").textContent()).trim(),
    "const cost = 500 * 0.0001;",
  );
  if (engine === chromium) {
    await button(page, "Copy code").click();
    assert.equal(
      await page.evaluate(() => navigator.clipboard.readText()),
      "const cost = 500 * 0.0001;",
    );
  }
  await capture(page, "followup");
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  assert.equal(await page.locator("[data-layer]").count(), 48);
  await page.getByRole("img", { name: "48 model layers", exact: true }).waitFor();
  await button(page, "Chat").click();
  await page.getByText("This channel has settled.").waitFor();
  assert.equal(await input(page).count(), 0);
});
test("a missing answer renderer still lets the user read, verify and settle a reply", async (t) => {
  const page = await visit(t);
  const renderer = "**/src/components/chat/Answer.tsx*";
  await page.route(renderer, (route) => route.abort());
  server.state.reply = "One **payment**.\nKeep <em>this</em> literal.";
  await send(page, "How does settlement work?");
  await page.locator(".sc-receipt").waitFor();
  await page.locator('.sc-live[aria-busy="false"]').waitFor();
  assert.equal(await page.locator(".sc-plain").textContent(), server.state.reply);
  await page.locator(".sc-receipt").click();
  await button(dialog(page), "Check signature").click();
  await dialog(page).getByText("Signature valid").waitFor();
  await button(dialog(page), "Close panel").click();
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  assert.equal(server.state.streams.length, 1);
});

test("phone layout, keyboard, drafts, chat search, rename and switching", async (t) => {
  const page = await visit(t, 390, 844);
  const gateway = server.state;
  gateway.reply = answer;
  await input(page).fill("How do Stellar payment channels work?");
  await input(page).press("Shift+Enter");
  assert.equal(gateway.streams.length, 0);
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);
  await fits(page);
  await capture(page, "thread");
  await input(page).fill("Can I keep using the same deposit?");
  await button(page, "Open chats and navigation").click();
  await button(dialog(page), "Chat actions").click();
  await button(dialog(page), "Rename chat").click();
  await dialog(page).getByLabel("Conversation title").fill("Stellar channels");
  await button(dialog(page), "Save name").click();
  await button(dialog(page), "Chat actions").click();
  assert.equal(await button(dialog(page), "Delete chat").count(), 0);
  await button(dialog(page), "New chat").click();
  assert.equal(await input(page).inputValue(), "");
  await input(page).fill("Separate conversation");
  await button(page, "Open chats and navigation").click();
  await dialog(page).getByLabel("Search chats").fill("stellar");
  await dialog(page)
    .getByRole("button", { name: /Stellar channels/ })
    .click();
  assert.equal(await input(page).inputValue(), "Can I keep using the same deposit?");
  assert.equal(gateway.streams.length, 1);
  await button(page, "Testnet · Wallet menu").click();
  await dialog(page).getByText("Wallet changes locked").waitFor();
  assert.equal(await button(dialog(page), "New session key").count(), 0);
  assert.ok(await button(dialog(page), "Freighter").isDisabled());
  await button(dialog(page), "Close panel").click();
  await page.locator(".sc-user-bubble").tap();
  await button(page, "Edit as a new message").click();
  await button(dialog(page), "Replace draft").click();
  await button(page, "Undo").click();
  assert.equal(await input(page).inputValue(), "Can I keep using the same deposit?");
  await page.locator(".sc-user-bubble").tap();
  await button(page, "Edit as a new message").click();
  await button(dialog(page), "Replace draft").click();
  assert.equal(await input(page).inputValue(), "How do Stellar payment channels work?");
  for (const [width, height] of [
    [320, 660],
    [360, 700],
    [430, 932],
    [768, 1024],
    [1024, 768],
    [1366, 768],
  ]) {
    await page.setViewportSize({ width, height });
    await fits(page);
  }
  assert.equal(
    await page.evaluate(
      () =>
        JSON.stringify(localStorage).includes("Stellar channels") ||
        JSON.stringify(localStorage).includes("payment channels work"),
    ),
    false,
  );
});

test("stop keeps the partial receipt and the next message uses its exact total", async (t) => {
  const page = await visit(t, 390, 844);
  server.state.reply = "One more sentence. ".repeat(60);
  server.state.delay = 35;
  await send(page, "Write a long answer.");
  await page.locator(".sc-prose").waitFor();
  await fits(page);
  await button(page, "Stop").click();
  await page.getByText("Stopped", { exact: true }).waitFor();
  await received(page);
  const prev = server.state.vouchers.at(-1);
  assert.ok(prev.cumulative_tokens > 0 && prev.cumulative_tokens < 180);
  assert.notEqual(prev.trace_root_hex, "0".repeat(64));
  server.state.reply = "Continuing.";
  await send(page, "What comes next?");
  await received(page, 2);
  assert.equal(server.state.streams[1].expected_prior_channel_tokens, prev.cumulative_tokens);
});

test("dispute UI uses the selected layer and row, then displays the full refund", async (t) => {
  const page = await visit(t, 390, 844);
  await button(page, "Chat settings").click();
  await dialog(page).getByLabel("Reply limit").fill("144");
  await dialog(page)
    .getByRole("button", { name: /Dispute test/ })
    .click();
  await button(dialog(page), "Mismatch on next reply").click();
  await dialog(page).getByLabel("Layer (0–47)").fill("6");
  await dialog(page).getByLabel("Row (0–2047)").fill("123");
  await button(dialog(page), "Apply settings").click();
  await send(page, "Test the trace");
  await received(page);
  assert.equal(server.state.streams[0].max_new_tokens, 144);
  await page.locator(".sc-receipt").click();
  await dialog(page)
    .getByRole("img", { name: /layer 6 highlighted/ })
    .waitFor();
  await button(dialog(page), "Close panel").click();
  await button(page, "Dispute").click();
  await button(dialog(page), "Prove mismatch").click();
  await page.getByText("Full deposit returned", { exact: true }).waitFor();
  await page.getByText("6 / 123", { exact: true }).waitFor();
  await page.getByRole("img", { name: /layer 6 highlighted/ }).waitFor();
  await fits(page);
  await button(page, "New chat").click();
  await button(page, "Open chats and navigation").click();
  await dialog(page).getByText("#81 · Settled", { exact: true }).waitFor();
  const { worker_layer_proofs } = [...server.state.bundles.values()].at(-1);
  const { midProofs } = await ledger(page);
  assert.ok(midProofs.length >= 5);
  for (const { mid, midLayerProof } of midProofs)
    assert.deepEqual(midLayerProof, worker_layer_proofs[mid]);
});

test("disputes send no midpoint proof to the older judge and stop if a newer one lacks it", async (t) => {
  for (const legacyJudge of [true, false]) {
    const page = await visit(t);
    server.state.omitLayerProofs = true;
    await page.evaluate(async (legacy) => {
      (await import("/tests/ledger.mjs")).testLedger.legacyJudge = legacy;
    }, legacyJudge);
    await button(page, "Chat settings").click();
    await dialog(page).getByRole("button", { name: /Dispute test/ }).click();
    await button(dialog(page), "Mismatch on next reply").click();
    await button(dialog(page), "Apply settings").click();
    await send(page, "Test the trace");
    await received(page);
    await button(page, "Dispute").click();
    await button(dialog(page), "Prove mismatch").click();
    if (legacyJudge) {
      await page.getByText("Full deposit returned", { exact: true }).waitFor();
      const { midProofs } = await ledger(page);
      assert.ok(midProofs.length >= 5);
      assert.ok(midProofs.every(({ midLayerProof }) => midLayerProof === undefined));
    } else {
      await page.getByText(/no Merkle proof for layer 23/).first().waitFor();
      assert.equal((await ledger(page)).midProofs, undefined);
    }
  }
});

test("blocks sensitive text and mismatched pricing before signing, with draft recovery", async (t) => {
  const page = await visit(t);
  const secret = "S" + "A".repeat(55);
  await input(page).fill(secret);
  await input(page).press("Enter");
  await dialog(page).getByText("Review sensitive text").waitFor();
  assert.ok(!(await dialog(page).innerText()).includes(secret.slice(0, 6)));
  assert.equal(server.state.challenges.length, 0);
  await dialog(page).getByText("Other options").click();
  await button(dialog(page), "Allow sensitive text for this message").click();
  await button(page, "Review cost").waitFor();
  await input(page).fill(secret + " changed");
  await page.getByText(/Possible sensitive data/).waitFor();
  await input(page).press("Enter");
  await button(dialog(page), "Remove and review").click();
  assert.equal(await input(page).inputValue(), "[removed] changed");
  server.state.price = 1500;
  await send(page, "Review this rate");
  await dialog(page).getByText("The price changed").waitFor();
  await dialog(page).getByText("0.3072 USDC").waitFor();
  assert.equal(await input(page).inputValue(), "Review this rate");
  assert.equal(server.state.streams.length, 0);
  assert.equal(server.state.vouchers.length, 0);
  await button(dialog(page), "Review cost").click();
  await dialog(page).getByText(/at \$150\.00 \/ 1M tokens/).waitFor();
  assert.equal(server.state.challenges.length, 1);
  server.state.wrongHash = true;
  await approve(page);
  await page.getByText(/The final payment wasn’t signed/).waitFor();
  assert.equal(server.state.vouchers.length, 0);
  assert.ok(await button(page, "Settle").isDisabled());
  await button(page, "Reuse prompt").click();
  assert.equal(await input(page).inputValue(), "Review this rate");
});

test("text keeps its size in any window, stays readable, and phones never zoom into a field", async (t) => {
  /** Sizes of the visible text and fields, in px. */
  const sizes = (page) =>
    page.evaluate(() => {
      const size = (el) => parseFloat(getComputedStyle(el).fontSize);
      const visible = [...document.querySelectorAll(".sc-app *")].filter((el) =>
        el.checkVisibility({ visibilityProperty: true }),
      );
      return {
        reply: size(document.querySelector(".sc-prose p")),
        controls: size(document.querySelector(".sc-chat-foot .sc-model-trigger")),
        fields: visible.filter((el) => el.matches("textarea, input[type=text]")).map(size),
        smallest: Math.min(
          ...visible
            .filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim()))
            .filter((el) => !el.closest(".sr-only"))
            .map(size),
        ),
      };
    });
  const chat = async (width, height) => {
    const page = await visit(t, width, height);
    await send(page, "Hello");
    await received(page);
    return page;
  };
  const laptop = await chat(1280, 800);
  const before = await sizes(laptop);
  assert.deepEqual([before.reply, before.controls], [15, 13]);
  assert.ok(before.smallest >= 12, `${before.smallest}px text`);
  await laptop.setViewportSize({ width: 1920, height: 1080 });
  assert.deepEqual(await sizes(laptop), before);
  // The browser's own text size counts.
  await laptop.evaluate(() => (document.documentElement.style.fontSize = "20px"));
  assert.equal((await sizes(laptop)).reply, 18.75);
  await fits(laptop);

  const phone = await sizes(await chat(390, 844));
  assert.equal(phone.reply, 16);
  assert.ok(phone.smallest >= 12, `${phone.smallest}px text`);
  // Safari zooms the page when a field with smaller text is tapped.
  assert.ok(phone.fields.length > 0 && phone.fields.every((px) => px >= 16), String(phone.fields));
});

test("answer markdown is inert and a long answer stays inside the transcript", async (t) => {
  const page = await visit(t, 320, 682);
  server.state.reply = [
    "![Tracking pixel](https://external.invalid/pixel) [blocked](javascript:alert%281%29) <script>alert(1)</script>",
    "[Valid](https://stellar.org)",
    "| A | B | C | D | E |\n|---|---|---|---|---|\n| 1 | 2 | 3 | 4 | 5 |",
    "```txt\n" + "a".repeat(180) + "\n```",
    "Paragraph.\n\n".repeat(45),
  ].join("\n\n");
  await send(page, "Review formatting.");
  await received(page);
  assert.equal(await page.locator(".sc-prose img,.sc-prose script").count(), 0);
  assert.equal(await page.locator(".sc-prose a").count(), 1);
  assert.equal(await page.locator(".sc-prose table").count(), 1);
  await fits(page);
  await page.locator(".sc-thread").evaluate((el) => (el.scrollTop = 0));
  await button(page, "Jump to latest").click();
  assert.ok(
    await page
      .locator(".sc-thread")
      .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2),
  );
});

test("the home Orbit replaces one section at a time without resetting the scene or draft", async (t) => {
  const page = await visit(t, 390, 844);
  const url = page.url();
  const orbit = page.getByRole("navigation", { name: "Explore Starcast" });
  const sections = ["Chat", "Models & pricing", "How it works", "Privacy", "FAQ"];
  assert.deepEqual(await orbit.getByRole("button").allTextContents(), sections);
  await page.getByRole("heading", { name: "AI without a subscription" }).waitFor();
  await button(page, "Draft an email").tap();
  const draft = await input(page).inputValue();
  assert.match(draft, /reschedule tomorrow/);
  const editor = await input(page).elementHandle();
  const stars = await page.locator(".sc-stardust").elementHandle();
  const arc = await orbit.boundingBox();
  for (const name of sections.slice(1)) {
    const point = button(orbit, name);
    await point.tap();
    const pane = page.getByRole("region", { name, exact: true });
    await pane.getByRole("heading").waitFor();
    assert.equal(await point.getAttribute("aria-pressed"), "true");
    assert.equal(await point.getAttribute("aria-controls"), await pane.getAttribute("id"));
    assert.equal(await page.locator(".sc-home-pane:not([inert])").count(), 1);
    assert.equal(await input(page).count(), 0);
    assert.equal(await dialog(page).count(), 0);
    assert.equal(page.url(), url);
    assert.deepEqual(await orbit.boundingBox(), arc);
    assert.ok(await stars.evaluate((el) => el === document.querySelector(".sc-stardust")));
    if (name === "Models & pricing") {
      assert.equal(await button(pane, "Model details").count(), 0);
      await pane.getByText("Open weights · 30.5B parameters").waitFor();
      await pane.getByText("Open weights · 14B parameters · Refusals removed").waitFor();
      await pane.getByText("20,000 output tokens").waitFor();
    }
    await fits(page);
  }
  const first = button(page, "Do I need a card or a wallet?");
  const dispute = button(page, "Can I dispute a charge?");
  assert.equal(await first.getAttribute("aria-expanded"), "true");
  await dispute.tap();
  assert.equal(await first.getAttribute("aria-expanded"), "false");
  await page.getByText(/A proven mismatch/).waitFor();
  await button(orbit, "Chat").tap();
  assert.ok(await editor.evaluate((el) => el === document.querySelector(".sc-home textarea")));
  assert.equal(await input(page).inputValue(), draft);
  await button(page, "Who can read this?").tap();
  await page.getByRole("heading", { name: "Who can read my chat?" }).waitFor();
  await page.goBack();
  await input(page).waitFor();
  assert.equal(await input(page).inputValue(), draft);
  assert.equal(server.state.challenges.length, 0);
  assert.equal((await ledger(page)).opens, 0);
});

test("a provider warning leaves the phone Orbit and privacy link independently tappable", async (t) => {
  const page = await visit(t, 388, 744);
  const orbit = page.getByRole("navigation", { name: "Explore Starcast" });
  await button(orbit, "Models & pricing").tap();
  await page.getByRole("button", { name: /^Qwen3 14B/ }).tap();
  await button(page, "Choose provider").waitFor();
  await button(orbit, "Chat").tap();
  await page
    .getByRole("alert")
    .getByText(/Change providers to use Qwen3 14B/)
    .waitFor();
  await button(orbit, "FAQ").tap();
  await button(page, "Can I dispute a charge?").waitFor();
  await button(orbit, "Chat").tap();
  await button(page, "Who can read this?").tap();
  await page.getByRole("heading", { name: "Who can read my chat?" }).waitFor();
  assert.equal(server.state.challenges.length, 0);
});

test("Models & pricing compares independent million-token rates without touching a draft or paying", async (t) => {
  const page = await visit(t);
  const pane = page.getByRole("region", { name: "Models & pricing" });
  const cards = pane.getByRole("group", { name: "Model for your next chat" });
  const large = cards.getByRole("button", { name: /^Qwen3 30B/ });
  const small = cards.getByRole("button", { name: /^Qwen3 14B/ });
  await button(page, "Free test USDC. No card needed.").waitFor();
  await input(page).fill("A draft for either model");
  await page.getByRole("button", { name: "At most 0.2048 USDC for this reply" }).click();
  assert.ok(await pane.evaluate((el) => el === document.activeElement));
  await pane.getByText("USDC per 1M tokens").waitFor();
  assert.equal(await pane.getByRole("slider").count(), 0);
  assert.doesNotMatch(await pane.innerText(), /per reply|replies|example reply/i);
  assert.deepEqual(await large.locator(".sc-rates b").allTextContents(), [
    "$0.00",
    usdPer1M(server.state.price),
    "$0.00",
  ]);
  await small.getByText("Needs provider").waitFor();
  await small.getByText("No provider quote").waitFor();
  assert.doesNotMatch(await small.innerText(), /\$/);
  await small.click();
  assert.equal(await small.getAttribute("aria-pressed"), "true");
  await button(pane, "Choose provider").click();
  await button(dialog(page), "Edit URL").click();
  await dialog(page)
    .getByLabel("Provider URL for Qwen3 14B Abliterated")
    .fill(server.origin + "/slot4");
  await button(dialog(page), "Save URL").click();
  await dialog(page).getByText("Custom URL").waitFor();
  await button(dialog(page), "Done").click();
  await small.getByText(usdPer1M(server.state.slot4Price)).waitFor();
  assert.equal(await small.getByText("$0.00", { exact: true }).count(), 1);
  assert.equal(await cards.getByRole("button", { name: /^Qwen3 14B.*Cached input Unavailable/ }).count(), 1);
  await large.getByText(usdPer1M(server.state.price)).waitFor();
  await large.getByText("20,000 output tokens", { exact: true }).waitFor();
  await small.getByText("13,333 output tokens", { exact: true }).waitFor();
  await pane.getByText(usdcPer1M(server.state.slot4Price)).waitFor();
  await button(pane, "Chat budget · 2 USDC").click();
  await dialog(page).getByLabel("Deposit in test USDC").fill("0.00025");
  await button(dialog(page), "Apply deposit").click();
  await large.getByText("2 output tokens", { exact: true }).waitFor();
  await small.getByText("1 output token", { exact: true }).waitFor();
  await button(pane, "Use Qwen3 14B").click();
  assert.equal(await input(page).inputValue(), "A draft for either model");
  await page.locator(".sc-model-trigger").getByText("Qwen3 14B").waitFor();
  await button(page, "Review cost").click();
  await dialog(page).getByText("0.00025 test USDC deposit").waitFor();
  await dialog(page).getByText("Qwen3 14B Abliterated", { exact: true }).waitFor();
  assert.equal(server.state.challenges.length, 0);
  assert.equal((await ledger(page)).opens, 0);
});

test("Starcast catalog prices are labeled and cannot enable checkout while the provider is offline", async (t) => {
  const page = await visit(t);
  const { DEFAULT_OPML_WORKER_URL } = await server.loadModule("/src/config/contracts.ts");
  await page.route(DEFAULT_OPML_WORKER_URL + "/**", (route) => route.abort());
  await page.goto(server.origin);
  await button(page, "View pricing").click();
  const pane = page.getByRole("region", { name: "Models & pricing" });
  const { MODEL_CATALOG } = await server.loadModule("/src/config/models.ts");
  const list = MODEL_CATALOG[0].listPriceStroops;
  assert.equal(await pane.getByText("Offline · List price").count(), 2);
  assert.equal(await pane.getByText(usdPer1M(list), { exact: true }).count(), 2);
  assert.equal(await pane.getByRole("button", { name: /^Use Qwen/ }).count(), 0);
  assert.equal(await pane.getByText(usdcPer1M(list)).count(), 2);
  await button(page.getByRole("navigation", { name: "Explore Starcast" }), "Chat").click();
  await input(page).fill("Keep the draft while offline");
  assert.ok(await button(page, "Review cost").isDisabled());
  assert.equal(server.state.challenges.length, 0);
  assert.equal((await ledger(page)).opens, 0);
});

test("Starcast rates keep a single live model separate from the other model’s list price", async (t) => {
  const page = await visit(t, 390, 844);
  const { DEFAULT_OPML_WORKER_URL } = await server.loadModule("/src/config/contracts.ts");
  await page.route(DEFAULT_OPML_WORKER_URL + "/**", (route) =>
    route.fulfill({
      json: { ...SLOT_4_MODEL, ready: true, price_per_token_stroops: 1200 },
    }),
  );
  const { MODEL_CATALOG } = await server.loadModule("/src/config/models.ts");
  const list = usdPer1M(MODEL_CATALOG[0].listPriceStroops);
  await page.goto(server.origin);
  await page.locator(".sc-model-trigger").getByText("Qwen3 14B").waitFor();
  await button(page, "Models & pricing").tap();
  const pane = page.getByRole("region", { name: "Models & pricing" });
  const live = pane.getByRole("button", { name: /^Qwen3 14B Ready/ });
  const listed = pane.getByRole("button", { name: /^Qwen3 30B Needs provider · List price/ });
  await live.getByText(usdPer1M(1200)).waitFor();
  await listed.getByText(list).waitFor();
  await button(pane, "Use Qwen3 14B").waitFor();
  await listed.tap();
  await button(pane, "Choose provider").waitFor();
  await live.getByText(usdPer1M(1200)).waitFor();
  await listed.getByText(list).waitFor();
  await fits(page);
  assert.equal(server.state.challenges.length, 0);
});

test("model rates are USDC per 1M tokens with no exchange rate, and keep the cache policy", async (t) => {
  const page = await visit(t, 390, 844, () => {
    Object.assign(server.state.model, {
      // A host from before the move to USDC sent an XLM rate. It must not change any price.
      xlm_usd_rate: 0.2,
      price_per_token_stroops: 37,
      supports_prompt_caching: false,
    });
  });
  await button(page, "Models & pricing").tap();
  const pane = page.getByRole("region", { name: "Models & pricing" });
  const card = pane.getByRole("button", { name: /^Qwen3 30B/ });
  await card.getByText(usdPer1M(37)).waitFor();
  await card.getByText("Unavailable", { exact: true }).waitFor();
  await card.getByText(usdcPer1M(37)).waitFor();
  await card.getByText("540,540 output tokens").waitFor();
  assert.doesNotMatch(await pane.innerText(), /XLM|Estimates use|per USD/);
  assert.equal(server.state.challenges.length, 0);
  await fits(page);
});

test("model rates reflect a revised checkout price instead of the original provider quote", async (t) => {
  const page = await visit(t);
  server.state.price = 1200;
  await send(page, "Check the new quote");
  await dialog(page).getByText("The price changed").waitFor();
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });
  await button(page, "Models & pricing").click();
  const pane = page.getByRole("region", { name: "Models & pricing" });
  await pane.getByText(usdPer1M(1200)).waitFor();
  assert.equal(await pane.getByText(usdPer1M(1000)).count(), 0);
  // Browsing the other card must not resurrect the superseded price.
  await pane.getByRole("button", { name: /^Qwen3 14B/ }).click();
  await pane.getByText(usdPer1M(1200)).waitFor();
  await pane.getByRole("button", { name: /^Qwen3 30B/ }).click();
  await pane.getByText(usdPer1M(1200)).waitFor();
  assert.equal(server.state.challenges.length, 1);
  assert.equal((await ledger(page)).opens, 0);
});

test("keyboard Orbit controls, benchmark tabs and the recorded dispute stay separate from activity", async (t) => {
  const page = await visit(t);
  await page.keyboard.press("2");
  await page.getByRole("heading", { name: "Pick a model" }).waitFor();
  await page.keyboard.press("End");
  await page.getByRole("heading", { name: "Common questions" }).waitFor();
  await page.keyboard.press("Home");
  await input(page).waitFor();
  await page.keyboard.press("ArrowRight");
  await button(page, "Chat budget · 2 USDC").focus();
  await page.keyboard.press("Escape");
  await input(page).waitFor();
  assert.ok(await input(page).evaluate((el) => el === document.activeElement));
  await button(page, "Open chats").click();
  await button(dialog(page), "Benchmarks").click();
  for (const tab of ["Contracts", "Streaming"]) {
    await button(page, tab).click();
    assert.equal(await button(page, tab).getAttribute("aria-pressed"), "true");
  }
  await button(page, "View dispute receipt").click();
  await page.getByText("Recorded example").waitFor();
  assert.equal(await page.locator("[data-layer]").count(), 48);
  assert.equal(await page.locator(".sc-trail a").count(), 3);
  await button(page.locator(".sc-header"), "Activity").click();
  await dialog(page).getByText("No activity yet").waitFor();
  await page.keyboard.press("Escape");
  await button(page.locator(".sc-trail"), "Back to chat").click();
  await input(page).waitFor();
  assert.equal(server.state.streams.length, 0);
});
test("offline drafts survive a recorded run, retry and provider change without a deposit", async (t) => {
  const page = await visit(t, 320, 680);
  const unavailable = server.origin + "/offline";
  await page.route(unavailable + "/**", (route) => route.abort());
  await button(page, "Stellar Testnet").click();
  await dialog(page).getByLabel("Provider for new chats").fill(unavailable);
  await button(dialog(page), "Save and check").click();
  await dialog(page)
    .getByText(/Saved. Some connections/)
    .waitFor();
  await button(dialog(page), "Done").click();
  await page.locator(".sc-model-trigger").getByText("Offline", { exact: true }).waitFor();
  await fits(page);
  const prompt = "Keep this message.";
  await input(page).fill(prompt);
  await input(page).press("Enter");
  await page.getByRole("alert").waitFor();
  assert.ok(await button(page, "Review cost").isDisabled());
  await button(page.getByRole("alert"), "View recorded run").tap();
  await page.getByText("Recorded run", { exact: true }).waitFor();
  await page.getByText("Payment breakdown", { exact: true }).waitFor();
  await button(page, "Chat").tap();
  assert.equal(await input(page).inputValue(), prompt);
  await button(page.getByRole("alert"), "Retry connection").tap();
  await page.getByText("Provider unavailable").waitFor();
  assert.equal(await input(page).inputValue(), prompt);
  assert.equal((await ledger(page)).opens, 0);
  assert.equal(server.state.challenges.length, 0);
  assert.equal(server.state.streams.length, 0);
  await button(page.getByRole("alert"), "Change provider").click();
  await dialog(page)
    .getByLabel("Provider for new chats")
    .fill(server.origin + "/");
  await button(dialog(page), "Save and check").click();
  await dialog(page)
    .getByText(/Saved. All three/)
    .waitFor();
  await button(dialog(page), "Done").click();
  await input(page).press("Enter");
  await approve(page);
  await received(page);
  assert.equal(server.state.streams[0].messages.find((m) => m.role === "user")?.content, prompt);
  assert.equal(server.state.challenges.length, 1);
});

test("a provider without a valid quote stays unavailable until retry restores pricing", async (t) => {
  const page = await visit(t);
  await input(page).fill("Keep this draft while pricing is unavailable.");
  await page.route("**/api/mpp/info", (route) =>
    route.fulfill({ json: { ready: true, price_per_token_stroops: 0 } }),
  );
  await button(page, "Stellar Testnet").click();
  await button(dialog(page), "Save and check").click();
  await dialog(page)
    .getByText(/Saved. Some connections/)
    .waitFor();
  await button(dialog(page), "Done").click();
  await button(page, "Rate unavailable").click();
  await dialog(page)
    .getByText(/didn’t quote a valid token rate/)
    .waitFor();
  await button(dialog(page), "Close panel").click();
  assert.ok(await button(page, "Review cost").isDisabled());
  await button(page, "Models & pricing").click();
  const pricing = page.getByRole("region", { name: "Models & pricing" });
  assert.equal(await pricing.getByText("No provider quote").count(), 2);
  assert.doesNotMatch(await pricing.innerText(), /\$/);
  await button(pricing, "Choose provider").waitFor();
  await button(page, "Chat").click();
  await page.unroute("**/api/mpp/info");
  const checking = Promise.withResolvers();
  let probes = 0;
  await page.route("**/api/mpp/info", async (route) => {
    probes++;
    await checking.promise;
    await route.continue();
  });
  const retry = button(page, "Retry connection");
  try {
    await retry.click();
    await page.getByText("Checking connection…").waitFor();
    assert.ok(await retry.isDisabled());
    await retry.press("Enter");
    await input(page).press("Enter");
    assert.ok(await button(page, "Review cost").isDisabled());
    assert.equal(await dialog(page).count(), 0);
    assert.equal(await input(page).inputValue(), "Keep this draft while pricing is unavailable.");
  } finally {
    checking.resolve();
  }
  await button(page, "Review cost").click();
  assert.equal(probes, 1);
  await dialog(page).getByText("0.2048 USDC").waitFor();
  await dialog(page).getByText("Keep this draft while pricing is unavailable.").waitFor();
  assert.equal(server.state.challenges.length, 0);
  assert.equal((await ledger(page)).opens, 0);
});

test("desktop shortcuts search inside replies and navigate without losing the draft", async (t) => {
  const page = await visit(t);
  await page.keyboard.press("3");
  await page.getByRole("heading", { name: "One budget per chat" }).waitFor();
  await button(page, "Starcast chat").click();
  await page.keyboard.press("/");
  assert.equal(await input(page).evaluate((el) => el === document.activeElement), true);
  server.state.reply = "A unique response about test vouchers.";
  await send(page, "What is the proof?");
  await received(page);
  await page.keyboard.press("Control+k");
  const search = page.getByRole("searchbox");
  assert.equal(await search.evaluate((el) => el === document.activeElement), true);
  await search.fill("absent string");
  await page.getByText("No matching chats.").waitFor();
  await search.fill("unique response");
  await page.locator(".sc-conversation-name").click();
  await input(page).fill("My follow-up draft.");
  await page.keyboard.press("Control+Shift+o");
  await page.locator(".sc-home").waitFor();
  await page.keyboard.press("Control+k");
  await dialog(page).getByRole("searchbox").fill("unique response");
  await dialog(page)
    .getByRole("button", { name: /What is the proof/ })
    .click();
  assert.equal(await input(page).inputValue(), "My follow-up draft.");
});

test("reader stays at the top during a stream, can jump to latest, navigate away and return to a single open channel", async (t) => {
  const page = await visit(t, 1024, 678);
  server.state.reply = "Read this paragraph.\n\n".repeat(145);
  server.state.delay = 6;
  await send(page, "Write something longer.");
  await button(page, "Jump to latest").waitFor();
  const tokens = await page.locator(".sc-token-count").innerText();
  await page.waitForFunction(
    (previous) => document.querySelector(".sc-token-count")?.innerText !== previous,
    tokens,
  );
  assert.ok(await page.locator(".sc-thread").evaluate((el) => el.scrollTop < 5));
  await button(page, "Orbit menu").click();
  await button(dialog(page), "Benchmarks").click();
  await button(dialog(page), "See benchmarks").click();
  await button(page, "Chat").click();
  await received(page);
  assert.equal(server.state.challenges.length, 1);
  assert.equal(server.state.streams.length, 1);
  assert.equal(await page.locator(".sc-thread article").count(), 1);
  await fits(page);
});

test("Use in code copies the budget and reply limit without the draft or provider URL", async (t) => {
  const page = await visit(t, 390, 844);
  const draft = "A draft for the browser only";
  await input(page).fill(draft);
  await button(page, "2 USDC budget").tap();
  await button(dialog(page), "5 USDC").tap();
  await button(dialog(page), "Apply deposit").tap();
  await button(page, "Chat settings").tap();
  await dialog(page).getByLabel("Reply limit").fill("73");
  await button(dialog(page), "Apply settings").tap();
  const orbit = page.getByRole("navigation", { name: "Explore Starcast" });
  await button(orbit, "Models & pricing").tap();
  await button(page, "Provider settings").tap();
  await dialog(page).getByText("Use in code", { exact: true }).tap();
  const command = `node cli/dist/index.js stream \\
  --provider "\${SC_PROVIDER:?}" \\
  --budget 5 --max-tokens 73 \\
  --prompt "\${SC_PROMPT:?}"`;
  assert.equal(await dialog(page).locator("code").innerText(), command);
  if (engine === chromium) {
    await button(dialog(page), "Copy command").tap();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), command);
  }
  await fits(page);
  await button(dialog(page), "Close panel").tap();
  await button(orbit, "Chat").tap();
  assert.equal(await input(page).inputValue(), draft);
  assert.equal(server.state.challenges.length, 0);
  assert.equal((await ledger(page)).opens, 0);
});

test("the model lens leaves the underlying page visible around its edges", async (t) => {
  const page = await visit(t, 973, 923);
  await page.keyboard.press("Control+Shift+k");
  await page.getByRole("option", { name: "Orbit menu", exact: true }).click();
  await button(dialog(page), "Model").click();
  const art = page.locator(".sc-orbit-art");
  await art.locator("image").evaluate((image) => image.decode());
  const { x, y, width, height } = await art.boundingBox();
  // Compare against the actual backdrop instead of assuming it is a solid color.
  async function showsBackdrop(offset) {
    const clip = { x: Math.round(x + offset), y: Math.round(y + height / 2), width: 6, height: 6 };
    const visible = await page.screenshot({ clip });
    const bare = await page.screenshot({ clip, style: ".sc-orbit-art { visibility: hidden }" });
    return visible.equals(bare);
  }
  assert.equal(await showsBackdrop(3), true);
  assert.equal(await showsBackdrop(width / 2), false);
});

test("short and long starter prompts share icon and text columns", async (t) => {
  const page = await visit(t);
  await button(page, "Starter prompts").click();
  const list = dialog(page).locator(".sc-prompt-list");
  await list.waitFor();
  for (const selector of ["svg", "strong"]) {
    const positions = await list
      .locator(selector)
      .evaluateAll((items) => items.map((el) => el.getBoundingClientRect().left));
    assert.equal(new Set(positions).size, 1);
  }
});

test("the starfield follows system motion preferences and rests during cost review", async (t) => {
  const page = await visit(t, 973, 923);
  const moving = () =>
    page.locator(".sc-stardust").evaluate(async (canvas) => {
      const before = canvas.toDataURL();
      for (let frame = 0; frame < 8; frame++) await new Promise(requestAnimationFrame);
      return before !== canvas.toDataURL();
    });

  assert.equal(await moving(), false);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await page.getByRole("button", { name: /^(pause|resume) motion$/i }).count(), 0);
  assert.ok(await moving());
  await review(page);
  await waitForSheetMotion(page);
  assert.equal(await moving(), false);
  await page.keyboard.press("Escape");
  await page.locator("dialog[open]").waitFor({ state: "detached" });
  assert.ok(await moving());
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.waitForFunction(() => !document.querySelector(".sc-glint").getAnimations().length);
  assert.equal(await moving(), false);
});

test("Orbit follows the active channel and preserves the draft and current conversation", async (t) => {
  const page = await visit(t);
  const orbit = page.getByRole("navigation", { name: "Explore Starcast" });
  assert.equal(await orbit.getByRole("button").count(), 5);
  const question = "How do I change the deposit?";
  await input(page).fill(question);
  await button(orbit, "Chat").press("ArrowRight");
  assert.ok(await button(orbit, "Models & pricing").evaluate((el) => el === document.activeElement));
  await button(page, "Chat budget · 2 USDC").click();
  await button(dialog(page), "5 USDC").click();
  await button(dialog(page), "Apply deposit").click();
  await button(page, "Chat budget · 5 USDC").waitFor();
  await page.getByText("50,000 output tokens", { exact: true }).waitFor();
  await button(page, "Use Qwen3 30B").click();
  assert.equal(await input(page).inputValue(), question);
  assert.equal(server.state.challenges.length, 0);
  await input(page).press("Enter");
  await approve(page);
  await received(page);
  assert.equal(server.state.streams[0].deposit_stroops, 50000000);
  await input(page).fill("Follow-up draft");
  await button(page, "Orbit menu").click();
  await dialog(page).getByText("Channel #81", { exact: true }).waitFor();
  await button(orbit, "Vouchers").click();
  await dialog(page).getByRole("heading", { name: "1 voucher" }).waitFor();
  await button(dialog(page), "View vouchers").click();
  await button(dialog(page), "Check signature").waitFor();
  await button(dialog(page), "Close panel").click();
  await button(page, "Orbit menu").click();
  await page.keyboard.press("Escape");
  await dialog(page).waitFor({ state: "detached" });
  assert.equal(await input(page).inputValue(), "Follow-up draft");
  assert.equal(server.state.streams.length, 1);
});

test("compact Orbit keeps the send button in reach and opens only one panel at a time", async (t) => {
  const page = await visit(t, 320, 568);
  await input(page).fill("How do Stellar payment channels work?");
  await page.evaluate(() => document.fonts.ready);
  const sendBox = await button(page, "Review cost").boundingBox();
  assert.ok(sendBox.y + sendBox.height <= page.viewportSize().height);
  const nav = page.getByRole("navigation", { name: "Explore Starcast" });
  for (const point of await nav.getByRole("button").all()) {
    await point.tap({ trial: true });
  }
  await button(nav, "Models & pricing").tap();
  assert.equal(await dialog(page).count(), 0);
  await button(page, "Chat budget · 2 USDC").tap();
  await dialog(page).getByLabel("Deposit in test USDC").waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 1);
  await button(dialog(page), "Apply deposit").tap();
  assert.equal(await dialog(page).count(), 0);
  await button(page, "Use Qwen3 30B").tap();
  assert.equal(await input(page).inputValue(), "How do Stellar payment channels work?");
  await button(page, "Open chats and navigation").tap();
  await button(dialog(page), "Commands").tap();
  await page.getByRole("option", { name: "Example settlement" }).tap();
  await page.getByText("Recorded example").waitFor();
  await button(page, "Orbit menu").tap();
  assert.equal(await button(dialog(page), "Proof").getAttribute("aria-pressed"), "true");
  await button(dialog(page), "Chat").tap();
  assert.equal(await input(page).inputValue(), "How do Stellar payment channels work?");
  assert.equal(server.state.challenges.length, 0);
});

test("first send starts at the draft bounds, recovers from failure and ends with one composer", async (t) => {
  const page = await visit(t, 390, 844);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const question = "Explain payment channels\nand vouchers on Stellar.";
  await input(page).fill(question);
  await page.route("**/api/mpp/stream", (route) => route.abort(), { times: 1 });
  await input(page).press("Enter");
  await approve(page);
  await page.getByRole("alert").waitFor();
  assert.equal(await input(page).inputValue(), question);
  assert.equal(await page.locator(".is-leaving,.sc-live").count(), 0);
  await button(page, "Dismiss error").click();
  const start = await page.locator(".sc-home-entry .sc-glass").boundingBox();
  // Observe the first frame before the next paint, independent of network speed.
  await page.evaluate(() => {
    const observer = new MutationObserver(() => {
      const box = document.querySelector(".sc-chat-foot .sc-glass");
      if (!box) return;
      observer.disconnect();
      const { x, y, width, height } = box.getBoundingClientRect();
      window.firstFrame = { x, y, width, height, inert: document.querySelector(".sc-home")?.inert };
    });
    observer.observe(document.querySelector(".sc-main"), { childList: true, subtree: true });
  });
  await input(page).press("Enter");
  await approve(page);
  await received(page);
  const first = await page.evaluate(() => window.firstFrame);
  assert.ok(first.inert);
  for (const key of ["x", "y", "width", "height"])
    assert.ok(Math.abs(start[key] - first[key]) < 2, key + " changed on send");
  await page.locator(".sc-home").waitFor({ state: "detached" });
  assert.equal(await page.locator(".sc-composer").count(), 1);
  await send(page, "Tell me more.");
  await received(page, 2);
  assert.equal(server.state.challenges.length, 1);
  assert.equal(server.state.streams.length, 2);
});

async function approveAtDraftBounds(page) {
  const animation = await dialog(page).evaluate(async (el) => {
    const begin = document.querySelector(".sc-home .sc-glass").getBoundingClientRect();
    el.querySelector(".sc-primary").click();
    await new Promise(requestAnimationFrame);
    const dock = document.querySelector(".sc-live .sc-glass").getBoundingClientRect();
    return {
      from: [begin.x, begin.y, begin.width, begin.height],
      to: [dock.x, dock.y, dock.width, dock.height],
      outgoing: document.querySelector(".sc-home")?.inert,
    };
  });
  assert.ok(animation.outgoing);
  assert.ok(
    animation.from.every((v, i) => Math.abs(v - animation.to[i]) < 3),
    JSON.stringify(animation),
  );
}

test("first send docks the chat beside the sidebar while the channel opens", async (t) => {
  const page = await visit(t);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const sidebar = page.getByRole("complementary", { name: "Conversation history" });
  assert.equal(await sidebar.count(), 0);
  await review(page, "How do Stellar payment channels work?");
  await waitForSheetMotion(page);
  const opening = Promise.withResolvers();
  await page.route(
    "**/api/mpp/stream",
    async (route) => {
      await opening.promise;
      await route.continue();
    },
    { times: 1 },
  );
  try {
    await approveAtDraftBounds(page);
    await page.locator(".sc-home").waitFor({ state: "detached" });
    await sidebar.getByRole("heading", { name: "Opening channel" }).waitFor();
    assert.equal(await sidebar.getByText("Drafts").count(), 0);
    assert.equal(await page.locator(".sc-composer").count(), 1);
    const side = await sidebar.boundingBox();
    const glass = await page.locator(".sc-chat-foot .sc-glass").boundingBox();
    const column = await page.locator(".sc-thread-content").boundingBox();
    assert.equal(glass.x, column.x);
    assert.equal(glass.width, column.width);
    assert.ok(Math.abs(glass.x * 2 + glass.width - side.width - page.viewportSize().width) < 2);
  } finally {
    opening.resolve();
  }
  await received(page);
  await sidebar.getByRole("heading", { name: "Open channels" }).waitFor();
  await sidebar.locator('[aria-current="true"]').getByText("Stellar payment channels").waitFor();
  assert.equal(server.state.challenges.length, 1);
  assert.equal((await ledger(page)).opens, 1);
  await fits(page);
});

test("sidebar search, rename and delete preserve focus and protect open channels", async (t) => {
  const page = await visit(t);
  for (const draft of ["First saved draft", "Second saved draft"]) {
    await input(page).fill(draft);
    await page.keyboard.press("Control+Shift+o");
  }
  await send(page, "A funded conversation");
  await received(page);
  const sidebar = page.getByRole("complementary", { name: "Conversation history" });
  const row = (text) => sidebar.locator(".sc-conversation").filter({ hasText: text });
  const active = sidebar.locator(".sc-conversation:has([aria-current])");
  const first = row("First saved draft");
  const second = row("Second saved draft");
  const skip = button(sidebar, "Skip to chat");
  await skip.focus();
  await page.keyboard.press("Enter");
  assert.ok(await input(page).evaluate((el) => el === document.activeElement));
  await button(active, "Chat actions").click();
  await button(active, "Rename chat").waitFor();
  assert.equal(await button(active, "Delete chat").count(), 0);
  // One press should work even when dismissing the row above shrinks the list.
  await button(second, "Chat actions").click();
  await button(second, "Rename chat").click();
  const name = sidebar.getByRole("textbox", { name: "Conversation title" });
  assert.ok(await name.evaluate((el) => el.selectionEnd - el.selectionStart === el.value.length));
  await name.fill(" ");
  assert.ok(await button(sidebar, "Save name").isDisabled());
  await name.press("Escape");
  await second.locator(".sc-conversation-actions:focus").waitFor();
  const search = sidebar.getByRole("searchbox");
  await search.fill("saved");
  await search.press("ArrowDown");
  await second.locator(".sc-conversation-name:focus").waitFor();
  await page.keyboard.press("End");
  await first.locator(".sc-conversation-name:focus").waitFor();
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowUp");
  assert.ok(await search.evaluate((el) => el === document.activeElement));
  await button(sidebar, "Clear search").click();
  assert.equal(await search.inputValue(), "");
  await button(second, "Chat actions").click();
  await button(second, "Delete chat").click();
  assert.ok(await button(second, "Cancel").evaluate((el) => el === document.activeElement));
  await page.keyboard.press("Escape");
  await second.locator(".sc-conversation-actions:focus").waitFor();
  await button(second, "Chat actions").click();
  await button(second, "Delete chat").click();
  await button(second, "Confirm delete").click();
  await first.locator(".sc-conversation-name:focus").waitFor();
  assert.equal(await second.count(), 0);
  assert.equal(await active.count(), 1);
  assert.equal((await ledger(page)).opens, 1);
});

test("clearing search reveals the field on short screens and rotation keeps one history", async (t) => {
  const page = await visit(t);
  for (let i = 0; i < 8; i++) {
    await input(page).fill(`Saved draft ${i}`);
    await page.keyboard.press("Control+Shift+o");
  }
  await send(page, "A conversation with drafts");
  await received(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await button(page, "Open chats and navigation").click();
  const draft = dialog(page).locator(".sc-conversation").filter({ hasText: "Saved draft 7" });
  await button(draft, "Chat actions").click();
  await button(dialog(page), "Rename chat").click();
  await page.setViewportSize({ width: 390, height: 418 });
  await page.waitForFunction(() => {
    const controls = document.querySelector(".sc-conversation form")?.getBoundingClientRect();
    return controls && controls.top >= 0 && controls.bottom <= innerHeight;
  });
  await page.keyboard.press("Escape");
  const search = page.getByRole("searchbox");
  await search.fill("Saved draft");
  await search.press("ArrowDown");
  await page.keyboard.press("End");
  await page.keyboard.press("Escape");
  assert.equal(await search.inputValue(), "");
  assert.ok(
    await search.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return el === document.activeElement && el === document.elementFromPoint(r.x + 5, r.y + 5);
    }),
  );
  await search.fill("Saved draft 4");
  await page.setViewportSize({ width: 844, height: 390 });
  await button(dialog(page), "Collapse sidebar").waitFor();
  assert.equal(await search.count(), 1);
  assert.equal(await search.inputValue(), "Saved draft 4");
  await search.press("Enter");
  await page.locator(".sc-home").waitFor();
  assert.equal(await input(page).inputValue(), "Saved draft 4");
  assert.equal(server.state.streams.length, 1);
});

test("the welcome screen opens the same left drawer on desktop and phone without leaving Orbit", async (t) => {
  const page = await visit(t);
  const draft = "Walk me through the two models";
  await input(page).fill(draft);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 844 });
    await button(page, width === 1440 ? "Open chats" : "Open chats and navigation").click();
    const drawer = page.getByRole("dialog", { name: "Starcast", exact: true });
    await waitForSheetMotion(page);
    const bounds = await drawer.boundingBox();
    assert.equal(bounds.x, 0);
    assert.equal(bounds.y, 0);
    assert.equal(bounds.height, 844);
    assert.ok(bounds.width < width);
    await drawer.getByRole("searchbox").waitFor();
    await drawer.getByText(draft, { exact: true }).waitFor();
    await fits(page);
    await button(drawer, "Close panel").click();
    await drawer.waitFor({ state: "hidden" });
    assert.equal(await input(page).inputValue(), draft);
    assert.equal(await page.locator(".sc-home").count(), 1);
  }
  assert.equal(server.state.challenges.length, 0);
});

test("sidebar preference survives reload and the phone drawer keeps the active draft", async (t) => {
  const page = await visit(t);
  server.state.reply = "Any unused balance goes back to the wallet.";
  await send(page, "How do Stellar payment channels work?");
  await received(page);
  const draft = "What if I only use 500 tokens?";
  await input(page).fill(draft);
  await button(page, "Collapse sidebar").click();
  await button(page, "Open sidebar").waitFor();
  assert.equal(await page.getByRole("searchbox").count(), 0);
  await page.reload();
  await received(page);
  await button(page, "Open sidebar").waitFor();
  assert.equal(await input(page).inputValue(), draft);

  await page.setViewportSize({ width: 390, height: 844 });
  const toggle = button(page, "Open chats and navigation");
  await toggle.click();
  const drawer = page.getByRole("dialog", { name: "Starcast", exact: true });
  const bounds = await drawer.boundingBox();
  assert.equal(bounds.x, 0);
  assert.equal(bounds.y, 0);
  assert.equal(bounds.height, 844);
  assert.ok(bounds.width < 390);
  const search = drawer.getByRole("searchbox");
  await search.fill("unused balance");
  await drawer.getByText("In a reply").waitFor();
  await search.press("Escape");
  assert.equal(await search.inputValue(), "");
  await fits(page);
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  assert.ok(await toggle.evaluate((el) => el === document.activeElement));
  assert.equal(await input(page).inputValue(), draft);
  await page.locator(".sc-chat-foot .sc-channel-key").click();
  await button(dialog(page), "Review settlement").waitFor();
  await button(dialog(page), "Close panel").click();

  await page.setViewportSize({ width: 1440, height: 900 });
  await button(page, "Open sidebar").click();
  await button(page, "Collapse sidebar").waitFor();
  await page.locator(".sc-receipt").click();
  assert.ok(await dialog(page).evaluate((el) => !el.matches(":modal")));
  await fits(page);
  assert.equal(await input(page).inputValue(), draft);
  assert.equal(server.state.streams.length, 1);
  assert.equal(server.state.challenges.length, 1);
});

test("the phone keyboard leaves space for the thread and the end of a long draft", async (t) => {
  const page = await visit(t, 320, 568);
  server.state.reply = "A long answer. ".repeat(90);
  await send(page, "Write a long reply.");
  await received(page);
  const draft = "A line of the draft.\n".repeat(30) + "End";
  await input(page).fill(draft);
  await input(page).press("Control+End");
  await page.evaluate(async () => {
    await new Promise(requestAnimationFrame);
    const viewport = window.visualViewport;
    Object.defineProperties(viewport, {
      height: { value: 310, configurable: true },
      offsetTop: { value: 24, configurable: true },
    });
    viewport.dispatchEvent(new Event("resize"));
  });
  await page.waitForFunction(() => {
    const field = document.querySelector(".sc-chat-foot textarea");
    return field.clientHeight < 80 && field.scrollHeight - field.clientHeight - field.scrollTop < 2;
  });
  const thread = await page.locator(".sc-thread").boundingBox();
  const sendButton = await page.locator(".sc-chat-foot .sc-send").boundingBox();
  assert.ok(thread.height > 60);
  assert.ok(sendButton.y + sendButton.height <= 334);
  assert.equal(await input(page).inputValue(), draft);
});

test("the first send survives a mid-transition rotation without a duplicate composer", async (t) => {
  const page = await visit(t, 390, 844);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await review(page, "A rotating phone");
  await waitForSheetMotion(page);
  await button(dialog(page), "Change deposit").tap();
  await dialog(page).getByText("Change deposit", { exact: true }).waitFor();
  await waitForSheetMotion(page);
  await button(dialog(page), "5 USDC").tap();
  await button(dialog(page), "Apply deposit").tap();
  await dialog(page).getByText("5 test USDC deposit").waitFor();
  await waitForSheetMotion(page);
  await approveAtDraftBounds(page);
  await page.setViewportSize({ width: 844, height: 390 });
  await received(page);
  await page.locator(".sc-home").waitFor({ state: "detached" });
  assert.equal(await page.locator(".sc-composer").count(), 1);
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await input(page).fill("Continue after rotation");
  await page.setViewportSize({ width: 390, height: 844 });
  assert.equal(await input(page).inputValue(), "Continue after rotation");
  assert.equal((await ledger(page)).opens, 1);
  assert.equal(server.state.streams[0].deposit_stroops, 50000000);
  await fits(page);
});

test("a phone sheet tracks the handle, springs back on short drags and closes on a swipe", async (t) => {
  const page = await visit(t, 390, 844);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const trigger = button(page, "Chat settings");
  await trigger.press("Enter");
  const handle = dialog(page).locator(".sc-handle");
  await handle.waitFor();
  await waitForSheetMotion(page);
  const start = await handle.boundingBox();
  const x = start.x + start.width / 2,
    y = start.y + 7;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 28, { steps: 4 });
  const moved = await handle.boundingBox();
  assert.ok(Math.abs(moved.y - start.y - 28) < 2);
  await page.mouse.up();
  await waitForSheetMotion(page);
  assert.ok(Math.abs((await handle.boundingBox()).y - start.y) < 2);
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x, y + 110, { steps: 6 });
  await page.mouse.up();
  await dialog(page).waitFor({ state: "detached" });
  assert.ok(await trigger.evaluate((el) => el === document.activeElement));
  assert.equal(server.state.challenges.length, 0);
});

const ledger = (page) => page.evaluate(async () => (await import("/tests/ledger.mjs")).testLedger);
const review = async (page, text = "My first question") => {
  await input(page).fill(text);
  await button(page, "Review cost").click();
  await dialog(page).getByRole("heading", { name: "Review cost" }).waitFor();
};

test("the review shows who runs a provider you chose and who gets paid, before any deposit", async (t) => {
  const page = await visit(t);
  await review(page);
  await dialog(page).getByText(new URL(server.origin).host, { exact: true }).waitFor();
  await dialog(page).getByText("Demo Testnet signer", { exact: true }).waitFor();
  assert.equal((await ledger(page)).opens, 0);
});

test("the developer starter shows the reply maximum before the shared budget", async (t) => {
  const page = await visit(t);
  await button(page, "Starter prompts").click();
  await button(dialog(page), "Write a unit test").click();
  assert.match(await input(page).inputValue(), /CSV export job/);
  await input(page).press("End");
  await input(page).pressSequentially(" Use Python.");
  await button(page, "Review cost").click();
  await dialog(page)
    .getByText(/Use Python/)
    .waitFor();
  const cap = dialog(page).getByText("0.2048 USDC", { exact: true });
  const deposit = dialog(page).getByText("2 test USDC deposit", { exact: true });
  assert.ok((await cap.boundingBox()).y < (await deposit.boundingBox()).y);
  await dialog(page).getByText("2048 tokens at $100.00 / 1M tokens · Network fees extra").waitFor();
  await button(dialog(page), "Edit message").click();
  assert.match(await input(page).inputValue(), /Use Python/);
  assert.equal((await ledger(page)).opens, 0);
  assert.equal(server.state.challenges.length, 0);
});

test("vouchers follow a gateway that wants them more often than the app asks", async (t) => {
  const page = await visit(t);
  Object.assign(server.state, { cadence: 2, reply: "One two three four five" });
  await send(page, "Count to five");
  await received(page);
  assert.equal(server.state.streams[0].voucher_cadence_tokens, 32);
  assert.deepEqual(server.state.vouchers.map((v) => v.cumulative_tokens), [2, 4, 5]);
  await button(page, "Orbit menu").click();
  await dialog(page).getByRole("navigation").getByRole("button", { name: "Vouchers" }).click();
  await dialog(page).getByText("Every 2 tokens").first().waitFor();
});

for (const [cap, expected] of [[4096, 4096], [1000, 1000], [undefined, 2048]])
  test(`a reply may be ${expected} tokens long when the host's limit is ${cap ?? "unknown"}`, async (t) => {
    const page = await visit(t, 1440, 900, async (context) => {
      server.state.maxNewTokensCap = cap;
      await context.route("**/api/mpp/info", async (route) => {
        await new Promise((resolve) => setTimeout(resolve, 700)); // the app renders without the limit first
        await route.continue();
      });
    });
    await page.waitForTimeout(1000);
    await send(page, "Tell me a long story");
    await received(page);
    assert.equal(server.state.streams[0].max_new_tokens, expected);
  });

test("a host with a low limit does not shorten later replies elsewhere", async (t) => {
  const page = await visit(t, 1440, 900, () => {
    server.state.maxNewTokensCap = 1000;
  });
  await button(page, "Chat settings").click();
  await dialog(page).getByText("Choose 1 to 1,000 tokens.").waitFor();
  await page.keyboard.press("Escape");
  server.state.maxNewTokensCap = 4096;
  await page.reload();
  await page.getByTitle(/USDC \/ token/).waitFor();
  await button(page, "Chat settings").click();
  await dialog(page).getByText("Choose 1 to 4,096 tokens.").waitFor();
  assert.equal(await dialog(page).getByLabel("Reply limit").inputValue(), "4096");
});

test("the lowest token price shows a real cost, not zero", async (t) => {
  const page = await visit(t, 390, 844, () => {
    server.state.price = 1;
    server.state.model.price_per_token_stroops = 1;
  });
  await review(page);
  await dialog(page).getByText("0.0002048 USDC", { exact: true }).waitFor();
  await dialog(page).getByText(/2048 tokens at \$0\.10 \/ 1M tokens/).waitFor();
  await fits(page);
});

test("the budget stays legible on narrow desktops and small phones", async (t) => {
  const page = await visit(t);
  const budget = page.locator(".sc-deposit");
  await page.evaluate(() => document.fonts.ready);
  assert.equal(await budget.innerText(), "2 USDC budget");
  for (const width of [1191, 901, 390, 320]) {
    await page.setViewportSize({ width, height: width <= 390 ? 568 : 720 });
    await fits(page);
  }
  assert.equal(await budget.innerText(), "2 USDC");
  await budget.click();
  await dialog(page).getByLabel("Deposit in test USDC").fill("0.00025");
  await button(dialog(page), "Apply deposit").click();
  assert.equal(await budget.innerText(), "0.00025 USDC");
  await fits(page);
  await review(page);
  await dialog(page).getByText("0.0002 USDC", { exact: true }).waitFor();
  await button(dialog(page), "Lock 0.00025 USDC & send").click({ trial: true });
  assert.equal((await ledger(page)).opens, 0);
  assert.equal(server.state.challenges.length, 0);
});

test("a staged deposit and reply limit can be canceled, and the review uses whole tokens only", async (t) => {
  const page = await visit(t, 390, 844);
  await button(page, "Chat settings").tap();
  await dialog(page).getByLabel("Reply limit").fill("2049");
  assert.ok(await button(dialog(page), "Apply settings").isDisabled());
  await dialog(page).getByLabel("Reply limit").fill("128");
  await dialog(page)
    .getByText(/Up to 0.0128 USDC/)
    .waitFor();
  await button(dialog(page), "Cancel").tap();
  await review(page);
  await dialog(page).getByText("2048 tokens").waitFor();
  await button(dialog(page), "Change deposit").tap();
  await button(dialog(page), "5 USDC").tap();
  await page.keyboard.press("Escape");
  await dialog(page).getByText("2 test USDC deposit").waitFor();
  await button(dialog(page), "Back").tap();
  assert.equal((await ledger(page)).opens, 0);
  assert.equal(await input(page).inputValue(), "My first question");
  await button(page, "Chat settings").tap();
  await dialog(page).getByLabel("Reply limit").fill("128");
  await button(dialog(page), "Apply settings").tap();
  await button(page, "Review cost").tap();
  await dialog(page).getByText("128 tokens").waitFor();
  await button(dialog(page), "Change deposit").tap();
  await dialog(page).getByLabel("Deposit in test USDC").fill("0.00000001");
  assert.ok(await button(dialog(page), "Apply deposit").isDisabled());
  await dialog(page).getByLabel("Deposit in test USDC").fill("0.00025");
  await button(dialog(page), "Apply deposit").tap();
  await dialog(page).getByText("0.0002 USDC", { exact: true }).waitFor();
  await dialog(page).getByText("This deposit covers 2 of 128 tokens.").waitFor();
  assert.equal(server.state.challenges.length, 0);
  server.state.reply = "One two three four";
  await approve(page);
  await received(page);
  await page.getByText("Not enough left for another reply").waitFor();
  assert.equal(server.state.streams[0].max_new_tokens, 128);
  assert.equal(server.state.streams[0].voucher_cadence_tokens, 32);
  assert.equal(server.state.vouchers.at(-1).cumulative_tokens, 2);
  assert.equal(await button(page, "Send").count(), 0);
  assert.equal(await button(page, "Settle").count(), 1);
  await button(page, "Review top-up").tap();
  await button(dialog(page), "Cancel").tap();
  assert.equal((await ledger(page)).topUps, 0);
  await fits(page);
});

test("a failed provider sync retries the confirmed deposit without a duplicate top-up", async (t) => {
  const page = await visit(t);
  await send(page, "Open a channel");
  await received(page);
  await page.route("**/api/mpp/channel/topup", (route) => route.abort(), { times: 1 });
  await button(page, "Top up").click();
  await button(dialog(page), "Confirm top-up").click();
  await dialog(page).getByRole("alert").waitFor();
  await dialog(page).getByText("2 USDC added on Stellar").waitFor();
  assert.equal((await ledger(page)).topUps, 1);
  await page.keyboard.press("Escape");
  await input(page).fill("Draft while syncing");
  assert.ok(await button(page, "Send").isDisabled());
  await button(page.locator(".sc-chat-bar"), "Sync balance").click();
  assert.equal(await button(dialog(page), "Confirm top-up").count(), 0);
  await button(dialog(page), "Sync balance").click();
  await dialog(page).waitFor({ state: "detached" });
  assert.equal((await ledger(page)).topUps, 1);
  assert.equal(server.state.toppedUp.at(-1).new_deposit_stroops, 40000000);
  await input(page).press("Enter");
  await received(page, 2);
  assert.equal(server.state.streams[1].deposit_stroops, 40000000);
  assert.equal(server.state.challenges.length, 1);
});

test("an interrupted first reply retries on the same channel and keeps the prompt", async (t) => {
  const page = await visit(t, 390, 844);
  let interrupt = true;
  await page.route("**/api/mpp/stream", (route) => {
    if (interrupt && route.request().postDataJSON()?.channel_id != null) {
      interrupt = false;
      return route.abort();
    }
    return route.continue();
  });
  await send(page, "Try this question");
  await page.getByText("Channel open. Reply interrupted.").waitFor();
  assert.equal((await ledger(page)).opens, 1);
  assert.equal(await input(page).inputValue(), "Try this question");
  await button(page, "Retry").tap();
  await received(page);
  assert.equal((await ledger(page)).opens, 1);
  assert.equal(server.state.challenges.length, 1);
  assert.equal(server.state.streams[0].channel_id, 81);
});

test("paused settlement resumes after the last confirmed step and records the return", async (t) => {
  const page = await visit(t, 390, 844);
  await send(page, "A short answer");
  await received(page);
  await page.evaluate(async () => {
    (await import("/tests/ledger.mjs")).testLedger.failFinalizeOnce = true;
  });
  await button(page, "Settle").tap();
  await button(dialog(page), "Settle channel").tap();
  await page.getByText("2 of 4 steps confirmed").waitFor();
  await page.getByText("Settlement paused").waitFor();
  await page.getByText("Test network interruption", { exact: false }).waitFor();
  await page.reload();
  await button(page, "View settlement").tap();
  await page.getByText("2 of 4 steps confirmed").waitFor();
  await button(page, "Resume settlement").tap();
  await page.getByText("Balance returned").waitFor();
  const stats = await ledger(page);
  assert.equal(stats.closes, 1);
  assert.equal(stats.jobs, 1);
  await button(page, "Transactions").tap();
  await page.getByText("Closing voucher").waitFor();
  await fits(page);
  await button(page, "Open chats and navigation").click();
  await button(dialog(page), "Activity").click();
  await dialog(page)
    .getByText(/Settled · 1.9998 USDC returned/)
    .waitFor();
  await dialog(page).getByText("Reply 1 · 2 tokens").waitFor();
  await dialog(page).getByText("Settled the channel").click();
  await dialog(page).getByText("0.00001 XLM", { exact: true }).first().waitFor();
  await button(dialog(page), "Clear log").click();
  await button(dialog(page), "Cancel").click();
  assert.equal(await dialog(page).locator("li").count(), 5);
});

test("settlement submits a fresh job when the saved one is too old to close with", async (t) => {
  const page = await visit(t, 390, 844);
  await send(page, "A short answer");
  await received(page);
  await page.evaluate(async () => {
    (await import("/tests/ledger.mjs")).testLedger.staleJobOnce = true;
  });
  await button(page, "Settle").tap();
  await button(dialog(page), "Settle channel").tap();
  await page.getByText("Settlement paused").waitFor();
  await page.getByText("JobWindowTooShort", { exact: false }).waitFor();
  assert.equal((await ledger(page)).closes, 0);
  await page.reload();
  await button(page, "View settlement").tap();
  await button(page, "Resume settlement").tap();
  await page.getByText("Balance returned").waitFor();
  const stats = await ledger(page);
  assert.equal(stats.jobs, 2);
  assert.equal(stats.closes, 1);
});

test("receipt costs are per reply and only the latest signature can be checked", async (t) => {
  const page = await visit(t);
  await send(page, "First");
  await received(page);
  server.state.reply = "Three more tokens";
  await send(page, "Second");
  await received(page, 2);
  await input(page).fill("Unsent draft");
  await page
    .locator(".sc-answer-tools")
    .first()
    .getByRole("button", { name: "Signed vouchers" })
    .click();
  await button(dialog(page), "Reply 1").waitFor();
  await dialog(page)
    .getByText(/last one covers 0.0002 USDC/)
    .waitFor();
  await button(dialog(page), "See all 2 channel vouchers").click();
  await dialog(page).getByText("2 signatures").waitFor();
  await page.locator(".sc-receipt").first().click();
  assert.ok(await dialog(page).evaluate((node) => !node.matches(":modal")));
  await dialog(page).getByText("0.0002 USDC", { exact: true }).waitFor();
  assert.equal(await button(dialog(page), "Check signature").count(), 0);
  await page.locator(".sc-receipt").last().click();
  await dialog(page).getByText("0.0003 USDC", { exact: true }).waitFor();
  await button(dialog(page), "Check signature").click();
  await dialog(page).getByText("Signature valid").waitFor();
  await button(dialog(page), "Signed vouchers").click();
  await dialog(page)
    .getByText(/last one covers 0.0005 USDC/)
    .waitFor();
  await dialog(page)
    .getByText(/This reply cost 0.0003 USDC/)
    .waitFor();
  const hashes = button(dialog(page), "View hashes");
  assert.equal(await hashes.getAttribute("aria-expanded"), "false");
  await hashes.click();
  await button(dialog(page), "Copy response hash").waitFor();
  assert.equal(await hashes.getAttribute("aria-expanded"), "true");
  await hashes.click();
  await button(dialog(page), "Copy response hash").waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator("dialog:modal").waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await input(page).inputValue(), "Unsent draft");
  await button(page, "Open chats and navigation").click();
  await button(dialog(page), "Activity").click();
  await dialog(page).getByText("Simulation", { exact: true }).waitFor();
  assert.equal(await dialog(page).locator("li").count(), 2);
});

test("insertion keeps text on either side of the cursor, Undo restores the draft", async (t) => {
  const page = await visit(t);
  await send(page, "Earlier prompt");
  await received(page);
  await input(page).fill("First line\nLast line");
  await input(page).evaluate((text) => text.setSelectionRange(11, 11));
  await page.locator(".sc-user").hover();
  await button(page, "Edit as a new message").click();
  await button(dialog(page), "Insert in draft").click();
  assert.equal(await input(page).inputValue(), "First line\nEarlier prompt\nLast line");
  await button(page, "Undo").click();
  assert.equal(await input(page).inputValue(), "First line\nLast line");
  await button(page, "Start new chat").click();
  await button(page, "Resume chat").click();
  assert.equal(await input(page).inputValue(), "First line\nLast line");
});

test("secret removal covers repeated matches and clears ambiguous private key blocks", async (t) => {
  const page = await visit(t);
  const secret = "S" + "Z".repeat(55);
  for (const [raw, cleaned] of [
    [`Keep ${secret} or ${secret} and a@example.org`, "Keep [removed] or [removed] and [removed]"],
    ["-----BEGIN PRIVATE KEY-----\nprivate key body", ""],
    ["a recovery phrase follows below", ""],
  ]) {
    await input(page).fill(raw);
    await input(page).press("Enter");
    await dialog(page).getByText("Review sensitive text").waitFor();
    assert.ok(!(await dialog(page).innerText()).includes("private key body"));
    await button(dialog(page), cleaned ? "Remove and review" : "Clear draft").click();
    assert.equal(await input(page).inputValue(), cleaned);
  }
  assert.equal((await ledger(page)).opens, 0);
  assert.equal(server.state.challenges.length, 0);
});

test("empty drafts, affordable limits and the zero-return settlement on a small phone", async (t) => {
  const page = await visit(t, 360, 640);
  assert.ok(await button(page, "Review cost").isDisabled());
  await input(page).fill("  ");
  assert.ok(await button(page, "Review cost").isDisabled());
  await review(page, "My long first message. ".repeat(16));
  await button(dialog(page), "Show full message").click();
  await button(dialog(page), "Show less").click();
  await button(dialog(page), "Change deposit").click();
  await dialog(page).getByLabel("Deposit in test USDC").fill("0.01");
  await button(dialog(page), "Apply deposit").click();
  await dialog(page).getByText("100 tokens", { exact: true }).waitFor();
  server.state.reply = "An answer about channels. ".repeat(50);
  await approve(page);
  await received(page);
  assert.equal(await button(page, "Settle").count(), 1);
  assert.ok((await page.locator(".sc-thread").boundingBox()).height > 370);
  assert.equal(await input(page).count(), 0);
  await fits(page);
  await button(page, "Settle").tap();
  await button(dialog(page), "Settle channel").tap();
  await page.getByText("Channel settled", { exact: true }).waitFor();
  await page.getByRole("heading", { name: "0.0100 USDC paid" }).waitFor();
  await fits(page);
});

test("reload recovers the draft and exact signing sequence without opening another channel", async (t) => {
  const page = await visit(t);
  await send(page, "Remember the channel");
  await received(page);
  const before = server.state.vouchers.at(-1);
  const snapshot = await page.evaluate(() => sessionStorage.getItem("starcast.tab.v1"));
  await input(page).fill("I was writing this");
  await page.waitForFunction(
    (previous) => sessionStorage.getItem("starcast.tab.v1") !== previous,
    snapshot,
  );
  const raw = await page.evaluate(() => JSON.stringify(sessionStorage));
  assert.doesNotMatch(raw, /I was writing this|Remember the channel|Test answer/);
  await page.reload();
  await input(page).waitFor();
  assert.equal(await input(page).inputValue(), "I was writing this");
  assert.equal((await ledger(page)).opens, 1);
  assert.equal(server.state.streams.length, 1);
  await input(page).press("Enter");
  await received(page, 2);
  assert.equal(server.state.vouchers.at(-1).voucher_seq, before.voucher_seq + 1);
  assert.equal(server.state.streams.at(-1).expected_prior_channel_tokens, before.cumulative_tokens);
  assert.equal(server.state.challenges.length, 1);
  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
});

for (const when of ["before", "in the middle of"])
  test(`a chat that a crash took back to ${when} a reply goes on after it`, async (t) => {
    const page = await visit(t);
    const save = () => page.evaluate(() => sessionStorage.getItem("starcast.tab.v1"));
    await send(page, "Remember the channel");
    await received(page);
    await input(page).fill("Forgotten");
    await page.waitForTimeout(500);
    let older = await save();
    Object.assign(server.state, { cadence: 1, delay: 100, reply: "One two three four five" });
    await input(page).press("Enter");
    if (when !== "before") {
      await page.getByText("One two").waitFor();
      older = await save();
    }
    await received(page, 2);
    await page.waitForTimeout(500);
    const last = server.state.vouchers.at(-1);
    // The browser never wrote the rest of that reply to its disk.
    const url = page.url();
    await page.goto(`${server.origin}/starcast/polyfills.js`);
    await page.evaluate((chats) => sessionStorage.setItem("starcast.tab.v1", chats), older);
    await page.goto(url);
    await received(page, 2);
    await input(page).fill("Again");
    await input(page).press("Enter");
    await received(page, 3);
    const [first] = server.state.vouchers.slice(-6);
    assert.equal(first.voucher_seq, last.voucher_seq + 1);
    assert.equal(server.state.streams.at(-1).expected_prior_channel_tokens, last.cumulative_tokens);
    await button(page, "Settle").click();
    await button(dialog(page), "Settle channel").click();
    await page.getByText("Balance returned", { exact: true }).waitFor();
  });

async function openDataSettings(page) {
  await button(page, "Who can read this?").click();
  await button(page, "Data settings").click();
}

test("local history is optional, excludes detected secrets and can be erased", async (t) => {
  const page = await visit(t);
  const preference = page.getByRole("switch", { name: "Save history on this device" });
  await openDataSettings(page);
  assert.equal(await preference.getAttribute("aria-checked"), "false");
  await preference.click();
  await page.locator('[role="switch"][aria-checked="true"]').waitFor();
  await button(dialog(page), "Got it").click();
  await button(page, "Back to chat").click();
  await input(page).fill("Persist my notes");
  await page.keyboard.press("Control+Shift+o");
  await input(page).fill("S" + "A".repeat(55));
  await page.getByText(/Possible sensitive data/).waitFor();
  const next = await page.context().newPage();
  next.setDefaultTimeout(4500);
  try {
    await next.goto(page.url());
    await button(next, "Open chats").click();
    await dialog(next).getByText("Persist my notes").waitFor();
    assert.equal(await dialog(next).getByText("Private conversation").count(), 0);
    await button(dialog(next), "Close panel").click();
    await openDataSettings(next);
    await next.getByRole("switch").click();
    await button(next, "Erase and turn off").click();
    await next.locator('[role="switch"][aria-checked="false"]').waitFor();
    await openDataSettings(page);
    await page.locator('[role="switch"][aria-checked="false"]').waitFor();
    await button(dialog(page), "Got it").click();
    await button(page, "Back to chat").click();
    await next.reload();
    await button(next, "Open chats").click();
    await dialog(next).getByText("Kept in this tab").waitFor();
    const clean = await page.context().newPage();
    await clean.goto(page.url());
    await button(clean, "Open chats").click();
    await dialog(clean).getByText("Kept in this tab").waitFor();
    assert.equal(await dialog(clean).getByText("Persist my notes").count(), 0);
    await clean.close();
  } finally {
    await next.close();
  }
  await page.reload();
  await input(page).waitFor();
  assert.equal(await input(page).inputValue(), "");
});

test("regeneration and continuation preview costs and preserve drafts and signed history", async (t) => {
  const page = await visit(t);
  server.state.reply = "First reply";
  await send(page, "Where is the channel?");
  await received(page);
  await input(page).fill("Still composing");
  await button(page, "Regenerate").click();
  await dialog(page).getByText("0.2048 USDC").waitFor();
  assert.equal(server.state.streams.length, 1);
  server.state.reply = "New version";
  await button(dialog(page), "Regenerate reply").click();
  await received(page, 2);
  assert.equal(server.state.streams[1].messages.filter((m) => m.role !== "system").length, 1);
  assert.equal(await input(page).inputValue(), "Still composing");
  await button(page, "Continue response").click();
  await button(dialog(page), "Continue reply").click();
  await received(page, 3);
  const continuedConvo = server.state.streams[2].messages.filter((m) => m.role !== "system");
  assert.equal(continuedConvo.length, 3);
  assert.equal(continuedConvo[1].content, "New version");
  assert.equal(server.state.streams[2].expected_prior_channel_tokens, 4);
  await page.getByText("New version of reply 1").waitFor();
  await page.getByText("Continued from reply 2").waitFor();
  assert.equal(await page.locator(".sc-user-bubble").count(), 1);
  assert.equal(await page.locator(".sc-receipt").count(), 3);
  assert.equal(await input(page).inputValue(), "Still composing");
  assert.equal((await ledger(page)).opens, 1);
});

test("branching copies only the selected context and requires a separate deposit", async (t) => {
  const page = await visit(t, 390, 844);
  await send(page, "First message");
  await received(page);
  await send(page, "Second question");
  await received(page, 2);
  await button(page, "Reply actions").first().tap();
  await button(dialog(page), "Branch from here").tap();
  await page.getByText(/Branched from/).waitFor();
  assert.equal((await ledger(page)).opens, 1);
  await review(page, "My branch");
  await dialog(page)
    .getByText(/separate channel/)
    .waitFor();
  await approve(page);
  await received(page);
  const request = server.state.streams.at(-1);
  const branchConvo = request.messages.filter((m) => m.role !== "system");
  assert.equal(branchConvo.length, 3);
  assert.equal(branchConvo[0].content, "First message");
  assert.equal(branchConvo[2].content, "My branch");
  assert.equal(request.expected_prior_channel_tokens, 0);
  assert.equal((await ledger(page)).opens, 2);
  await fits(page);
});

test("keyboard commands filter actions, open reviews and never spend on selection", async (t) => {
  const page = await visit(t);
  await send(page, "Give me a short introduction.");
  await received(page);
  await page.keyboard.press("Control+Shift+k");
  const picker = page.getByRole("combobox", { name: "Find an action" });
  const start = await picker.boundingBox();
  await picker.fill("review");
  assert.equal((await picker.boundingBox()).y, start.y);
  await picker.press("ArrowDown");
  await page.getByRole("option", { selected: true, name: "Review settlement" }).waitFor();
  await picker.press("Enter");
  await button(dialog(page), "Settle channel").waitFor();
  await page.goBack();
  await dialog(page).waitFor({ state: "hidden" });
  await input(page).waitFor();
  assert.equal(server.state.streams.length, 1);
  assert.equal(server.state.challenges.length, 1);
  await page.keyboard.press("Control+k");
  const sidebar = page.locator(".sc-sidebar");
  assert.ok(await sidebar.getByRole("searchbox").evaluate((el) => document.activeElement === el));
  await button(page, "Collapse sidebar").click();
  await sidebar.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+Shift+k");
  await picker.fill("pin sidebar");
  await picker.press("Enter");
  await dialog(page).waitFor({ state: "hidden" });
  await sidebar.waitFor();
  await page.keyboard.press("Control+Shift+k");
  await picker.fill("Search chats");
  await picker.press("Enter");
  await dialog(page).waitFor({ state: "hidden" });
  await sidebar.locator("input[type=search]:focus").waitFor();
  assert.equal(await page.getByRole("searchbox").count(), 1);
  await button(page, "Collapse sidebar").click();
  await sidebar.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+k");
  await button(dialog(page), "Pin sidebar").click();
  await sidebar.waitFor();
  await page.setViewportSize({ width: 1081, height: 715 });
  await fits(page);
  await page.locator(".sc-receipt").click();
  assert.ok(await dialog(page).evaluate((el) => el.matches(":modal")));
  assert.ok(await sidebar.isVisible());
  await fits(page);
  await button(dialog(page), "Close panel").click();
  await button(page, "Collapse sidebar").click();
  await sidebar.waitFor({ state: "hidden" });
});

test("mobile search jumps to the matching answer and Back returns to the same results", async (t) => {
  const page = await visit(t, 360, 640);
  server.state.reply =
    "Read the **exact phrase** about vouchers.\n\n" + "More details here.\n\n".repeat(35);
  await send(page, "How does the channel work?");
  await received(page);
  await button(page, "Jump to latest").click();
  await page.waitForFunction(() => document.querySelector(".sc-thread").scrollTop > 120);
  await page.keyboard.press("Control+k");
  await dialog(page).getByLabel("Search chats").fill("exact phrase");
  await dialog(page).getByText("In a reply").waitFor();
  await dialog(page).getByText("Reply 1", { exact: true }).waitFor();
  assert.doesNotMatch(await dialog(page).locator(".sc-excerpt").innerText(), /\*\*/);
  await dialog(page).locator(".sc-excerpt mark").click();
  await page.getByText("Search results").waitFor();
  await page.waitForFunction(() => document.querySelector(".sc-thread").scrollTop < 40);
  assert.ok(
    await page.evaluate(
      () => CSS.highlights?.has("starcast-match") || !!document.querySelector(".sc-match-block"),
    ),
  );
  await fits(page);
  await page.goBack();
  await dialog(page).locator(".sc-excerpt mark").waitFor();
  assert.equal(await dialog(page).getByLabel("Search chats").inputValue(), "exact phrase");
  await page.goBack();
  await dialog(page).waitFor({ state: "hidden" });
  await page.locator(".sc-thread").evaluate((el) => {
    el.scrollTop = 138;
  });
  await page.waitForFunction(
    () => Math.abs(document.querySelector(".sc-thread").scrollTop - 138) < 2,
  );
  await button(page, "Open chats and navigation").click();
  await button(dialog(page), "Orbit menu").click();
  await button(dialog(page), "Benchmarks").click();
  await button(dialog(page), "See benchmarks").click();
  await button(page, "Chat").waitFor();
  await page.goBack();
  await page.waitForFunction(
    () => Math.abs(document.querySelector(".sc-thread")?.scrollTop - 138) < 2,
  );
  await fits(page);
});

test("Soroban code keeps literal markup, toggles wrapping and copies every line", async (t) => {
  const page = await visit(t, 320, 568);
  const source = [
    "fn set_name() {",
    "  let tag = \"<img src='https://example.invalid/icon'>\";",
    ...Array.from({ length: 18 }, (_, i) => "  // line " + i),
    "}",
  ].join("\n");
  server.state.reply = "```rust\n" + source + "\n```";
  await send(page, "Show me the Rust.");
  await received(page);
  const pre = page.locator(".sc-code pre");
  await pre.locator(".hljs-keyword").first().waitFor();
  assert.ok(await page.locator(".sc-thread").evaluate((el) => el.scrollTop < 5));
  assert.equal(await pre.textContent(), source);
  await page.keyboard.press("Control+k");
  await dialog(page).getByLabel("Search chats").fill("line 17");
  await dialog(page).locator(".sc-excerpt mark").tap();
  await page.waitForFunction(() => {
    const line = [...document.querySelectorAll(".hljs-comment")].find(
      (el) => el.textContent === "// line 17",
    );
    const rect = line?.getBoundingClientRect();
    if (!rect) return false;
    return [line.closest("pre"), line.closest(".sc-thread")].every((el) => {
      const box = el.getBoundingClientRect();
      return rect.top >= box.top && rect.bottom <= box.bottom;
    });
  });
  await button(page, "Dismiss search").tap();
  assert.equal(await pre.locator("img").count(), 0);
  assert.equal(await button(page, "Wrap lines").getAttribute("aria-pressed"), "true");
  assert.ok(await pre.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await button(page, "Wrap lines").click();
  assert.ok(await pre.evaluate((el) => el.scrollWidth > el.clientWidth));
  await button(page, "Wrap lines").click();
  assert.ok(await pre.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await button(page, "Show all 21 lines").click();
  assert.ok(await pre.evaluate((el) => el.scrollHeight <= el.clientHeight + 1));
  await fits(page);
  if (engine === chromium) {
    await button(page, "Copy code").click();
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), source);
  }
});

test("a duplicated tab cannot reuse an open channel or a voucher sequence", async (t) => {
  const page = await visit(t);
  await send(page, "Keep this channel in its original tab.");
  await received(page);
  const copied = await page.evaluate(() => Object.entries(sessionStorage));
  const duplicate = await page.context().newPage();
  duplicate.setDefaultTimeout(4500);
  try {
    await duplicate.addInitScript((entries) => {
      for (const [key, value] of entries) sessionStorage.setItem(key, value);
    }, copied);
    await duplicate.goto(page.url());
    await duplicate.getByText(/copy of another tab/).waitFor();
    await input(duplicate).waitFor();
    assert.equal(await duplicate.locator(".sc-channel-key").count(), 0);
    assert.equal(server.state.streams.length, 1);
    await input(duplicate).fill("Separate chat");
    await input(duplicate).press("Enter");
    await dialog(duplicate).getByText("Review cost").waitFor();
    assert.equal(server.state.challenges.length, 1);
    await send(page, "Continue.");
    await received(page, 2);
    assert.equal((await ledger(page)).opens, 1);
  } finally {
    await duplicate.close();
  }
});

test("recovery checks wallet identity and pauses when ledger details no longer match", async (t) => {
  const page = await visit(t, 390, 844);
  await send(page, "Check my channel.");
  await received(page);
  const original = await page.evaluate(() => {
    const original = sessionStorage.getItem("test-ledger");
    const altered = JSON.parse(original);
    altered.channels[0][1].depositStroops.big = "30000000";
    sessionStorage.setItem("test-ledger", JSON.stringify(altered));
    return original;
  });
  await page.reload();
  await button(page, "Check again").waitFor();
  assert.equal(await input(page).count(), 0);
  await button(page, "Check again").tap();
  await page.getByText(/Payments are paused/).waitFor();
  await fits(page);
  await page.evaluate((original) => {
    sessionStorage.setItem("test-ledger", original);
    localStorage.removeItem("bitsoroban_testnet_session_secret_v1");
  }, original);
  await page.reload();
  await dialog(page).getByText("Recovery paused").waitFor();
  await dialog(page)
    .getByText(/different wallet/)
    .waitFor();
  assert.equal(server.state.challenges.length, 1);
  assert.equal(server.state.streams.length, 1);
  assert.equal((await ledger(page)).closes, 0);
  await fits(page);
});

test("unavailable storage keeps a usable in-memory composer and explains the limit", async (t) => {
  const page = await visit(t, 360, 640);
  await page.addInitScript(() => {
    Object.defineProperty(window, "indexedDB", {
      get() {
        throw new Error("Disabled");
      },
    });
  });
  await page.reload();
  await page.getByText(/Tab recovery unavailable/).waitFor();
  await button(page, "Dismiss").click();
  await input(page).fill("In memory only");
  await openDataSettings(page);
  await dialog(page)
    .getByText(/Storage unavailable/)
    .waitFor();
  assert.equal(await dialog(page).getByRole("switch").count(), 0);
  await button(dialog(page), "Got it").click();
  await button(page, "Back to chat").click();
  assert.equal(await input(page).inputValue(), "In memory only");
  await fits(page);
});

test("Orbit carries the active icon and the live ribbon resolves into the same receipt", async (t) => {
  const page = await visit(t, 390, 844);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const orbit = page.getByRole("navigation", { name: "Explore Starcast" });
  await button(orbit, "Models & pricing").tap();
  await page.locator(".sc-flight:popover-open").waitFor();
  await page.locator(".sc-flight:popover-open").waitFor({ state: "hidden" });
  assert.equal(await dialog(page).count(), 0);
  await button(orbit, "Chat").tap();
  server.state.reply = "Tokens arrive in order as the response builds. ".repeat(7);
  server.state.delay = 27;
  await input(page).fill("Stream a paragraph.");
  await input(page).press("Enter");
  await waitForSheetMotion(page);
  await approve(page);
  await page.locator(".sc-token-count .sc-ribbon").waitFor();
  await page.locator(".sc-word").first().waitFor();
  await page.evaluate(() => {
    window.liveMeter = document.querySelector(".sc-token-count .sc-ribbon");
  });
  await page.waitForFunction(
    () => document.querySelector(".sc-token-count .sc-ribbon path").getAnimations().length > 0,
  );
  await received(page);
  assert.ok(
    await page.evaluate(
      () => window.liveMeter === document.querySelector(".sc-receipt .sc-ribbon"),
    ),
  );
  assert.equal(await page.locator(".sc-word").count(), 0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await button(page, "Start new chat").tap();
  await button(orbit, "Models & pricing").tap();
  await page.getByRole("heading", { name: "Pick a model" }).waitFor();
  assert.equal(await page.locator(".sc-flight:popover-open").count(), 0);
  await fits(page);
});

test("saved conversations carry text into a fresh tab only after settlement", async (t) => {
  const page = await visit(t);
  await openDataSettings(page);
  await dialog(page).getByRole("switch").click();
  await page.locator('[role="switch"][aria-checked="true"]').waitFor();
  await button(dialog(page), "Got it").click();
  await button(page, "Back to chat").click();
  await send(page, "Explain Stellar settlement.");
  await received(page);
  const before = await page.context().newPage();
  before.setDefaultTimeout(4800);
  await before.goto(page.url());
  await button(before, "Open chats").click();
  await dialog(before).getByText("Local history on").waitFor();
  assert.equal(await dialog(before).getByText("Explain Stellar settlement.").count(), 0);
  await before.close();

  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  const after = await page.context().newPage();
  after.setDefaultTimeout(4800);
  await after.goto(page.url());
  await button(after, "Open chats").click();
  await dialog(after).getByText("Explain Stellar settlement.").click();
  await after.getByRole("log").getByText("Saved conversation").waitFor();
  await after.locator(".sc-context .sc-prose").getByText("Test answer").waitFor();
  assert.equal(await after.locator(".sc-receipt").count(), 0);
  assert.equal((await ledger(after)).opens, 0);
  await review(after, "Explain it again.");
  await dialog(after)
    .getByText(/separate channel/)
    .waitFor();
  assert.equal(server.state.challenges.length, 1);
  assert.equal(server.state.streams.length, 1);
  await after.close();
  await button(page.locator(".sc-header"), "Activity").click();
  await button(dialog(page), "Clear log").click();
  await button(dialog(page), "Confirm clear").click();
  await dialog(page).getByText("No activity yet").waitFor();
  await button(dialog(page), "Close panel").click();
  await page.reload();
  await page.locator(".sc-receipt").waitFor();
  await button(page.locator(".sc-sidebar"), "Activity").click();
  await dialog(page).getByText("No activity yet").waitFor();
});

test("connection previews do not apply to the current chat or save without confirmation", async (t) => {
  const page = await visit(t);
  await send(page, "Keep the original connection");
  await received(page);
  await button(page, "Stellar Testnet").click();
  await button(dialog(page), "Preview defaults").click();
  await button(dialog(page), "Cancel").click();
  await button(page, "Stellar Testnet").click();
  const provider = dialog(page).getByLabel("Provider for new chats");
  assert.equal(await provider.inputValue(), server.origin);
  await provider.fill(server.origin + "/different");
  await button(dialog(page), "Check saved connections").click();
  assert.equal(await provider.inputValue(), server.origin + "/different");
  await button(dialog(page), "Save and check").click();
  await dialog(page)
    .getByText(/Saved. Some connections/)
    .waitFor();
  await button(dialog(page), "Done").click();
  await send(page, "Still connected");
  await received(page, 2);
  assert.equal(server.state.challenges.length, 1);
  await button(page, "Start new chat").click();
  await page.getByText("Provider unavailable").waitFor();
});

test("model picker dropdown detects slot mismatch, recovers in one click, and supports per-model endpoints", async (t) => {
  const page = await visit(t, 1440, 900);
  await page.locator(".sc-model-trigger").getByText("Qwen3 30B").waitFor();

  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.waitFor();
  assert.equal(await dialog(page).count(), 0);
  const slot3Item = menu.getByRole("menuitemradio", { name: /Qwen3 30B-A3B/ });
  const slot4Item = menu.getByRole("menuitemradio", { name: /Qwen3 14B Abliterated/ });
  assert.equal(await slot3Item.getAttribute("aria-checked"), "true");
  assert.equal(await slot4Item.getAttribute("aria-checked"), "false");

  await slot4Item.click();
  await menu.waitFor({ state: "hidden" });
  await input(page).fill("Keep draft across slot recovery.");
  await page.getByRole("alert").getByText("This provider offers Qwen3 30B").waitFor();
  assert.equal(await button(page, "Review cost").isDisabled(), true);

  await button(page.getByRole("alert"), "Use Qwen3 30B").click();
  await page.getByTitle(/0\.0001 USDC \/ token/).waitFor();
  assert.equal(await input(page).inputValue(), "Keep draft across slot recovery.");
  assert.equal(await button(page, "Review cost").isDisabled(), false);

  await page.locator(".sc-model-trigger").click();
  await menu.getByRole("menuitem", { name: /Model details & endpoints/ }).click();
  await dialog(page).getByRole("radio", { name: /Qwen3 14B Abliterated/ }).click();
  await button(dialog(page), "Edit URL").click();
  await dialog(page)
    .getByLabel("Provider URL for Qwen3 14B Abliterated")
    .fill(server.origin + "/slot4");
  await button(dialog(page), "Save URL").click();
  await dialog(page).getByText("Matches its Stellar registration").waitFor();
  await dialog(page).getByText("Custom URL").waitFor();
  await button(dialog(page), "Done").click();

  await page.locator(".sc-model-trigger").getByText("Qwen3 14B").waitFor();
  await page.getByTitle(/0\.00015 USDC \/ token/).waitFor();
  await button(page, "Review cost").click();
  await dialog(page).getByText("Qwen3 14B Abliterated", { exact: true }).waitFor();
  await approve(page);
  await received(page);

  await page.locator(".sc-assistant").getByText("Qwen3 14B Abliterated").waitFor();
  await page.locator(".sc-receipt").click();
  await dialog(page).getByText("Qwen3 14B", { exact: true }).waitFor();
  assert.equal(await dialog(page).locator("[data-layer]").count(), 40);
  await button(dialog(page), "Close panel").click();

  await button(page, "Chat settings").click();
  await dialog(page).getByRole("button", { name: /Dispute test/ }).click();
  await dialog(page).getByRole("button", { name: "Mismatch on next reply" }).click();
  await dialog(page).getByLabel("Layer (0–39)").waitFor();
  await dialog(page).getByLabel("Row (0–5119)").waitFor();
  await fits(page);
});

test("auto-aligns to live Slot 4 on fresh load and runs a 40-layer dispute cleanly", async (t) => {
  server.reset();
  server.state.model = { ...SLOT_4_MODEL };
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === server.origin ? route.continue() : route.abort();
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(server.origin + "/?worker=" + encodeURIComponent(server.origin));
  await input(page).waitFor();
  await page.locator(".sc-model-trigger").getByText("Qwen3 14B").waitFor();
  await page.getByTitle(/0\.0001 USDC \/ token/).waitFor();
  await page.locator(".sc-model-trigger").tap();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.waitFor();
  await fits(page);
  await page.locator(".sc-model-trigger").tap();
  await menu.waitFor({ state: "hidden" });

  await button(page, "Chat settings").tap();
  await dialog(page).getByRole("button", { name: /Dispute test/ }).tap();
  await button(dialog(page), "Mismatch on next reply").tap();
  await dialog(page).getByLabel("Layer (0–39)").fill("35");
  await dialog(page).getByLabel("Row (0–5119)").fill("4200");
  await button(dialog(page), "Apply settings").tap();
  await send(page, "Verify Slot 4 dispute");
  await received(page);
  await page.getByText(/Test mismatch at layer 35, row 4200/).waitFor();
  await button(page, "Dispute").tap();
  await button(dialog(page), "Prove mismatch").tap();
  await page.getByText("Full deposit returned", { exact: true }).waitFor();
  await page.getByText("Qwen3 14B Abliterated", { exact: true }).waitFor();
  assert.equal(await page.locator("[data-layer]").count(), 40);
  await fits(page);
});

test("switching models mid-channel offers New chat and Branch thread without mutating the open channel", async (t) => {
  const page = await visit(t, 1440, 900);
  await send(page, "First turn on Slot 3");
  await received(page);

  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.waitFor();
  await menu.getByRole("menuitem", { name: /Model details & endpoints/ }).click();
  await dialog(page).getByRole("radio", { name: /Qwen3 14B Abliterated/ }).click();
  await button(dialog(page), "Edit URL").click();
  await dialog(page)
    .getByLabel("Provider URL for Qwen3 14B Abliterated")
    .fill(server.origin + "/slot4");
  await button(dialog(page), "Save URL").click();
  await dialog(page).getByText("Matches its Stellar registration").waitFor();
  await button(dialog(page), "Close panel").click();

  await page.locator(".sc-model-trigger").click();
  await menu.waitFor();
  await menu.getByRole("menuitemradio", { name: /Qwen3 14B Abliterated/ }).click();
  await menu.getByRole("region", { name: "Switch model for new chat" }).waitFor();
  assert.equal(
    await menu.getByRole("menuitemradio", { name: /Qwen3 30B-A3B/ }).getAttribute("aria-checked"),
    "true",
  );

  await button(menu, "Branch thread").click();
  await page.getByText(/Branched from/).waitFor();
  await page.locator(".sc-context .sc-assistant").getByText("Qwen3 30B-A3B").waitFor();
  await page.locator(".sc-model-trigger").getByText("Qwen3 14B").waitFor();

  await review(page, "Second turn on Slot 4");
  await dialog(page).getByText("Qwen3 14B Abliterated", { exact: true }).waitFor();
  await approve(page);
  await received(page);
  await page.locator("article[aria-label='Turn 1'] .sc-assistant").getByText("Qwen3 14B Abliterated").waitFor();

  const history = page.getByRole("complementary", { name: "Conversation history" });
  await history.getByText("Qwen3 30B", { exact: true }).waitFor();
  await history.getByText("Qwen3 14B", { exact: true }).waitFor();
  await fits(page);
});

test("Tier B Bedrock relay discovers /v1/models, switches models, disables OPML dispute, and settles 0-layer receipts", async (t) => {
  const page = await visitUrl(
    t,
    "/?worker=" + encodeURIComponent(server.origin + "/bedrock"),
  );
  const msgBox = page.getByRole("textbox", { name: /^Message / });
  await page.locator(".sc-model-trigger").getByText("Relay", { exact: true }).waitFor();

  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.waitFor();
  await menu.getByRole("menuitemradio", { name: /Claude Sonnet 4\.6/ }).waitFor();
  const deepseekItem = menu.getByRole("menuitemradio", { name: /DeepSeek R1/ });
  await deepseekItem.click();
  await menu.waitFor({ state: "hidden" });
  await page.getByTitle(/0\.00012 USDC \/ token/).waitFor();

  await button(page, "Chat settings").click();
  await dialog(page).getByRole("button", { name: /Dispute test/ }).click();
  await dialog(page).getByText(/Replies from this relay can’t be disputed/).waitFor();
  assert.equal(await button(dialog(page), "Mismatch on next reply").isDisabled(), true);
  await button(dialog(page), "Cancel").click();

  await msgBox.fill("Explain Bedrock Tier B relay");
  await button(page, "Review cost").click();
  await dialog(page).getByText(/This relay’s receipts record hashes of your prompt and the reply/).waitFor();
  await approve(page);
  await received(page);

  assert.equal(server.state.challenges[0].model, "deepseek-r1");
  assert.equal(server.state.streams[0].model, "deepseek-r1");

  await page.locator(".sc-receipt").click();
  await dialog(page).getByText(/They leave out the model’s calculation/).waitFor();
  assert.equal(await dialog(page).locator("[data-layer]").count(), 0);
  await button(dialog(page), "Close panel").click();

  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  await page.getByText("Can’t be disputed", { exact: true }).waitFor();
  await fits(page);
});

test("URL query-param overrides are validated, never persisted on model switch, and require explicit deposit confirmation", async (t) => {
  const customContract = "CBBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEE5XW";
  const page = await visitUrl(
    t,
    "/?worker=" +
      encodeURIComponent(server.origin) +
      "&channel=" +
      customContract +
      "&judge=INVALID_CONTRACT",
  );
  await page.getByTitle(/0\.0001 USDC \/ token/).waitFor();

  // Switching models persists only the slot patch, never the URL query-param overrides.
  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.getByRole("menuitemradio", { name: /Qwen3 14B Abliterated/ }).click();
  await page.locator(".sc-model-trigger").click();
  await menu.getByRole("menuitemradio", { name: /Qwen3 30B-A3B/ }).click();

  const storedConfig = await page.evaluate(() =>
    localStorage.getItem("bitsoroban_contract_config_v1") || "",
  );
  assert.ok(!storedConfig.includes(customContract), "URL channel override must not persist");
  assert.ok(!storedConfig.includes(server.origin), "URL worker override must not persist");

  await input(page).fill("Verify custom override gate");
  await button(page, "Review cost").click();
  await dialog(page).getByText("Custom endpoint or contract override active.").waitFor();
  const lockBtn = dialog(page).getByRole("button", { name: /^Lock .* USDC & send$/ });
  assert.equal(await lockBtn.isDisabled(), true);

  await dialog(page)
    .getByLabel("I trust this custom provider and contract configuration")
    .check();
  assert.equal(await lockBtn.isDisabled(), false);
  await button(dialog(page), "Edit message").click();
});

test("browser keypairs are encrypted at rest with zero plaintext S... secrets in Web Storage", async (t) => {
  const page = await visit(t, 1440, 900);
  await send(page, "Check encrypted browser key storage");
  await received(page);

  const storageDump = await page.evaluate(() => ({
    sessionKey: localStorage.getItem("bitsoroban_testnet_session_secret_v1"),
    providerKey: localStorage.getItem("bitsoroban_testnet_provider_demo_secret_v1"),
    allLocal: Object.values(localStorage),
    allSession: Object.values(sessionStorage),
  }));
  assert.ok(
    storageDump.sessionKey?.startsWith("enc.v1."),
    `Expected encrypted session key, got ${storageDump.sessionKey}`,
  );
  assert.ok(
    storageDump.providerKey?.startsWith("enc.v1."),
    `Expected encrypted provider key, got ${storageDump.providerKey}`,
  );
  const rawSecretRe = /S[A-Z2-7]{55}/;
  for (const val of [...storageDump.allLocal, ...storageDump.allSession]) {
    assert.ok(!rawSecretRe.test(val), "Found plaintext Stellar S... secret in Web Storage");
  }
});

test("Turn-2 failure preserves Turn-1 settlement, emits prior_voucher on Turn 2, and disputes use POST /api/mpp/dispute-bundle", async (t) => {
  const page = await visit(t, 1440, 900);
  await send(page, "First honest reply");
  await received(page);
  const firstFinalVoucher = server.state.vouchers.at(-1);

  // Turn 2 triggers wrongHash -> the final payment is not signed, but prior_voucher was sent and Turn 1 stays settleable!
  server.state.wrongHash = true;
  await send(page, "Second failing reply");
  await page.getByText(/The final payment wasn’t signed/).waitFor();
  assert.ok(server.state.streams[1].prior_voucher, "Turn 2 must include prior_voucher");
  assert.equal(
    server.state.streams[1].prior_voucher.voucher_seq,
    firstFinalVoucher.voucher_seq,
  );
  assert.equal(
    server.state.streams[1].prior_voucher.cumulative_tokens,
    firstFinalVoucher.cumulative_tokens,
  );
  assert.equal(await button(page, "Settle").isDisabled(), false);

  await button(page, "Settle").click();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();

  // Start a new chat and verify OPML dispute fetches bundle via POST /api/mpp/dispute-bundle.
  server.state.wrongHash = false;
  await button(page, "New chat").click();
  await button(page, "Chat settings").click();
  await dialog(page).getByRole("button", { name: /Dispute test/ }).click();
  await button(dialog(page), "Mismatch on next reply").click();
  await button(dialog(page), "Apply settings").click();
  await send(page, "Verify POST dispute bundle");
  await received(page);
  await button(page, "Dispute").click();
  await button(dialog(page), "Prove mismatch").click();
  await page.getByText("Full deposit returned", { exact: true }).waitFor();
  assert.equal(server.state.disputeBundleRequests.length, 1);
  assert.equal(server.state.disputeBundleRequests[0].method, "POST");
  assert.equal(server.state.disputeBundleRequests[0].path, "/api/mpp/dispute-bundle");
});

test("zero-receipt channel can recover funds via emergency refund", async (t) => {
  const page = await visit(t, 1440, 900);
  server.state.wrongHash = true;
  await send(page, "Corrupted first turn");
  await page.getByText(/The final payment wasn’t signed/).waitFor();
  assert.equal(await button(page, "Settle").isDisabled(), true);

  await button(page, "Refund options").click();
  await button(dialog(page), "Claim emergency refund").click();
  await page.getByText(/This channel expired and was refunded/).waitFor();
  await page.getByText("Refunded", { exact: true }).waitFor();
  await button(page, "Skip to chat").press("Enter");
  assert.ok(await page.getByRole("log").evaluate((el) => el === document.activeElement));
  await button(page, "Start new chat").click();
  await input(page).waitFor();
  assert.equal(await button(page, "Resume chat").count(), 0);
  await button(page, "Open chats").click();
  await dialog(page).getByText(/Refunded/).waitFor();
});

test("top_up sends client_ed25519_pk_hex and clears syncPending cleanly on HTTP 404", async (t) => {
  const page = await visit(t, 1440, 900);
  await send(page, "Initial turn before top-up");
  await received(page);

  server.state.topUpNotFound = true;
  await button(page, "Top up").click();
  await button(dialog(page), "Confirm top-up").click();
  await dialog(page).waitFor({ state: "hidden" });

  assert.equal(server.state.toppedUp.length, 1);
  assert.match(server.state.toppedUp[0].client_ed25519_pk_hex, /^[a-f0-9]{64}$/i);
  assert.equal(await page.getByText("Sync pending").count(), 0);

  await send(page, "Follow-up after 404 top-up sync");
  await received(page, 2);
});

test("model dropdown opens while desktop inline inspector is open, leading-dot deposits parse, and context_length_exceeded shows recovery", async (t) => {
  const page = await visit(t, 1440, 900);

  // Leading-dot deposit (.5) parses cleanly to 0.5 USDC.
  await button(page, "2 USDC budget").click();
  await dialog(page).getByLabel("Deposit in test USDC").fill(".5");
  await dialog(page).getByText("0.5 USDC", { exact: true }).waitFor();
  await button(dialog(page), "Apply deposit").click();
  await button(page, "0.5 USDC budget").waitFor();

  await send(page, "Open receipt inspector then model dropdown");
  await received(page);

  // Open desktop inline Receipt panel, then click ModelDropdown trigger.
  await page.locator(".sc-receipt").click();
  await dialog(page).getByText("Reply receipt").waitFor();
  await page.locator(".sc-model-trigger").click();
  const menu = page.getByRole("menu", { name: "Choose model" });
  await menu.waitFor();
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await button(dialog(page), "Close panel").click();

  // Context length exceeded shows actionable recovery banner.
  server.state.contextExceeded = true;
  await send(page, "Prompt exceeding context window");
  await page.getByText("Context limit exceeded").waitFor();
  await button(page.getByRole("alert"), "Branch thread").waitFor();
  await button(page.getByRole("alert"), "New chat").click();
  await input(page).waitFor();
});

test("v2 184-byte BTSR_MPP_VOUCH_2 preimage and STARCAST_RESP_V2 hash match exact contract & CLI protocol vectors", async () => {
  const mpp = await server.loadModule("/src/lib/mpp.ts");
  const strkey = await server.loadModule("/src/lib/strkey.ts");

  const passphrase = "Test SDF Network ; September 2015";
  const contractId = "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH";
  assert.equal(
    mpp.getNetworkIdHex(passphrase),
    "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472",
  );
  assert.equal(
    Buffer.from(strkey.decodeContractIdBytes(contractId)).toString("hex"),
    "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77",
  );

  const preimage = mpp.buildVoucherPreimageV2({
    networkPassphrase: passphrase,
    channelContractId: contractId,
    channelId: 7n,
    voucherSeq: 42n,
    cumulativeTokens: 128n,
    cumulativeAmountStroops: 25600000n,
    traceRootHex: "aa".repeat(32),
    responseHashHex: "55".repeat(32),
  });
  assert.equal(preimage.length, 184);
  const expected184Hex =
    "425453525f4d50505f564f5543485f32" +
    "cee0302d59844d32bdca915c8203dd44b33fbb7edc19051ea37abedf28ecd472" +
    "a7809101bc78cf174cc9905fe27ffeb0bd61fc3f19a0a0d34a9720550b1b5b77" +
    "0000000000000007" +
    "000000000000002a" +
    "0000000000000080" +
    "0000000000000000000000000186a000" +
    "aa".repeat(32) +
    "55".repeat(32);
  assert.equal(Buffer.from(preimage).toString("hex"), expected184Hex);

  // STARCAST_RESP_V2: plain text preserves legacy SHA-256; tool calls use length-prefixed framing.
  assert.equal(
    await mpp.computeResponseHashV2("plain answer", []),
    createHash("sha256").update("plain answer", "utf8").digest("hex"),
  );
  const toolCalls = [
    {
      id: "call_1",
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"Zurich"}' },
    },
  ];
  const expectedRespHash = (() => {
    const h = createHash("sha256");
    const u32 = (n) => {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(n, 0);
      h.update(b);
    };
    const utf8 = (s) => {
      const b = Buffer.from(s, "utf8");
      u32(b.length);
      h.update(b);
    };
    h.update(Buffer.from([0xff]));
    h.update(Buffer.from("STARCAST_RESP_V2", "ascii"));
    h.update(Buffer.from([0x00]));
    utf8("Checking weather");
    u32(1);
    utf8("call_1");
    utf8("function");
    utf8("get_weather");
    utf8('{"city":"Zurich"}');
    return h.digest("hex");
  })();
  assert.equal(
    await mpp.computeResponseHashV2("Checking weather", toolCalls),
    expectedRespHash,
  );
});

test("v2 voucher negotiation verifies 184B Ed25519 signatures and rejects mismatched network_id_hex", async (t) => {
  const page = await visit(t, 1440, 900);
  // First: mismatched network_id_hex MUST block channel funding before any open_channel call.
  server.state.voucherVersion = 2;
  server.state.networkIdHexOverride = "ff".repeat(32);
  await page.reload();
  await input(page).waitFor();
  await review(page, "Reject wrong network_id_hex");
  await approve(page);
  await page.getByText(/network_id_hex does not match/).waitFor();
  assert.equal((await ledger(page)).opens, 0);

  // Second: valid v2 network_id_hex negotiates v2 184B vouchers verified cryptographically by server.
  server.state.networkIdHexOverride = undefined;
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);

  assert.equal((await ledger(page)).opens, 1);
  assert.ok(server.state.verifiedV2Vouchers >= 1, "Expected cryptographic v2 voucher verification");
  assert.equal(server.state.vouchers.at(-1).voucher_version, 2);

  await inspectChannel(page);
  await dialog(page).getByText("Technical details", { exact: true }).click();
  await dialog(page).getByText("Version 2", { exact: true }).waitFor();
  await dialog(page).getByText("Can be disputed", { exact: true }).waitFor();
  await button(dialog(page), "Signed vouchers").click();
  await dialog(page).getByText("Version 2", { exact: true }).waitFor();
  await fits(page);
});

test("Tier B unilateral_relay_v2 opens via open_relay_channel, settles via initiate_relay_close without opml-judge, and supports cooperative close", async (t) => {
  server.reset();
  server.state.bedrockUnilateralV2 = true;
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  page.setDefaultTimeout(6500);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    return url.origin === server.origin ? route.continue() : route.abort();
  });
  t.after(async () => {
    await context.close();
    assert.deepEqual(errors, []);
  });
  await page.goto(
    server.origin + "/?worker=" + encodeURIComponent(server.origin + "/bedrock"),
  );
  const msgBox = page.getByRole("textbox", { name: /^Message / });
  await msgBox.waitFor();
  await page.locator(".sc-model-trigger").getByText("Relay", { exact: true }).waitFor();

  await msgBox.fill("Test Tier B unilateral v2 settlement");
  await button(page, "Review cost").click();
  await dialog(page).getByText(/They leave out the model’s calculation/).waitFor();
  await approve(page);
  await received(page);

  assert.equal((await ledger(page)).relayOpens, 1);
  assert.equal((await ledger(page)).jobs, 0);
  assert.ok(server.state.verifiedV2Vouchers >= 1);

  await inspectChannel(page);
  await dialog(page).getByText("Can’t be disputed", { exact: true }).waitFor();
  await dialog(page).getByText("Version 2", { exact: true }).waitFor();
  await button(dialog(page), "Close panel").click();

  // Path 1: Unilateral Tier B relay settlement (initiate_relay_close -> settle_channel, 0 opml-judge calls).
  await button(page, "Settle").click();
  await dialog(page).getByText("Can’t be disputed", { exact: true }).waitFor();
  await dialog(page).getByText(/^This ends the chat and pays the provider for \d+ tokens/).waitFor();
  await button(dialog(page), "Settle channel").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  await page.getByText("Can’t be disputed", { exact: true }).waitFor();
  assert.equal((await ledger(page)).relayCloses, 1);
  assert.equal((await ledger(page)).jobs, 0);

  // Path 2: Cooperative close fast-path on a second Tier B UnverifiedRelay channel.
  await button(page, "New chat").click();
  await msgBox.fill("Test Tier B cooperative close");
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);
  assert.equal((await ledger(page)).relayOpens, 2);

  await button(page, "Settle").click();
  await button(dialog(page), "Cooperative close").click();
  await page.getByText("Balance returned", { exact: true }).waitFor();
  assert.equal((await ledger(page)).cooperativeCloses, 1);
  assert.equal((await ledger(page)).jobs, 0);
  await fits(page);
});

test("real external provider mode verifies challenge.provider_address and routes payouts to configured address instead of demo keypair", async (t) => {
  const externalProviderAddr = Keypair.random().publicKey();
  const wrongProviderAddr = Keypair.random().publicKey();
  const page = await visitUrl(
    t,
    "/?worker=" +
      encodeURIComponent(server.origin) +
      "&provider=" +
      externalProviderAddr,
  );
  await page.getByTitle(/0\.0001 USDC \/ token/).waitFor();

  // Case 1: gateway advertises wrong provider_address -> rejected before channel open.
  server.state.providerAddress = wrongProviderAddr;
  await input(page).fill("Verify external provider address check");
  await button(page, "Review cost").click();
  await dialog(page).getByText("External provider", { exact: true }).waitFor();
  await dialog(page)
    .getByLabel("I trust this custom provider and contract configuration")
    .check();
  await approve(page);
  await page.getByText(/does not match configured external provider/).waitFor();
  assert.equal((await ledger(page)).opens, 0);

  // Case 2: gateway advertises matching provider_address -> opens channel paying externalProviderAddr!
  server.state.providerAddress = externalProviderAddr;
  await button(page, "Review cost").click();
  await dialog(page)
    .getByLabel("I trust this custom provider and contract configuration")
    .check();
  await approve(page);
  await received(page);

  const l = await ledger(page);
  assert.equal(l.opens, 1);
  assert.equal(l.lastOpenProvider, externalProviderAddr);

  await inspectChannel(page);
  await dialog(page).getByText(/External · G/).waitFor();
  await button(dialog(page), "Close panel").click();

  // External provider channels explain that provider submits close (or buyer uses emergency refund).
  await button(page, "Settle").click();
  await dialog(page).getByText(/External provider mode: the provider gateway submits/).waitFor();
  await button(dialog(page), "Settle channel").click();
  await page.getByText(/must be closed by provider/).waitFor();
  await fits(page);
});

test("thinking blocks collapse away from answers, expand on toggle, and stay out of follow-up history", async (t) => {
  const page = await visit(t);
  server.state.thinking = "Step one verify the constraints carefully. Step two draft a concise reply.";
  server.state.reply = "Here is the crisp final answer.";

  await input(page).fill("Explain chain-of-thought separation");
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);

  // Answer renders cleanly in prose without raw reasoning text mixed in.
  const prose = page.locator(".sc-prose").first();
  await prose.getByText("Here is the crisp final answer.").waitFor();
  assert.ok(!(await prose.textContent())?.includes("Step one verify"));

  // Reasoning block starts collapsed once the answer finishes, then expands on click.
  const toggle = page.locator(".sc-think-toggle").first();
  await toggle.waitFor();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.match((await toggle.textContent()) ?? "", /Thought for|Reasoning/);

  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  await page.locator(".sc-think-body").getByText(/Step one verify the constraints/).waitFor();

  await toggle.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");

  // Follow-up turn sends ONLY the final answer in assistant history (never raw thinking).
  server.state.thinking = "";
  server.state.reply = "Second turn reply.";
  await input(page).fill("Follow-up check");
  await button(page, "Send").click();
  await page.locator(".sc-prose").nth(1).getByText("Second turn reply.").waitFor();
  const secondMsgs = server.state.streams.at(-1).messages;
  const prevAssistant = secondMsgs.find((m) => m.role === "assistant");
  assert.equal(prevAssistant?.content, "Here is the crisp final answer.");
  await fits(page);
});

test("system prompt defaults to Starcast identity, supports custom instructions, and can be turned off", async (t) => {
  const page = await visit(t);

  // 1. Default mode prepends Starcast identity + today's date.
  await input(page).fill("Who are you?");
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);
  const firstSys = server.state.streams[0].messages[0];
  assert.equal(firstSys.role, "system");
  assert.match(firstSys.content, /Qwen3 30B-A3B/);
  assert.match(firstSys.content, /Starcast/);
  assert.match(firstSys.content, /Today's date is /);
  assert.doesNotMatch(firstSys.content, /does not render LaTeX/);
  assert.match(firstSys.content, /Use LaTeX for mathematical notation/);
  assert.match(firstSys.content, /without filler openers/);

  // 2. Custom mode sends user-edited system instructions.
  await button(page, "Chat settings").click();
  await button(dialog(page), "Custom").click();
  await dialog(page).getByLabel("Custom system prompt").fill("Respond concisely in pirate voice.");
  await button(dialog(page), "Apply settings").click();
  await send(page, "Say ahoy");
  await received(page, 2);
  assert.deepEqual(server.state.streams[1].messages[0], {
    role: "system",
    content: "Respond concisely in pirate voice.",
  });

  // 3. Off mode sends no system prompt (raw model behavior).
  await button(page, "Chat settings").click();
  await button(dialog(page), "Off").click();
  await button(dialog(page), "Apply settings").click();
  await send(page, "Raw turn");
  await received(page, 3);
  assert.equal(
    server.state.streams[2].messages.some((m) => m.role === "system"),
    false,
  );
  await fits(page);
});

test("relay model, effort and budget stay usable beside the sidebar and on phones", async (t) => {
  const relay = "/?worker=" + encodeURIComponent(server.origin + "/bedrock");
  const page = await visitUrl(t, relay, 390, 844);
  const effort = page.locator(".sc-effort-trigger");
  await effort.tap();
  await page.getByRole("menuitemradio", { name: /^Medium/ }).tap();
  await page.evaluate(() => document.fonts.ready);

  async function checkControls(width) {
    await page.setViewportSize({ width, height: width < 700 ? 740 : 800 });
    await fits(page);
    const model = page.locator(".sc-model-name");
    assert.ok((await model.boundingBox()).width >= 44, `model name collapsed at ${width}px`);
    for (const control of [page.locator(".sc-model-trigger"), effort]) {
      assert.ok(
        await control.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        `control clipped at ${width}px`,
      );
      await control.tap({ trial: true });
    }
  }

  for (const width of [901, 1024, 360, 320]) await checkControls(width);
  await page.locator(".sc-deposit").tap();
  await dialog(page).getByLabel("Deposit in test USDC").fill("0.0012345");
  await button(dialog(page), "Apply deposit").tap();
  for (const width of [320, 390, 901]) await checkControls(width);
  await page.getByRole("textbox", { name: /^Message / }).fill("Check the relay layout");
  await button(page, "Review cost").tap();
  await approve(page);
  await received(page);
  for (const width of [700, 390, 320]) await checkControls(width);
});

test("reasoning effort switch appears for capable relay models, defaults to auto, and forwards selected effort", async (t) => {
  // Hidden on non-reasoning Tier A models.
  const tierAPage = await visit(t);
  assert.equal(await tierAPage.locator(".sc-effort-trigger").count(), 0);

  // Shown on reasoning-capable Tier B relay models.
  const page = await visitUrl(
    t,
    "/?worker=" + encodeURIComponent(server.origin + "/bedrock"),
  );
  const msgBox = page.getByRole("textbox", { name: /^Message / });
  const trigger = page.locator(".sc-effort-trigger");
  await trigger.waitFor();
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Auto/);

  // Turn 1 (Auto): omits reasoning_effort so upstream uses model default.
  await msgBox.fill("Default effort check");
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);
  assert.equal(server.state.streams[0].reasoning_effort, undefined);
  assert.match(server.state.streams[0].messages[0].content, /Claude Sonnet 4\.6 by Anthropic/);

  // Turn 2 (Low): 1-click switch sends reasoning_effort="low".
  await trigger.click();
  await page.getByRole("menuitemradio", { name: /^Low/ }).click();
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Low/);
  await msgBox.fill("Low effort check");
  await button(page, "Send").click();
  await received(page, 2);
  assert.equal(server.state.streams[1].reasoning_effort, "low");

  // Turn 3 (Max): sends reasoning_effort="max".
  await trigger.click();
  await page.getByRole("menuitemradio", { name: /^Max/ }).click();
  assert.match((await trigger.getAttribute("aria-label")) ?? "", /Max/);
  await msgBox.fill("Max effort check");
  await button(page, "Send").click();
  await received(page, 3);
  assert.equal(server.state.streams[2].reasoning_effort, "max");
  await fits(page);
});

/** Sets up `/bedrock` as a free-only relay serving Gemma 4 31B Abliterated and GLM-4.7-Flash. */
function freeOnlyGemmaRelay({ guest = 5, wallet = 25, only = true } = {}) {
  return async () => {
    server.state.freeTier = {
      enabled: true,
      only,
      turnstile_required: false,
      global_cap_reached: false,
    };
    server.state.bedrockModels = [
      {
        id: "gemma-4-31b-abliterated",
        alias: "gemma-4-31b-abliterated",
        display_name: "Gemma 4 31B Abliterated",
        is_abliterated: true,
        bedrock_model_id: "huihui-ai/Huihui-gemma-4-31B-it-abliterated-v2",
        provider: "Open community",
        region: "open-models",
        max_context_tokens: 32768,
        max_output_tokens: 4096,
        supports_tools: true,
        supports_prompt_caching: false,
        supports_reasoning_effort: false,
        price_per_token_stroops: 4,
        verification_mode: "unverified_relay",
        free_tier_enabled: true,
        guest_daily_turns: guest,
        guest_max_tokens: 2048,
        wallet_daily_turns: wallet,
        wallet_max_tokens: 4096,
      },
      {
        id: "open-glm-4.7-flash",
        alias: "open-glm-4.7-flash",
        display_name: "GLM-4.7-Flash",
        is_abliterated: false,
        bedrock_model_id: "zai-org/GLM-4.7-Flash",
        provider: "Z.AI",
        region: "open-models",
        max_context_tokens: 202752,
        max_output_tokens: 4096,
        supports_tools: true,
        supports_prompt_caching: false,
        supports_reasoning_effort: false,
        price_per_token_stroops: 4,
        verification_mode: "unverified_relay",
        free_tier_enabled: true,
        guest_daily_turns: guest,
        guest_max_tokens: 2048,
        wallet_daily_turns: wallet,
        wallet_max_tokens: 4096,
      },
    ];
    return "/?worker=" + encodeURIComponent(server.origin + "/bedrock");
  };
}

test("sending anchors each question near the top and never auto-scrolls while the answer grows", async (t) => {
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ]) {
    const page = await visitUrl(t, freeOnlyGemmaRelay({ guest: 5 }), width, height);
    const msg = page.getByRole("textbox", { name: /^Message / });
    server.state.reply = Array.from({ length: 40 }, (_, i) => `Paragraph ${i + 1} with text.`).join(
      "\n\n",
    );
    server.state.delay = 4;
    await msg.fill("First question at the top");
    await msg.press("Enter");
    // Wait until the answer overflows well below the fold while still streaming.
    await page.waitForFunction(() => {
      const el = document.querySelector(".sc-thread");
      return !!el && el.scrollHeight > el.clientHeight + 250;
    });
    const duringFirst = await page.evaluate(() => {
      const el = document.querySelector(".sc-thread");
      const user = el.querySelector("article .sc-user");
      return {
        scrollTop: el.scrollTop,
        userOffset: user.getBoundingClientRect().top - el.getBoundingClientRect().top,
      };
    });
    assert.ok(duringFirst.scrollTop < 2, `unexpected auto-scroll on Turn 1: ${duringFirst.scrollTop}`);
    assert.ok(
      duringFirst.userOffset >= 0 && duringFirst.userOffset <= 48,
      `Turn 1 question not near top: ${duringFirst.userOffset}`,
    );
    await received(page);
    assert.ok(await page.locator(".sc-thread").evaluate((el) => el.scrollTop < 2));

    // Scroll-to-bottom button jumps straight to the newest line.
    await button(page, "Jump to latest").click();
    assert.ok(
      await page
        .locator(".sc-thread")
        .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2),
    );

    // Follow-up Turn 2 places the second question near the top and never auto-scrolls below it.
    server.state.reply = Array.from({ length: 40 }, (_, i) => `Second reply block ${i + 1}.`).join(
      "\n\n",
    );
    server.state.delay = 4;
    await msg.fill("Second question near top");
    await msg.press("Enter");
    await page.waitForFunction(() => {
      const articles = document.querySelectorAll(".sc-thread article");
      return articles.length === 2 && articles[1].scrollHeight > 400;
    });
    const onSecondStart = await page.evaluate(() => {
      const el = document.querySelector(".sc-thread");
      const secondUser = el.querySelectorAll("article")[1].querySelector(".sc-user");
      return {
        scrollTop: el.scrollTop,
        userOffset: secondUser.getBoundingClientRect().top - el.getBoundingClientRect().top,
      };
    });
    assert.ok(onSecondStart.scrollTop > 100, "Turn 2 should scroll Turn 1 above the viewport");
    assert.ok(
      onSecondStart.userOffset >= 0 && onSecondStart.userOffset <= 48,
      `Turn 2 question not near top: ${onSecondStart.userOffset}`,
    );
    await received(page, 2);
    const afterSecond = await page.evaluate(() => document.querySelector(".sc-thread").scrollTop);
    assert.ok(
      Math.abs(afterSecond - onSecondStart.scrollTop) < 3,
      `Turn 2 auto-scrolled from ${onSecondStart.scrollTop} to ${afterSecond}`,
    );
    await button(page, "Jump to latest").click();
    assert.ok(
      await page
        .locator(".sc-thread")
        .evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop < 2),
    );
    await fits(page);
  }
});

test("first free reply asks once inline to keep chats, defaults off, remembers answer, and Settings still toggles", async (t) => {
  const promptText = "Keep chats on this device? Anyone using this browser can read them.";

  // Path A: Decline with "Don’t keep" -> asks once, never again, and Settings can still turn saving on.
  const pageDecline = await visitUrl(t, freeOnlyGemmaRelay({ guest: 5 }), 1280, 800);
  const msgA = pageDecline.getByRole("textbox", { name: /^Message / });
  // No welcome popup on load.
  assert.equal(await dialog(pageDecline).count(), 0);
  assert.equal(await pageDecline.getByText(promptText).count(), 0);
  // While streaming, do not ask yet.
  server.state.reply = "Streaming words for a moment. ".repeat(15);
  server.state.delay = 15;
  await msgA.fill("First free message");
  await msgA.press("Enter");
  await pageDecline.locator(".sc-prose").waitFor();
  assert.equal(await pageDecline.getByText(promptText).count(), 0);
  await received(pageDecline);
  // After first free reply finishes: inline non-blocking prompt appears (no modal dialog).
  assert.equal(await dialog(pageDecline).count(), 0);
  await pageDecline.getByText(promptText, { exact: true }).waitFor();
  await fits(pageDecline);
  await button(pageDecline, "Don’t keep").click();
  await pageDecline.getByText(promptText).waitFor({ state: "detached" });

  // Reload and start a new free chat: must NOT ask again.
  server.state.delay = 0;
  server.state.reply = "Another answer";
  await pageDecline.reload();
  await button(pageDecline, "Start new chat").click();
  assert.equal(await pageDecline.getByRole("region", { name: "Recent chats" }).count(), 0);
  await msgA.fill("Second chat after declining");
  await msgA.press("Enter");
  await received(pageDecline);
  assert.equal(await pageDecline.getByText(promptText).count(), 0);

  // Settings can still turn chat saving ON afterward.
  await button(pageDecline, "Chat settings").click();
  await dialog(pageDecline).getByRole("button", { name: "Privacy and data" }).click();
  const toggleA = dialog(pageDecline).getByRole("switch", { name: "Save history on this device" });
  assert.equal(await toggleA.getAttribute("aria-checked"), "false");
  await toggleA.click();
  await dialog(pageDecline).locator('[role="switch"][aria-checked="true"]').waitFor();
  await button(dialog(pageDecline), "Got it").click();
  await button(pageDecline, "Start new chat").click();
  await pageDecline.getByRole("region", { name: "Recent chats" }).getByText(/Second chat after declining/).waitFor();

  // Path B: Accept with "Keep" on phone -> saves immediately, asks only once, Settings can turn it off.
  const pageKeep = await visitUrl(t, freeOnlyGemmaRelay({ guest: 5 }), 390, 844);
  const msgB = pageKeep.getByRole("textbox", { name: /^Message / });
  server.state.reply = "Saved free reply";
  await msgB.fill("Remember this free chat");
  await msgB.press("Enter");
  await received(pageKeep);
  await pageKeep.getByText(promptText, { exact: true }).waitFor();
  await fits(pageKeep);
  await button(pageKeep, "Keep").click();
  await pageKeep.getByText(promptText).waitFor({ state: "detached" });

  // Open a new tab: saved free chat appears on Home and Keep prompt does not reappear.
  const nextTab = await pageKeep.context().newPage();
  nextTab.setDefaultTimeout(6500);
  try {
    await nextTab.goto(pageKeep.url());
    await nextTab.getByRole("region", { name: "Recent chats" }).getByText("Remember this free chat").waitFor();
    await nextTab.getByRole("textbox", { name: /^Message / }).fill("New tab free chat");
    await nextTab.getByRole("textbox", { name: /^Message / }).press("Enter");
    await received(nextTab);
    assert.equal(await nextTab.getByText(promptText).count(), 0);
  } finally {
    await nextTab.close();
  }

  // Settings can still turn chat saving back OFF afterward without re-prompting.
  await button(pageKeep, "Chat settings").click();
  await dialog(pageKeep).getByRole("button", { name: "Privacy and data" }).click();
  const toggleB = dialog(pageKeep).getByRole("switch", { name: "Save history on this device" });
  assert.equal(await toggleB.getAttribute("aria-checked"), "true");
  await toggleB.click();
  await button(dialog(pageKeep), "Erase and turn off").click();
  await dialog(pageKeep).locator('[role="switch"][aria-checked="false"]').waitFor();
  await button(dialog(pageKeep), "Got it").click();
  assert.equal(await pageKeep.getByText(promptText).count(), 0);
});

test("home shows up to 3 recent chats only when saving is on, and paid chats save only after settlement without vouchers or keys", async (t) => {
  // 1. Free chats: max 3 recent chats shown in recency order only when saving is on.
  const page = await visitUrl(t, freeOnlyGemmaRelay({ guest: 10 }), 1280, 800);
  const msg = page.getByRole("textbox", { name: /^Message / });
  server.state.reply = "Short free answer";
  await msg.fill("Chat one oldest");
  await msg.press("Enter");
  await received(page);
  // Before answering "Keep", saving is off -> going Home shows NO Recent chats.
  await button(page, "Start new chat").click();
  assert.equal(await page.getByRole("region", { name: "Recent chats" }).count(), 0);

  // Return to Chat one and accept Keep.
  await button(page, "Open chats").click();
  await dialog(page).getByRole("button", { name: /Chat one oldest/ }).click();
  await button(page, "Keep").click();

  for (const prompt of ["Chat two", "Chat three", "Chat four newest"]) {
    await button(page, "Start new chat").click();
    await msg.fill(prompt);
    await msg.press("Enter");
    await received(page);
  }

  await button(page, "Start new chat").click();
  const recent = page.getByRole("region", { name: "Recent chats" });
  await recent.waitFor();
  const titles = await recent.locator(".sc-recent-title").allTextContents();
  assert.deepEqual(titles, ["Chat four newest", "Chat three", "Chat two"]);
  await recent.getByRole("button", { name: "All chats" }).waitFor();
  await fits(page);

  // Desktop: Recent chats must stay clear of every Orbit button and label at 1280x800 and 1024x768.
  const checkRecentVsOrbit = async (p, { mustFitViewport = false } = {}) => {
    const geometry = await p.evaluate(() => {
      const recentBox = document.querySelector(".sc-recent-chats")?.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const overlaps = (a, b) =>
        a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
      const collisions = [];
      const clipped = [];
      for (const point of document.querySelectorAll(".sc-orbit .sc-point")) {
        const name = point.getAttribute("aria-label") || "";
        for (const el of [point.querySelector(".sc-orb"), point.querySelector(".sc-orbit-label")]) {
          if (!el) continue;
          const r = el.getBoundingClientRect();
          if (recentBox && overlaps(recentBox, r)) {
            collisions.push({
              name,
              el: el.className,
              recentRight: Math.round(recentBox.right),
              recentBottom: Math.round(recentBox.bottom),
              elLeft: Math.round(r.left),
              elTop: Math.round(r.top),
            });
          }
          if (r.top < 0 || r.bottom > vh + 1 || r.left < -1 || r.right > vw + 1) {
            clipped.push({
              name,
              el: el.className,
              top: Math.round(r.top),
              bottom: Math.round(r.bottom),
              vh,
            });
          }
        }
      }
      return { collisions, clipped };
    });
    assert.deepEqual(geometry.collisions, []);
    if (mustFitViewport) assert.deepEqual(geometry.clipped, []);
  };
  await checkRecentVsOrbit(page);
  await page.setViewportSize({ width: 1024, height: 768 });
  await checkRecentVsOrbit(page);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Clicking a recent chat opens it directly.
  await recent.getByRole("button", { name: /Chat three/ }).click();
  await page.locator(".sc-user").getByText("Chat three", { exact: true }).waitFor();

  // New tab preserves the same 3 most recent chats in order and keeps Orbit fully in view on phone.
  const secondTab = await page.context().newPage();
  secondTab.setDefaultTimeout(6500);
  try {
    await secondTab.setViewportSize({ width: 390, height: 844 });
    await secondTab.goto(page.url());
    const tabRecent = secondTab.getByRole("region", { name: "Recent chats" });
    await tabRecent.waitFor();
    assert.deepEqual(await tabRecent.locator(".sc-recent-title").allTextContents(), [
      "Chat four newest",
      "Chat three",
      "Chat two",
    ]);
    await checkRecentVsOrbit(secondTab, { mustFitViewport: true });
    await fits(secondTab);
  } finally {
    await secondTab.close();
  }

  // 2. Paid channel chat: NOT saved before settlement, saved ONLY after settlement, never with vouchers/keys.
  const paidPage = await visit(t, 1280, 800);
  await openDataSettings(paidPage);
  await paidPage.getByRole("switch", { name: "Save history on this device" }).click();
  await paidPage.locator('[role="switch"][aria-checked="true"]').waitFor();
  await button(dialog(paidPage), "Got it").click();
  await button(paidPage, "Back to chat").click();

  server.state.reply = "Paid answer content";
  await send(paidPage, "Unsettled paid topic");
  await received(paidPage);
  const sigHex = server.state.vouchers.at(-1).client_sig_hex;

  // Before settlement: NOT in Recent chats on Home and NOT in another tab's history.
  await button(paidPage, "Start new chat").click();
  assert.equal(await paidPage.getByRole("region", { name: "Recent chats" }).count(), 0);
  const beforeSettleTab = await paidPage.context().newPage();
  beforeSettleTab.setDefaultTimeout(6500);
  try {
    await beforeSettleTab.goto(paidPage.url());
    assert.equal(await beforeSettleTab.getByRole("region", { name: "Recent chats" }).count(), 0);
    await button(beforeSettleTab, "Open chats").click();
    assert.equal(await dialog(beforeSettleTab).getByText("Unsettled paid topic").count(), 0);
  } finally {
    await beforeSettleTab.close();
  }

  // Now settle the paid channel.
  await button(paidPage, "Resume chat").click();
  await button(paidPage, "Settle").click();
  await button(dialog(paidPage), "Settle channel").click();
  await paidPage.getByText("Balance returned", { exact: true }).waitFor();
  await button(paidPage, "New chat").click();

  // After settlement: appears in Recent chats on Home AND in a new tab, with NO vouchers or keys saved.
  const paidRecent = paidPage.getByRole("region", { name: "Recent chats" });
  await paidRecent.getByText("Unsettled paid topic").waitFor();
  const afterSettleTab = await paidPage.context().newPage();
  afterSettleTab.setDefaultTimeout(6500);
  try {
    await afterSettleTab.goto(paidPage.url());
    const tabRecent = afterSettleTab.getByRole("region", { name: "Recent chats" });
    await tabRecent.getByText("Unsettled paid topic").waitFor();
    await tabRecent.getByRole("button", { name: /Unsettled paid topic/ }).click();
    await afterSettleTab.locator(".sc-origin").getByText("Saved conversation").waitFor();
    await afterSettleTab.getByText("Paid answer content").waitFor();
    // Restored prose-only chat has no channel, no settlement button, no vouchers, and no plaintext seeds.
    assert.equal(await afterSettleTab.locator(".sc-receipt").count(), 0);
    assert.equal(await button(afterSettleTab, "Settle").count(), 0);
    const leaked = await afterSettleTab.evaluate(
      (sig) =>
        JSON.stringify({ ...localStorage, ...sessionStorage }).includes(sig) ||
        /\bS[A-Z2-7]{55}\b/.test(JSON.stringify({ ...localStorage, ...sessionStorage })),
      sigHex,
    );
    assert.equal(leaked, false);
  } finally {
    await afterSettleTab.close();
  }
});

test("Shorter, Simpler, and Example quick follow-up buttons are removed from replies", async (t) => {
  const paidPage = await visit(t, 1280, 800);
  await send(paidPage, "Paid message");
  await received(paidPage);
  assert.equal(await paidPage.locator(".sc-quick-followups").count(), 0);
  for (const label of ["Shorter", "Simpler", "Example"]) {
    assert.equal(await paidPage.getByRole("button", { name: label, exact: true }).count(), 0);
  }

  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ]) {
    const page = await visitUrl(t, freeOnlyGemmaRelay({ guest: 3 }), width, height);
    const msg = page.getByRole("textbox", { name: /^Message / });
    server.state.reply = "Photosynthesis converts sunlight into chemical energy.";
    await msg.fill("Explain photosynthesis");
    await msg.press("Enter");
    await received(page);
    assert.equal(await page.locator(".sc-quick-followups").count(), 0);
    assert.equal(await page.getByRole("group", { name: "Quick follow-ups" }).count(), 0);
    for (const label of ["Shorter", "Simpler", "Example"]) {
      assert.equal(await page.getByRole("button", { name: label, exact: true }).count(), 0);
    }
    await fits(page);
  }
});

test("starter prompts use everyday topics without Poseidon2 or INT8 and place Soroban and payment channels last", async (t) => {
  const page = await visitUrl(t, freeOnlyGemmaRelay(), 1280, 800);
  const homeStarters = await page.locator(".sc-starters button").allTextContents();
  assert.deepEqual(homeStarters, [
    "Draft an email",
    "Explain an eclipse",
    "Plan a weekend trip",
  ]);
  await button(page, "Starter prompts").click();
  const labels = await dialog(page).locator(".sc-prompt-row strong").allTextContents();
  assert.ok(!labels.some((l) => /Poseidon2|INT8/i.test(l)), `Found old prompts: ${labels}`);
  assert.ok(labels.includes("Draft an email"));
  assert.ok(labels.includes("Plan a weekend trip"));
  assert.ok(labels.includes("Rewrite in plain English"));
  assert.deepEqual(labels.slice(-2), [
    "Review a Soroban contract",
    "Explain payment channels",
  ]);
  await fits(page);
});

test("free-only model button uses short Gemma 4 31B label without Relay and dropdown keeps full name and explains abliterated", async (t) => {
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ]) {
    const page = await visitUrl(t, freeOnlyGemmaRelay(), width, height);
    const trigger = page.locator(".sc-model-trigger");
    await trigger.locator(".sc-model-name").getByText("Gemma 4 31B", { exact: true }).waitFor();
    assert.equal(await trigger.getByText("Relay", { exact: true }).count(), 0);
    assert.equal(await trigger.getByText(/Abliterated/).count(), 0);
    await fits(page);

    await trigger.click();
    const menu = page.getByRole("menu", { name: "Choose model" });
    await menu.waitFor();
    await menu.getByRole("menuitemradio", { name: /Gemma 4 31B Abliterated/ }).waitFor();
    await menu
      .getByText("Abliterated: trained not to refuse, so check its answers.", { exact: true })
      .waitFor();
    await fits(page);

    // Switching to a non-abliterated model keeps the clean button without Relay.
    await menu.getByRole("menuitemradio", { name: /GLM-4\.7-Flash/ }).click();
    await menu.waitFor({ state: "hidden" });
    await trigger.locator(".sc-model-name").getByText("GLM-4.7-Flash", { exact: true }).waitFor();
    assert.equal(await trigger.getByText("Relay", { exact: true }).count(), 0);
  }
});

/** Build a valid single- or multi-page PDF 1.4 buffer with real selectable text (or drawing-only if empty). */
function buildTestPdf(pages) {
  const objects = [];
  const addObj = (body) => {
    objects.push(body);
    return objects.length;
  };
  const catalogId = addObj("");
  const pagesId = addObj("");
  const fontId = addObj("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const pageIds = [];

  for (const text of pages) {
    const stream = text
      ? `BT\n/F1 12 Tf\n72 720 Td\n(${text.replace(/([\\()])/g, "\\$1")}) Tj\nET`
      : "q\n0.5 0.5 0.5 rg\n72 700 200 100 re\nf\nQ";
    const contentId = addObj(
      `<< /Length ${Buffer.byteLength(stream, "latin1")} >>\nstream\n${stream}\nendstream`,
    );
    const pageId = addObj(
      `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );
    pageIds.push(pageId);
  }

  objects[catalogId - 1] = `<< /Type /Catalog /Pages ${pagesId} 0 R >>`;
  objects[pagesId - 1] = `<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(" ")}] /Count ${pageIds.length} >>`;

  const chunks = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets = [0];
  let pos = chunks[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pos);
    const part = Buffer.from(`${i + 1} 0 obj\n${objects[i]}\nendobj\n`, "latin1");
    chunks.push(part);
    pos += part.length;
  }
  const xrefPos = pos;
  const xrefLines = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) {
    xrefLines.push(`${String(offsets[i]).padStart(10, "0")} 00000 n \n`);
  }
  xrefLines.push(
    `trailer\n<< /Size ${objects.length + 1} /Root ${catalogId} 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`,
  );
  chunks.push(Buffer.from(xrefLines.join(""), "latin1"));
  return Buffer.concat(chunks);
}

/** Dispatch a synthetic browser drag-and-drop of one or more in-memory files onto `selector`. */
async function dropFiles(page, selector, files) {
  await page.evaluate(
    async ({ sel, entries }) => {
      const target = document.querySelector(sel);
      if (!target) throw new Error(`Drop target not found: ${sel}`);
      const dt = new DataTransfer();
      for (const entry of entries) {
        const bytes = new Uint8Array(entry.bytes);
        dt.items.add(new File([bytes], entry.name, { type: entry.type }));
      }
      for (const type of ["dragenter", "dragover", "drop"]) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt });
        target.dispatchEvent(event);
      }
    },
    {
      sel: selector,
      entries: files.map((f) => ({
        name: f.name,
        type: f.mimeType,
        bytes: Array.from(f.buffer),
      })),
    },
  );
}

test("attaches text, Markdown, CSV, and code files via button and drag-and-drop without loading PDF parser", async (t) => {
  const page = await visit(t, 1280, 800);
  const requests = [];
  page.on("request", (req) => requests.push(req.url()));

  const fileInput = page.locator('input[type="file"]');

  // Attach Markdown + CSV via file picker button.
  await fileInput.setInputFiles([
    {
      name: "notes.md",
      mimeType: "text/markdown",
      buffer: Buffer.from("# Q4 Notes\nLaunch checklist ready.\n"),
    },
    {
      name: "metrics.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("metric,value\nlatency_ms,42\n"),
    },
  ]);

  const chips = page.locator(".sc-attachments .sc-attachment-chip");
  await chips.first().waitFor();
  assert.equal(await chips.count(), 2);
  await chips.nth(0).getByText("notes.md").waitFor();
  await chips.nth(1).getByText("metrics.csv").waitFor();

  // Remove CSV chip cleanly before sending.
  await button(page, "Remove metrics.csv").click();
  assert.equal(await chips.count(), 1);

  // Drag-and-drop a Python code file onto the home composer area.
  await dropFiles(page, ".sc-home", [
    {
      name: "calc.py",
      mimeType: "text/x-python",
      buffer: Buffer.from("def add(a, b):\n    return a + b\n"),
    },
  ]);
  await chips.nth(1).getByText("calc.py").waitFor();
  assert.equal(await chips.count(), 2);
  await fits(page);

  // Send with a note and verify extracted file text is included in the message sent to the model.
  await input(page).fill("Review these files.");
  await input(page).press("Enter");
  await dialog(page).getByText("notes.md").waitFor();
  await dialog(page).getByText("calc.py").waitFor();
  await approve(page);
  await received(page);

  const sentTurn1 = server.state.streams[0].messages.at(-1).content;
  assert.match(sentTurn1, /Review these files\./);
  assert.match(sentTurn1, /--- Attached file: notes\.md ---/);
  assert.match(sentTurn1, /Launch checklist ready\./);
  assert.match(sentTurn1, /def add\(a, b\):/);

  // User bubble shows file badges cleanly without dumping raw file delimiters.
  const userBubble = page.locator(".sc-user-bubble").first();
  await userBubble.getByText("notes.md").waitFor();
  await userBubble.getByText("calc.py").waitFor();
  assert.ok(!(await userBubble.innerText()).includes("--- Attached file:"));

  // Drag-and-drop a plain text file onto the chat thread area for a follow-up (with no typed text).
  await dropFiles(page, ".sc-live", [
    {
      name: "todo.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Ship Update 2 cleanly."),
    },
  ]);
  await page.locator(".sc-attachments .sc-attachment-chip").getByText("todo.txt").waitFor();
  await button(page, "Send").click();
  await received(page, 2);

  const sentTurn2 = server.state.streams[1].messages;
  assert.match(sentTurn2.at(-1).content, /Ship Update 2 cleanly\./);
  // Prior turn's attached file text stays in conversation history.
  assert.ok(sentTurn2.some((m) => m.role === "user" && m.content.includes("Launch checklist ready.")));

  // Verify PDF parser was NEVER loaded for text/code/CSV/MD files.
  assert.equal(
    requests.some((u) => u.includes("pdfExtract") || u.includes("pdfjs") || u.includes("pdf.worker")),
    false,
  );
  await fits(page);

  // Verify phone layout too.
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);
});

test("lazy-loads PDF parser on demand, extracts selectable-text PDFs, and rejects scanned PDFs & images", async (t) => {
  const page = await visit(t, 1280, 800);
  const requests = [];
  page.on("request", (req) => requests.push(req.url()));

  const fileInput = page.locator('input[type="file"]');

  // Reject image files clearly.
  await fileInput.setInputFiles({
    name: "photo.png",
    mimeType: "image/png",
    buffer: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  });
  await page.locator(".sc-attachment-error").getByText(/Images aren’t supported/).waitFor();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 0);

  // Reject unsupported binary files clearly.
  await fileInput.setInputFiles({
    name: "archive.zip",
    mimeType: "application/zip",
    buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]),
  });
  await page.locator(".sc-attachment-error").getByText(/isn’t a supported file type/).waitFor();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 0);

  // Still zero PDF parser loads before any PDF is attached.
  assert.equal(
    requests.some((u) => u.includes("pdfExtract") || u.includes("pdf.worker")),
    false,
  );

  // Reject scanned / image-only PDF with a clear message.
  const scannedPdf = buildTestPdf([""]);
  await fileInput.setInputFiles({
    name: "scanned-receipt.pdf",
    mimeType: "application/pdf",
    buffer: scannedPdf,
  });
  await page
    .locator(".sc-attachment-error")
    .getByText(/Scanned or image-only PDFs aren’t supported/)
    .waitFor();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 0);

  // PDF parser WAS lazily loaded now (strictly same-origin; helpers.mjs asserts zero external URLs).
  assert.ok(requests.some((u) => u.includes("pdfExtract") || u.includes("pdf.worker")));

  // Extract real selectable text from a multi-page PDF.
  const textPdf = buildTestPdf([
    "Starcast PDF page one summary.",
    "Second page has quarterly figures.",
  ]);
  await fileInput.setInputFiles({
    name: "report.pdf",
    mimeType: "application/pdf",
    buffer: textPdf,
  });
  const chip = page.locator(".sc-attachment-chip").first();
  await chip.getByText("report.pdf").waitFor();
  await chip.getByText(/PDF · 2 pages/).waitFor();
  assert.equal(await page.locator(".sc-attachment-error").count(), 0);

  await input(page).fill("Summarize this PDF.");
  await input(page).press("Enter");
  await approve(page);
  await received(page);

  const sent = server.state.streams[0].messages.at(-1).content;
  assert.match(sent, /Starcast PDF page one summary\./);
  assert.match(sent, /Second page has quarterly figures\./);
  await fits(page);
});

test("secret-key check catches secrets inside attached files and rejects oversized files without truncation", async (t) => {
  const page = await visit(t, 1280, 800);
  const fileInput = page.locator('input[type="file"]');

  // 1. Oversized single file (> 48,000 chars) is clearly rejected and NEVER silently truncated.
  const oversized = "a".repeat(48_001);
  await fileInput.setInputFiles({
    name: "huge.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(oversized),
  });
  await page
    .locator(".sc-attachment-error")
    .getByText(/too large \(48,001 characters\).*48,000 characters/)
    .waitFor();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 0);

  // 2. Combined attachments exceeding 48,000 chars reject the extra file cleanly without truncation.
  await fileInput.setInputFiles({
    name: "part1.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("x".repeat(30_000)),
  });
  await page.locator(".sc-attachment-chip").getByText("part1.txt").waitFor();

  await fileInput.setInputFiles({
    name: "part2.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("y".repeat(20_000)),
  });
  await page
    .locator(".sc-attachment-error")
    .getByText(/exceeds the 48,000-character limit/)
    .waitFor();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 1);
  await button(page, "Remove part1.txt").click();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 0);

  // 3. Secret inside an attached file is caught by the secret-key check before anything is sent.
  const stellarSecret = "S" + "B".repeat(55);
  await fileInput.setInputFiles({
    name: "wallet-backup.env",
    mimeType: "text/plain",
    buffer: Buffer.from(`STELLAR_SECRET=${stellarSecret}\nNETWORK=testnet\n`),
  });
  await page.locator(".sc-attachment-chip.is-sensitive").getByText("wallet-backup.env").waitFor();
  await page.getByText(/Possible sensitive data/).waitFor();

  await input(page).fill("Check my config.");
  await input(page).press("Enter");
  await dialog(page).getByText("Review sensitive text").waitFor();
  await dialog(page).getByText(/wallet-backup\.env/).waitFor();
  // Raw secret value must never be displayed in the warning dialog.
  assert.ok(!(await dialog(page).innerText()).includes(stellarSecret.slice(0, 8)));
  assert.equal(server.state.challenges.length, 0);
  assert.equal(server.state.streams.length, 0);

  // Removing the offending file clears the block and keeps the safe typed draft intact.
  await button(dialog(page), "Remove file and review").click();
  assert.equal(await page.locator(".sc-attachment-chip").count(), 0);
  assert.equal(await input(page).inputValue(), "Check my config.");
  await button(page, "Review cost").click();
  await approve(page);
  await received(page);
  assert.ok(!server.state.streams[0].messages.at(-1).content.includes(stellarSecret));
  await fits(page);
});

test("lazy-loads KaTeX only when math is present, renders block and inline math with local fonts, and keeps prices and code plain", async (t) => {
  const page = await visit(t, 1280, 800);
  const requests = [];
  page.on("request", (req) => requests.push(req.url()));

  // Turn 1: Prices only, no math -> KaTeX chunk & fonts must NOT load.
  server.state.reply =
    "Plans start at $5 per seat, or $10-$20 for teams, plus a $1.50 fee ($5 and $10 examples).";
  await send(page, "What does it cost?");
  await received(page);
  const firstProse = page.locator(".sc-prose").first();
  await firstProse.getByText(/\$5 per seat, or \$10-\$20 for teams, plus a \$1\.50 fee/).waitFor();
  assert.equal(await firstProse.locator(".katex").count(), 0);
  assert.equal(
    requests.some((u) => u.includes("MathExpr") || u.includes("katex") || u.includes("KaTeX")),
    false,
  );

  // Turn 2: Real math ($$...$$, \[...\], $...$, \(...\)) mixed with prices and code blocks.
  server.state.reply = [
    "Inline energy is $E = mc^2$ and subscript sum $a_1 + b_2 = c_3$, plus \\(\\alpha + \\beta = \\gamma\\).",
    "",
    "$$",
    "\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}",
    "$$",
    "",
    "\\[",
    "\\sum_{k=1}^{n} k = \\frac{n(n+1)}{2}",
    "\\]",
    "",
    "Tickets stay $5, $10-$20, and $1.50 even when $x = 2$.",
    "",
    "Inline code stays literal: `$x^2$` and `\\(a + b\\)` and `$$E = mc^2$$`.",
    "",
    "```js",
    'const price = "$10-$20";',
    'const raw = "$x^2$ and $$E = mc^2$$ and \\[a + b\\]";',
    "```",
  ].join("\n");

  await send(page, "Show math, prices, and code.");
  await received(page, 2);

  const mathProse = page.locator(".sc-prose").nth(1);
  // Wait for lazy KaTeX chunk to render all 6 math expressions (4 inline + 2 display).
  await mathProse.locator(".katex").first().waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll(".sc-prose")[1]?.querySelectorAll(".katex").length === 6,
  );
  assert.equal(await mathProse.locator(".sc-math-block .katex-display").count(), 2);
  assert.equal(await mathProse.locator(".sc-math-fallback").count(), 0);

  // Local KaTeX assets loaded strictly from same-origin (helpers.mjs asserts zero external URLs).
  assert.ok(requests.some((u) => u.includes("MathExpr") || u.includes("katex")));
  await page.evaluate(() => document.fonts.ready);
  assert.ok(
    requests.some((u) => u.includes("KaTeX_") && u.includes(".woff2")),
    `Expected local KaTeX woff2 font request, saw: ${requests.filter((u) => u.includes("font") || u.includes("KaTeX")).join(", ")}`,
  );

  // Prices stayed plain text (not turned into KaTeX nodes).
  const priceParagraph = mathProse.locator("p", { hasText: "Tickets stay" });
  await priceParagraph.getByText(/Tickets stay \$5, \$10-\$20, and \$1\.50 even when/).waitFor();
  assert.equal(await priceParagraph.locator(".katex").count(), 1); // only $x = 2$

  // Inline code and fenced code blocks were NEVER parsed as math.
  const codeParagraph = mathProse.locator("p", { hasText: "Inline code stays literal" });
  assert.equal(await codeParagraph.locator(".katex").count(), 0);
  assert.deepEqual(await codeParagraph.locator("code").allTextContents(), [
    "$x^2$",
    "\\(a + b\\)",
    "$$E = mc^2$$",
  ]);
  const codeBlock = mathProse.locator(".sc-code pre");
  assert.equal(await codeBlock.locator(".katex").count(), 0);
  const codeText = (await codeBlock.textContent()) ?? "";
  assert.match(codeText, /\$10-\$20/);
  assert.match(codeText, /\$x\^2\$ and \$\$E = mc\^2\$\$ and \\\[a \+ b\\\]/);

  await fits(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);
});

test("model-driven web search has no composer button, shows live Searching status and safe numbered sources, discloses in Privacy, and persists across reload", async (t) => {
  // No manual Search button on paid/Tier A chats.
  const paidPage = await visit(t);
  assert.equal(await paidPage.locator(".sc-search-toggle").count(), 0);
  assert.equal(await paidPage.locator(".sc-composer").getByRole("button", { name: "Search", exact: true }).count(), 0);

  const openFreeWithSearch = (width, height) =>
    visitUrl(
      t,
      async () => {
        server.state.freeTier = {
          enabled: true,
          turnstile_required: false,
          global_cap_reached: false,
        };
        server.state.webSearch = {
          enabled: true,
          provider_name: "SearXNG + Tavily",
          privacy_url: "https://www.tavily.com/privacy",
          max_results: 5,
          guest_daily_searches: 5,
          wallet_daily_searches: 20,
        };
        Object.assign(server.state.bedrockModels[0], {
          free_tier_enabled: true,
          guest_daily_turns: 6,
          guest_max_tokens: 1024,
          wallet_daily_turns: 20,
          wallet_max_tokens: 2048,
        });
        return `/?worker=${encodeURIComponent(server.origin + "/bedrock")}`;
      },
      width,
      height,
    );

  const page = await openFreeWithSearch(1280, 800);
  const msgBox = page.getByRole("textbox", { name: /^Message / });

  // No manual Search button, disclosure banner, or fallback wall in the composer.
  assert.equal(await page.locator(".sc-search-toggle").count(), 0);
  assert.equal(await page.locator(".sc-composer").getByRole("button", { name: "Search", exact: true }).count(), 0);
  assert.equal(await page.locator(".sc-search-disclosure").count(), 0);
  assert.equal(await page.locator(".sc-search-fallback").count(), 0);

  // "Who can read this?" on Home honestly discloses automatic web search without cluttering the composer.
  await button(page, "Who can read this?").click();
  const privacyPane = page.getByRole("region", { name: "Privacy" });
  await privacyPane
    .getByText(/When a free model needs current facts, it may send a short search query to SearXNG \+ Tavily\./)
    .waitFor();
  const homePrivacyLink = privacyPane.getByRole("link", { name: "Privacy policy" });
  assert.equal(await homePrivacyLink.getAttribute("href"), "https://www.tavily.com/privacy");
  assert.equal(await homePrivacyLink.getAttribute("target"), "_blank");
  assert.equal(await homePrivacyLink.getAttribute("rel"), "noopener noreferrer nofollow");
  await button(privacyPane, "Back to chat").click();

  // 1. Plain reply (model answers directly without calling web_search): zero sources, zero web_search flag sent.
  server.state.webSearchTrigger = false;
  server.state.reply = "Soft rain falls gently.";
  await msgBox.fill("Write a haiku about rain");
  await msgBox.press("Enter");
  await received(page);
  assert.equal(server.state.freeStreams[0].web_search, undefined);
  assert.equal(await page.locator("ol.sc-sources").count(), 0);

  // In-chat "Privacy and data" sheet also discloses automatic web search cleanly.
  await button(page, "Privacy and data").click();
  await dialog(page)
    .getByText(/When a free model needs current facts, it may query SearXNG \+ Tavily automatically without sending attached files or chat history\./)
    .waitFor();
  const sheetPrivacyLink = dialog(page).getByRole("link", { name: "Privacy policy" });
  assert.equal(await sheetPrivacyLink.getAttribute("href"), "https://www.tavily.com/privacy");
  assert.equal(await sheetPrivacyLink.getAttribute("rel"), "noopener noreferrer nofollow");
  await button(dialog(page), "Got it").click();

  // 2. Model-triggered search reply: streams `event: status` ("Searching the web…") -> safe numbered sources -> reply.
  server.state.webSearchTrigger = (p) =>
    /Protocol 30|latest/i.test(p.messages.at(-1)?.content ?? "");
  server.state.webSearchDelay = 250;
  server.state.reply = "Stellar Protocol 30 adds native payment channel improvements [1].";
  server.state.webSearchSources = [
    {
      index: 1,
      title: "Stellar Protocol 30 Docs",
      url: "https://developers.stellar.org/docs/protocol-30",
      domain: "developers.stellar.org",
      snippet: "RAW_SNIPPET_MUST_NOT_BE_SAVED",
    },
    {
      index: 2,
      title: "XSS Scheme",
      url: "javascript:alert(1)",
      domain: "evil.test",
    },
    {
      index: 3,
      title: "Loopback SSRF",
      url: "http://127.0.0.1:8888/admin",
      domain: "127.0.0.1",
    },
    {
      index: 4,
      title: "Data URI",
      url: "data:text/html,<h1>bad</h1>",
      domain: "data",
    },
    {
      index: 5,
      title: "Soroban Specification",
      url: "https://example.org/soroban-spec",
      domain: "example.org",
    },
  ];

  await msgBox.fill("What is new in Stellar Protocol 30?");
  await msgBox.press("Enter");

  // Live SSE `event: status` (`stage: "searching"`) displays "Searching the web…" before tokens start.
  await page.locator(".sc-progress").getByText("Searching the web…").waitFor();
  await received(page, 2);

  // Client never sent a manual `web_search` flag; only the 2 safe https:// sources render with zero images/favicons.
  assert.equal(server.state.freeStreams[1].web_search, undefined);
  const sourceLinks = page.locator("ol.sc-sources a");
  assert.equal(await sourceLinks.count(), 2);
  assert.equal(await page.locator("ol.sc-sources img").count(), 0);
  assert.equal(
    await sourceLinks.nth(0).getAttribute("href"),
    "https://developers.stellar.org/docs/protocol-30",
  );
  assert.equal(await sourceLinks.nth(0).getAttribute("target"), "_blank");
  assert.equal(await sourceLinks.nth(0).getAttribute("rel"), "noopener noreferrer nofollow");
  assert.match(
    (await sourceLinks.nth(0).textContent()) ?? "",
    /\[1\].*Stellar Protocol 30 Docs.*developers\.stellar\.org/,
  );
  assert.equal(await sourceLinks.nth(1).getAttribute("href"), "https://example.org/soroban-spec");
  assert.match(
    (await sourceLinks.nth(1).textContent()) ?? "",
    /\[5\].*Soroban Specification.*example\.org/,
  );

  // Receipt shows web search provider and source count.
  await page.locator(".sc-receipt").nth(1).click();
  await dialog(page).getByText("Technical details").click();
  await dialog(page).getByText("SearXNG + Tavily · 2 sources").waitFor();
  await button(dialog(page), "Close panel").click();

  // Reloading preserves sanitized source links and never stores raw snippets.
  await page.reload();
  await page.locator("ol.sc-sources a").first().waitFor();
  assert.equal(await page.locator("ol.sc-sources a").count(), 2);
  const rawStorage = await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
  assert.ok(!rawStorage.includes("RAW_SNIPPET_MUST_NOT_BE_SAVED"));
  assert.ok(!(await page.locator("body").innerText()).includes("RAW_SNIPPET_MUST_NOT_BE_SAVED"));

  // 3. Pass 1 thinking + searching: ThinkingBlock pauses (`is-active` off) while "Searching the web…" renders;
  //    and Pass 1 preamble text + searching still shows "Searching the web…" beneath the prose.
  server.state.webSearchTrigger = true;
  server.state.webSearchDelay = 300;
  server.state.webSearchPreThinking = "Deciding whether to search. ";
  server.state.webSearchPreAnswer = "";
  server.state.reply = "Verified from live docs [1].";
  await msgBox.fill("Check reasoning plus search");
  await msgBox.press("Enter");
  await page.locator(".sc-progress").getByText("Searching the web…").waitFor();
  assert.equal(await page.locator("article.is-streaming .sc-think.is-active").count(), 0);
  await received(page, 3);

  server.state.webSearchPreThinking = "";
  server.state.webSearchPreAnswer = "Let me check. ";
  server.state.reply = "Done [1].";
  await msgBox.fill("Check preamble plus search");
  await msgBox.press("Enter");
  await page.locator(".sc-progress").getByText("Searching the web…").waitFor();
  await page.locator("article.is-streaming .sc-prose").getByText("Let me check.").waitFor();
  await received(page, 4);
  server.state.webSearchPreAnswer = "";

  await fits(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);
});

test("model-driven web search outage or quota exhaustion falls back cleanly to a normal answer without an error wall", async (t) => {
  const page = await visitUrl(t, async () => {
    server.state.freeTier = {
      enabled: true,
      turnstile_required: false,
      global_cap_reached: false,
    };
    server.state.webSearch = {
      enabled: true,
      provider_name: "Self-hosted search (SearXNG)",
      privacy_url: "",
      max_results: 5,
      guest_daily_searches: 1,
      wallet_daily_searches: 5,
    };
    Object.assign(server.state.bedrockModels[0], {
      free_tier_enabled: true,
      guest_daily_turns: 4,
      guest_max_tokens: 1024,
      wallet_daily_turns: 10,
      wallet_max_tokens: 2048,
    });
    return `/?worker=${encodeURIComponent(server.origin + "/bedrock")}`;
  });

  const msgBox = page.getByRole("textbox", { name: /^Message / });
  assert.equal(await page.locator(".sc-search-toggle").count(), 0);

  // 1. Mid-flight search outage -> model still answers gracefully, zero error wall, zero sources.
  server.state.webSearchTrigger = true;
  server.state.webSearchError = "web_search_unavailable";
  server.state.reply = "Answering from knowledge while web search is unavailable.";
  await msgBox.fill("What is the latest release?");
  await msgBox.press("Enter");
  await received(page);
  assert.equal(await page.locator(".sc-search-fallback").count(), 0);
  assert.equal(await page.locator(".sc-error").count(), 0);
  assert.equal(await page.locator("ol.sc-sources").count(), 0);
  await page.locator(".sc-prose").getByText("Answering from knowledge while web search is unavailable.").waitFor();

  // 2. Search succeeds once (uses the 1 daily search) -> shows sources.
  server.state.reply = "Grounded answer from live search [1].";
  await msgBox.fill("Check live status");
  await msgBox.press("Enter");
  await received(page, 2);
  assert.equal(await page.locator("ol.sc-sources a").count(), 1);

  // 3. Daily search quota now 0 -> next reply still completes cleanly with zero error wall!
  server.state.reply = "Normal answer after search quota reached zero.";
  await msgBox.fill("Another live question");
  await msgBox.press("Enter");
  await received(page, 3);
  assert.equal(await page.locator(".sc-search-fallback").count(), 0);
  assert.equal(await page.locator(".sc-error").count(), 0);
  assert.equal(await page.locator("ol.sc-sources").count(), 1);
  await page.locator(".sc-prose").last().getByText("Normal answer after search quota reached zero.").waitFor();
  await fits(page);
});

test("all updates together: clean Home clears Orbit with recent chats + attachment (no Search button), and grounded Reply stacks top-scroll, KaTeX math, sources, keep-chats (no Shorter/Simpler/Example)", async (t) => {
  const openCombinedFreeRelay = () => async () => {
    await freeOnlyGemmaRelay({ guest: 10, wallet: 25, only: true })();
    server.state.webSearch = {
      enabled: true,
      provider_name: "SearXNG + Tavily",
      privacy_url: "https://www.tavily.com/privacy",
      max_results: 5,
      guest_daily_searches: 5,
      wallet_daily_searches: 20,
    };
    return "/?worker=" + encodeURIComponent(server.origin + "/bedrock");
  };

  const page = await visitUrl(t, openCombinedFreeRelay(), 1280, 800);
  const requests = [];
  page.on("request", (req) => requests.push(req.url()));

  const msgBox = page.getByRole("textbox", { name: /^Message / });
  const trigger = page.locator(".sc-model-trigger");
  await trigger.locator(".sc-model-name").getByText("Gemma 4 31B", { exact: true }).waitFor();
  assert.equal(await trigger.getByText("Relay", { exact: true }).count(), 0);
  assert.equal(await page.locator(".sc-search-toggle").count(), 0);
  assert.equal(await page.locator(".sc-search-disclosure").count(), 0);

  // Turn 1: attach a Markdown file and send a prompt that triggers autonomous model web_search.
  const fileInput = page.locator('input[type="file"][aria-label="Attach files input"]');
  await fileInput.setInputFiles({
    name: "budget.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("Quarter budget\n--- End of section ---\nLine item $5.\n"),
  });
  await page.locator(".sc-attachment-chip").getByText("budget.md", { exact: true }).waitFor();

  server.state.webSearchTrigger = (p) => /live sources/i.test(p.messages.at(-1)?.content ?? "");
  server.state.webSearchDelay = 80;
  server.state.reply = [
    "Here is the quadratic formula:",
    "",
    "$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$",
    "",
    "Inline math $a^2 + b^2 = c^2$ renders cleanly, while prices $5 and $10-$20 stay plain text and `$x^2$` stays code [1].",
    "",
    ...Array.from({ length: 24 }, (_, i) => `Detailed note paragraph ${i + 1} referencing [1].`),
  ].join("\n\n");
  server.state.webSearchSources = [
    {
      index: 1,
      title: "Stellar Protocol 30 Reference",
      url: "https://developers.stellar.org/docs/protocol-30",
      domain: "developers.stellar.org",
      snippet: "MUST_NOT_PERSIST_SNIPPET",
    },
    {
      index: 2,
      title: "Blocked XSS",
      url: "javascript:alert(1)",
      domain: "bad.test",
    },
  ];
  server.state.delay = 2;

  await msgBox.fill("Check my budget math with live sources");
  await msgBox.press("Enter");
  await page.locator(".sc-progress").getByText("Searching the web…").waitFor();
  await received(page);

  // 1. Top-anchored scroll (no auto-scroll while overflowing) & Jump to latest visible.
  const scrollState = await page.evaluate(() => {
    const el = document.querySelector(".sc-thread");
    const user = el?.querySelector("article .sc-user");
    return {
      scrollTop: el ? el.scrollTop : -1,
      overflows: el ? el.scrollHeight > el.clientHeight + 80 : false,
      userTop: el && user ? user.getBoundingClientRect().top - el.getBoundingClientRect().top : -1,
    };
  });
  assert.equal(scrollState.overflows, true, "Expected reply to overflow thread");
  assert.ok(scrollState.scrollTop < 2, `Unexpected auto-scroll: ${scrollState.scrollTop}`);
  assert.ok(scrollState.userTop >= 0 && scrollState.userTop <= 48, `Question not near top: ${scrollState.userTop}`);
  await page.getByRole("button", { name: "Jump to latest" }).waitFor();

  // 2. User bubble shows attached file chip + display text (never raw delimiter block).
  const userBubble = page.locator("article .sc-user-bubble").first();
  await userBubble.locator(".sc-user-attachment-name").getByText("budget.md", { exact: true }).waitFor();
  assert.ok(!(await userBubble.innerText()).includes("--- Attached file:"));

  // 3. Lazy KaTeX math rendered with local woff2 fonts, while $5 and $10-$20 stay plain text.
  const prose = page.locator("article .sc-prose").first();
  await prose.locator(".katex-display").waitFor();
  assert.equal(await prose.locator(".katex").count(), 2);
  await prose.getByText(/while prices \$5 and \$10-\$20 stay plain text/).waitFor();
  await page.evaluate(() => document.fonts.ready);
  assert.ok(requests.some((u) => u.includes("KaTeX_") && u.includes(".woff2")));
  assert.ok(
    !requests.some((u) => !u.startsWith(server.origin) && !u.startsWith("http://127.0.0.1") && !u.startsWith("data:")),
    `Unexpected external request: ${requests.join(", ")}`,
  );

  // 4. Numbered safe sources + Keep chats stacked cleanly, and ZERO Shorter/Simpler/Example buttons.
  await page.getByRole("button", { name: "Jump to latest" }).click();
  assert.equal(await page.locator("ol.sc-sources a").count(), 1);
  assert.equal(await page.locator("ol.sc-sources img").count(), 0);
  assert.equal(await page.locator(".sc-quick-followups").count(), 0);
  for (const label of ["Shorter", "Simpler", "Example"]) {
    assert.equal(await page.getByRole("button", { name: label, exact: true }).count(), 0);
  }
  const keepBanner = page.locator(".sc-keep-chats");
  await keepBanner.waitFor();
  await fits(page);

  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);
  await page.setViewportSize({ width: 1280, height: 800 });

  // Enable Keep chats and create 2 more chats so Home shows 3 recent chats.
  await keepBanner.getByRole("button", { name: "Keep", exact: true }).click();
  await keepBanner.waitFor({ state: "hidden" });

  server.state.delay = 0;
  server.state.webSearchTrigger = false;
  server.state.reply = "Short plain answer.";
  for (const q of ["Second saved chat", "Third saved chat"]) {
    await button(page, "Start new chat").click();
    await page.locator(".sc-home").waitFor();
    const homeMsg = page.getByRole("textbox", { name: /^Message / });
    await homeMsg.fill(q);
    await homeMsg.press("Enter");
    await received(page);
  }

  // Return to Home: 3 recent chats visible, zero overlap with Orbit across desktop & phone.
  await button(page, "Start new chat").click();
  await page.locator(".sc-home").waitFor();
  await page.locator(".sc-recent-chats").waitFor();
  assert.equal(await page.locator(".sc-recent-item").count(), 3);
  assert.equal(await page.locator(".sc-search-toggle").count(), 0);

  async function assertHomeClearOfOrbit(stateLabel, viewports) {
    for (const [width, height] of viewports) {
      await page.setViewportSize({ width, height });
      await fits(page);
      const hits = await page.evaluate(() => {
        const overlaps = (a, b) =>
          a.width > 0 &&
          a.height > 0 &&
          b.width > 0 &&
          b.height > 0 &&
          a.left < b.right &&
          a.right > b.left &&
          a.top < b.bottom &&
          a.bottom > b.top;
        const content = [
          ...document.querySelectorAll(
            ".sc-glass, .sc-terms, .sc-terms button, .sc-starters, .sc-recent-chats, .sc-recent-item",
          ),
        ].map((el) => ({ cls: el.className || el.tagName, rect: el.getBoundingClientRect() }));
        const orbit = [
          ...document.querySelectorAll(".sc-orbit .sc-orb, .sc-orbit .sc-orbit-label"),
        ].map((el) => ({ text: (el.textContent || "").trim(), rect: el.getBoundingClientRect() }));
        const found = [];
        for (const c of content) {
          for (const o of orbit) {
            if (overlaps(c.rect, o.rect)) found.push(`${c.cls} vs ${o.text}`);
          }
        }
        return found;
      });
      assert.deepEqual(
        hits,
        [],
        `Home overlap (${stateLabel}) with Orbit at ${width}x${height}: ${hits.join("; ")}`,
      );
    }
  }

  const allViewports = [
    [1280, 800],
    [1024, 768],
    [390, 844],
  ];
  await assertHomeClearOfOrbit("recent chats only", allViewports);

  await page.locator('input[type="file"][aria-label="Attach files input"]').setInputFiles({
    name: "home-notes.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("Notes on Home.\n"),
  });
  await page.locator(".sc-attachment-chip").getByText("home-notes.md", { exact: true }).waitFor();
  await assertHomeClearOfOrbit("recent chats + attachment", allViewports);

  // Reloading preserves the saved chat's attached file chip and sanitized sources without raw snippets.
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.reload();
  await button(page, "Open chats").click();
  await dialog(page).getByRole("button", { name: /Check my budget math with live sources/ }).click();
  await page.locator(".sc-user-attachment-name").getByText("budget.md", { exact: true }).waitFor();
  assert.equal(await page.locator("ol.sc-sources a").count(), 1);
  const rawStorage = await page.evaluate(() => JSON.stringify({ ...sessionStorage, ...localStorage }));
  assert.ok(!rawStorage.includes("MUST_NOT_PERSIST_SNIPPET"));
});

test("Perplexity-style inline clickable [1] citation pills, XSS/code/math guards, live searching/reading/hop-2 progress, and mobile non-overflow", async (t) => {
  const page = await visitUrl(
    t,
    async () => {
      await freeOnlyGemmaRelay({ guest: 10, wallet: 25, only: true })();
      server.state.webSearch = {
        enabled: true,
        provider_name: "Starcast Search",
        privacy_url: "",
        max_results: 6,
        guest_daily_searches: 6,
        wallet_daily_searches: 20,
      };
      return "/?worker=" + encodeURIComponent(server.origin + "/bedrock");
    },
    1280,
    800,
  );
  const requests = [];
  const consoleErrors = [];
  const pageErrors = [];
  page.on("request", (req) => requests.push(req.url()));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });
  page.on("pageerror", (err) => pageErrors.push(String(err)));

  const msgBox = page.getByRole("textbox", { name: /^Message / });

  // Configure live progress sequence: searching -> reading -> hop-1 sources [1..2] -> hop-2 searching -> verifying -> expanded [1..4]
  server.state.webSearchTrigger = true;
  server.state.webSearchStatuses = [
    { stage: "searching", queries: ["stellar cli latest release"], hop: 1, delay: 220 },
    {
      stage: "reading",
      domains: ["github.com", "crates.io", "docs.rs"],
      count: 3,
      hop: 1,
      delay: 220,
    },
  ];
  const hop1Sources = [
    {
      index: 1,
      title: 'Stellar CLI 30.1.0 <script>alert("xss")</script>" onclick="alert(2)',
      url: "https://github.com/stellar/stellar-cli/releases",
      domain: "github.com",
    },
    {
      index: 2,
      title: "soroban-sdk on crates.io",
      url: "https://crates.io/crates/soroban-sdk",
      domain: "crates.io",
    },
    {
      index: 5,
      title: "Bad JS Link",
      url: "javascript:alert(1)",
      domain: "evil.test",
    },
    {
      index: 6,
      title: "Loopback SSRF",
      url: "http://127.0.0.1:8888/admin",
      domain: "127.0.0.1",
    },
    {
      index: 7,
      title: "Data URI",
      url: "data:text/html,<h1>pwn</h1>",
      domain: "data",
    },
    {
      index: 8,
      title: "IPv4-mapped IPv6 loopback",
      url: "http://[::ffff:127.0.0.1]/admin",
      domain: "::ffff:7f00:1",
    },
    {
      index: 9,
      title: "IPv4-mapped IPv6 metadata",
      url: "http://[::ffff:169.254.169.254]/latest/meta-data",
      domain: "::ffff:a9fe:a9fe",
    },
    {
      index: 10,
      title: "IPv6 fe80::/10 link-local",
      url: "http://[fe90::1]/secret",
      domain: "fe90::1",
    },
    {
      index: 11,
      title: "IPv6 NAT64 loopback",
      url: "http://[64:ff9b::127.0.0.1]/",
      domain: "64:ff9b::7f00:1",
    },
    {
      index: 12,
      title: "IPv6 6to4 loopback",
      url: "http://[2002:7f00:1::1]/",
      domain: "2002:7f00:1::1",
    },
  ];
  const hop2Sources = [
    ...hop1Sources,
    {
      index: 3,
      title: "soroban-sdk 30.0.0 docs.rs",
      url: "https://docs.rs/soroban-sdk/30.0.0",
      domain: "docs.rs",
    },
    {
      index: 4,
      title: "Rust 1.85 Release Notes",
      url: "https://blog.rust-lang.org/2025/02/20/Rust-1.85.0.html",
      domain: "blog.rust-lang.org",
    },
  ];
  server.state.webSearchSources = hop1Sources;
  server.state.webSearchHop2 = {
    statuses: [
      { stage: "searching", queries: ["soroban-sdk 30.0.0 rust msrv"], hop: 2, delay: 220 },
      { stage: "verifying", count: 4, hop: 2, delay: 180 },
    ],
    sources: hop2Sources,
  };
  server.state.reply = [
    "Stellar CLI 30.1.0 is live [1], pairing with soroban-sdk 30.0.0 [2] and Rust 1.85 [3, 4] plus adjacent pills [1][3].",
    "",
    "Unknown index [99] and unsafe indices [5], [6], [7], [8], [9], [10], [11], [12] stay plain text. Prices $5 and $10-$20 stay plain text.",
    "",
    "Math $a[1] + b[2] = c$ stays math, inline code `arr[1]` stays code, and [existing link [1]](https://example.org/manual) stays a single link.",
    "",
    "```js",
    "const first = arr[1]; // [2] in code block",
    "```",
  ].join("\n");

  await msgBox.fill("Check Stellar CLI release and soroban-sdk MSRV");
  await msgBox.press("Enter");

  // Live progress stages render smoothly across hop 1 and hop 2!
  await page.locator(".sc-progress").getByText('Searching "stellar cli latest release"…').waitFor();
  await page.locator(".sc-progress").getByText("Reading 3 pages (github.com, crates.io, docs.rs)…").waitFor();
  // Hop 1 sources render `[1..2]` before hop 2 expands them to `[1..4]`!
  await page.locator(".sc-progress").getByText('Searching again for "soroban-sdk 30.0.0 rust msrv"…').waitFor();
  await page.locator(".sc-progress").getByText("Verifying facts across 4 sources…").waitFor();
  await received(page);

  // Expanded hop-2 sources list has exactly the 4 safe HTTPS sources (5/6/7 dropped, 0 images).
  const sourceLinks = page.locator("ol.sc-sources a");
  assert.equal(await sourceLinks.count(), 4);
  assert.equal(await page.locator("ol.sc-sources img").count(), 0);

  // Inline clickable citation pills: [1], [2], [3, 4] -> (3, 4), [1][3] -> (1, 3) => 6 pills total!
  const prose = page.locator("article .sc-prose").first();
  const cites = prose.locator("a.sc-cite");
  assert.equal(await cites.count(), 6);
  assert.deepEqual(await cites.allTextContents(), ["1", "2", "3", "4", "1", "3"]);

  // Verify attributes & XSS escaping on pill [1].
  const cite1 = cites.nth(0);
  assert.equal(await cite1.getAttribute("href"), "https://github.com/stellar/stellar-cli/releases");
  assert.equal(await cite1.getAttribute("target"), "_blank");
  assert.equal(await cite1.getAttribute("rel"), "noopener noreferrer nofollow");
  const title1 = (await cite1.getAttribute("title")) ?? "";
  assert.ok(title1.includes("Stellar CLI 30.1.0") && title1.includes("github.com"));
  assert.equal(await cite1.getAttribute("onclick"), null);

  // Unknown [99] and unsafe [5]..[12] (incl. IPv4-mapped/fe90/NAT64/6to4 IPv6 SSRF) stay plain text!
  await prose
    .getByText(/Unknown index \[99\] and unsafe indices \[5\], \[6\], \[7\], \[8\], \[9\], \[10\], \[11\], \[12\] stay plain text\./)
    .waitFor();
  const { parseSafeHttpUrl } = await server.loadModule("/src/lib/freeTier.ts");
  for (const blocked of [
    "http://[::ffff:127.0.0.1]/",
    "http://[::ffff:169.254.169.254]/",
    "http://[::ffff:10.0.0.1]/",
    "http://[fe90::1]/",
    "http://[64:ff9b::127.0.0.1]/",
    "http://[2002:7f00:1::1]/",
    "http://224.0.0.1/",
  ]) {
    assert.equal(parseSafeHttpUrl(blocked), null, `Expected parseSafeHttpUrl to reject ${blocked}`);
  }
  assert.ok(parseSafeHttpUrl("https://developers.stellar.org/docs"));
  const allHrefs = await prose.locator("a").evaluateAll((els) => els.map((a) => a.getAttribute("href") || ""));
  assert.ok(allHrefs.every((h) => /^https:\/\//.test(h)), `Unsafe href leaked: ${allHrefs.join(", ")}`);
  assert.equal(await prose.locator("script").count(), 0);

  // Inline code, fenced code block, KaTeX math, and existing Markdown link NEVER contain `.sc-cite`!
  assert.equal(await prose.locator("code a.sc-cite").count(), 0);
  assert.equal(await prose.locator("pre a.sc-cite").count(), 0);
  assert.equal(await prose.locator(".katex a.sc-cite").count(), 0);
  assert.equal(await prose.locator('a[href="https://example.org/manual"] a.sc-cite').count(), 0);
  await prose.locator(".katex").first().waitFor();
  assert.equal(await prose.locator(":not(pre) > code").textContent(), "arr[1]");

  // Zero console errors, page errors, or external requests (strict CSP intact!).
  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);
  assert.ok(
    !requests.some((u) => !u.startsWith(server.origin) && !u.startsWith("http://127.0.0.1") && !u.startsWith("data:")),
    `Unexpected external request: ${requests.join(", ")}`,
  );

  // Desktop & phone viewport fit checks (zero horizontal overflow on 1280x800 and 390x844!).
  await fits(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);

  // Verify long live search/reading progress also never overflows on phone 390x844!
  server.state.webSearchHop2 = null;
  server.state.webSearchStatuses = [
    {
      stage: "reading",
      domains: ["developers.stellar.org", "github.com", "crates.io", "docs.rs"],
      count: 4,
      hop: 1,
      delay: 350,
    },
  ];
  server.state.reply = "Mobile check ok [1].";
  await msgBox.fill("Long mobile reading status test");
  await msgBox.press("Enter");
  await page.locator(".sc-progress").getByText(/Reading 4 pages/).waitFor();
  await fits(page);
  await received(page, 2);
  await fits(page);
});
