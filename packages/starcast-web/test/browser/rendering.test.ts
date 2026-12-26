/** Replies travel through the test seller, encrypted stream and normal chat persistence. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { needsPlainText } from "../../src/components/markdownGuard.js";
import { ZERO_USAGE } from "../../src/lib/metering.js";
import { button, forgive, net, openPage, receipts, send, startDemo, walletButton } from "./harness.js";

function sellerReplies(...replies: string[]) {
  const seller = net.addSeller();
  seller.model.infer = async function* () {
    const text = replies.shift();
    assert.ok(text);
    yield { type: "delta", text };
    yield { type: "usage", ...ZERO_USAGE, input_tokens: 1, output_tokens: 1 };
    yield { type: "done", finish_reason: "stop" };
  };
}

describe("reply rendering", () => {
  test("limits quote, list and indentation depth without counting markers in prose or sibling items", () => {
    assert.ok(!needsPlainText("x".repeat(500_000)));
    assert.ok(needsPlainText("x".repeat(500_001)));
    for (const marker of [">", "> ", ">  ", "- ", "+ ", "* ", "12. ", "3)\t"]) {
      assert.ok(!needsPlainText(marker.repeat(32) + "ok"));
      assert.ok(needsPlainText("intro\r\n" + marker.repeat(33) + "too deep"));
    }
    assert.ok(needsPlainText("> - ".repeat(17) + "mixed"));
    assert.ok(needsPlainText("\t".repeat(17) + "1. deep"));
    assert.ok(needsPlainText(" ".repeat(65) + "> deep"));
    assert.ok(needsPlainText(Array.from({ length: 33 }, (_, i) => " ".repeat(i) + "- item").join("\n")));
    assert.ok(needsPlainText(Array.from({ length: 32 }, (_, i) => "> " + "  ".repeat(i) + "- item").join("\r\n")));
    assert.ok(needsPlainText("\uFEFF" + ">".repeat(1800)));
    assert.ok(!needsPlainText("- sibling\n  - child\n".repeat(100)));
    assert.ok(!needsPlainText("ordinary text " + "> - ".repeat(100)));
  });

  test("deep replies bypass Markdown entirely, including when the chat is reopened", async () => {
    const attacks = [
      ">".repeat(2500),
      "- ".repeat(1200),
      "> ".repeat(1800),
      Array.from({ length: 40 }, (_, i) => "  ".repeat(i) + "- x").join("\n"),
    ];
    sellerReplies(...attacks, "**Still working**");
    const page = await openPage();
    let markdownRequests = 0;
    page.on("request", (request) => {
      if (/\/assets\/RichText-.*\.js$/.test(request.url())) markdownRequests++;
    });
    await startDemo(page);
    for (const [i, text] of attacks.entries()) {
      const reply = await send(page, `Example ${i + 1}`);
      assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
    }
    assert.equal(markdownRequests, 0);
    await page.reload();
    await button(page, "Example 1").click();
    const plain = page.locator('#root [data-role="assistant"] .plain-text');
    await plain.last().waitFor();
    assert.deepEqual(await plain.allTextContents(), attacks);
    assert.equal(markdownRequests, 0);
    const next = await send(page, "One more");
    await next.locator(".markdown strong").getByText("Still working").waitFor();
  });

  for (const chunk of ["RichText", "common"]) {
    test(`a 404 loading ${chunk} preserves the reply, receipts and follow-up turns`, async () => {
      const code = 'const example = "<b>literal</b>";';
      const text = `**Example**\n\n\`\`\`js\n${code}\n\`\`\``;
      sellerReplies(text, "**Next turn**");
      const page = await openPage();
      const url = new RegExp(`/assets/${chunk}-[^/]+\\.js$`);
      await page.route(url, (route) => route.fulfill({ status: 404, body: "Not Found" }));
      await startDemo(page);
      const [missing, reply] = await Promise.all([page.waitForResponse(url), send(page, "Show code")]);
      assert.equal(missing.status(), 404);
      await reply.getByRole("button", { name: /Inspect receipt/ }).click();
      await button(receipts(page), "Close drawer").click();
      const next = await send(page, "Try again");
      if (chunk === "RichText") {
        assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
        assert.equal(await next.locator(".plain-text").textContent(), "**Next turn**");
      } else {
        assert.equal(await reply.locator(".markdown strong").textContent(), "Example");
        assert.equal(await reply.locator("pre > code:not(.hljs)").textContent(), code);
        assert.equal(await reply.locator("pre b").count(), 0);
        assert.equal(await next.locator(".markdown strong").textContent(), "Next turn");
      }
      assert.ok(await page.locator("#root .composer").isVisible());
      forgive(new RegExp(`(Failed to load resource: .*404|Failed to fetch dynamically imported module: ).*/assets/${chunk}-`));
    });
  }

  test("the root fallback explains Freighter recovery and reloads in either theme", async () => {
    const page = await openPage();
    for (const theme of ["dark", "light"]) {
      if (theme === "light") await button(page, "Switch to light theme").click();
      // Fail a drawer layout effect outside the message boundaries, for this document only.
      await page.evaluate(() => {
        HTMLDialogElement.prototype.showModal = () => { throw new Error("Test drawer failure"); };
      });
      await walletButton(page).click();
      const alert = page.getByRole("alert");
      await alert.getByText(/Reloading clears Freighter’s in-memory session key.*Reclaim Channel.*waiting period/).waitFor();
      assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
      await button(alert, "Reload page").click();
      await button(page, "Start Private Chat in 10s").waitFor();
    }
    forgive(/Test drawer failure/);
  });
});
