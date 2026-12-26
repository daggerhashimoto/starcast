/** Replies travel through the test seller, encrypted stream and normal chat persistence. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { needsPlainText } from "../../src/components/markdownGuard.js";
import { remarkGuardAst } from "../../src/components/RichText.js";
import { ZERO_USAGE } from "../../src/lib/metering.js";
import { button, forgive, net, openPage, receipts, send, startDemo, walletButton } from "./harness.js";

const squareTable = (size: number) => "|a".repeat(size) + "|\n" + "|-".repeat(size) + "|\n" + "a\n".repeat(size);
const attacks = [
  "x[^1]\n\n[^1]: " + "- ".repeat(900),
  "x[^1]\n\n[^1]: " + "> ".repeat(1800),
  squareTable(1_000),
  squareTable(2_000),
  "**".repeat(10_000) + "a" + "**".repeat(10_000),
  "[".repeat(50_000) + "a" + "]".repeat(50_000),
  "*a _a ".repeat(2_000) + "x" + " _a*".repeat(2_000),
  ">".repeat(2500),
  "- ".repeat(1200),
  "> ".repeat(1800),
  Array.from({ length: 40 }, (_, i) => "  ".repeat(i) + "- x").join("\n"),
];
const stars = "*".repeat(2_000);
const brackets = "[".repeat(2_000);
const normalMarkdown = [
  "**Bold** and *italic* with [a link](https://example.com/).",
  "- First\n- Second",
  "Note[^1]\n\n[^1]: Footnote text.",
  "| A | B | C | D | E |\n| :- | -: | :-: | - | - |\n" + "| a | b | c | d | e |\n".repeat(20),
  "```\n" + stars + "\n```",
  "~~~\n" + brackets + "\n~~~",
];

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
    assert.ok(needsPlainText("intro\n\uFEFF" + ">".repeat(33)));
    assert.ok(!needsPlainText("- sibling\n  - child\n".repeat(100)));
    assert.ok(!needsPlainText("ordinary text " + "> - ".repeat(100)));
  });

  test("filters pathological replies before parsing and leaves ordinary Markdown alone", () => {
    for (const [i, text] of attacks.entries()) assert.ok(needsPlainText(text), `Example ${i + 1}`);
    for (const text of normalMarkdown) assert.ok(!needsPlainText(text));
  });

  test("counts chained definitions, block prefixes and indentation together", () => {
    assert.ok(!needsPlainText("[^a]: ".repeat(32) + "ok"));
    assert.ok(needsPlainText("[^a]: ".repeat(32) + "- too deep"));
    assert.ok(needsPlainText("> [^a]: [^b]: " + "1) ".repeat(30)));
    assert.ok(needsPlainText("[^a]: " + "\t".repeat(16) + "- too deep"));
    for (const [definition, limit] of [["[^a]: note", 200], ["[a]: /url", 500]] as const) {
      const allowed = (definition + "\n\n").repeat(limit);
      assert.ok(!needsPlainText(allowed));
      assert.ok(needsPlainText(allowed + "> " + definition));
    }
  });

  test("bounds padded cells across tables and stops at block boundaries", () => {
    const header = Array(100).fill("a").join("|");
    const rule = Array(100).fill(":--:").join(" | ");
    const half = header + "\n" + rule + "\n" + "x\n".repeat(99);
    const full = half + "\n" + half;
    assert.ok(!needsPlainText(full));
    assert.ok(needsPlainText(full + "x"));
    assert.ok(!needsPlainText(full + "# Heading\nx"));
    assert.ok(needsPlainText(header + "|a\n" + rule + " | -"));
    assert.ok(needsPlainText("|".repeat(101)));
    assert.ok(needsPlainText(full + "\n> | A |\n> -\n> x"));
  });

  test("limits delimiters by paragraph and message, skipping only matching fenced code", () => {
    const paragraph = "*_~[]".repeat(200);
    const full = (paragraph + "\r\n \t\r\n").repeat(20);
    assert.ok(!needsPlainText(full));
    assert.ok(needsPlainText(full + "~"));
    assert.ok(needsPlainText(paragraph + "\n["));
    for (const fence of ["````", "~~~~"]) {
      const other = fence === "~~~~" ? "````" : "~~~~";
      const code = ["   " + fence + "md", fence.slice(1), other, fence + " still code", stars, brackets, squareTable(1000)];
      const fenced = [...code, "  " + fence + fence + "\t"].join("\n");
      assert.ok(!needsPlainText(fenced));
      assert.ok(needsPlainText(fenced + "\n" + stars));
    }
    assert.ok(needsPlainText("    ```\n" + stars));
    assert.ok(needsPlainText("```a`b\n" + stars));
  });

  test("the iterative remark guard bounds depth, node count and padded table size", () => {
    const guard = remarkGuardAst();
    const error = { message: "Markdown structure exceeds safe rendering limits" };
    let tree: Parameters<typeof guard>[0] = { type: "text" };
    for (let i = 0; i < 64; i++) tree = { type: "blockquote", children: [tree] };
    guard(tree);
    assert.throws(() => guard({ type: "root", children: [tree] }), error);
    guard({ type: "root", children: Array(19_999).fill({ type: "text" }) });
    assert.throws(() => guard({ type: "root", children: Array(20_000).fill({ type: "text" }) }), error);
    const cell = { type: "tableCell" };
    const rows = Array(200).fill({ type: "tableRow", children: [cell] });
    guard({ type: "table", children: rows });
    rows.push({ type: "tableRow", children: Array(100).fill(cell) });
    assert.throws(() => guard({ type: "table", children: rows }), error);
  });

  test("encrypted pathological replies bypass Markdown entirely, including when the chat is reopened", async () => {
    sellerReplies(...attacks, normalMarkdown.join("\n\n"));
    const page = await openPage();
    let markdownRequests = 0;
    page.on("request", (request) => {
      if (/\/assets\/RichText-.*\.js$/.test(request.url())) markdownRequests++;
    });
    await startDemo(page);
    for (const [i, text] of attacks.entries()) {
      const start = performance.now();
      const reply = await send(page, `Example ${i + 1}`);
      assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
      assert.ok(performance.now() - start < 2_000, `Example ${i + 1} took at least 2s`);
      await reply.getByText("E2EE", { exact: true }).waitFor();
      assert.equal(markdownRequests, 0);
    }
    const start = performance.now();
    await page.reload();
    await button(page, "Example 1").click();
    const plain = page.locator('#root [data-role="assistant"] .plain-text');
    await plain.last().waitFor();
    assert.deepEqual(await plain.allTextContents(), attacks);
    assert.ok(performance.now() - start < 2_000, "Reopening the chat took at least 2s");
    assert.equal(markdownRequests, 0);
    const next = await send(page, "One more");
    const markdown = next.locator(".markdown");
    assert.equal(await markdown.locator("strong").textContent(), "Bold");
    assert.equal(await markdown.locator("em").textContent(), "italic");
    assert.equal(await markdown.locator("a").getAttribute("href"), "https://example.com/");
    assert.deepEqual(await markdown.locator("ul li").allTextContents(), ["First", "Second"]);
    assert.match((await markdown.locator("[data-footnotes]").textContent())!, /Footnote text\./);
    assert.equal(await markdown.locator("table thead th").count(), 5);
    assert.equal(await markdown.locator("table tbody tr").count(), 20);
    assert.deepEqual(await markdown.locator("pre code").allTextContents(), [stars, brackets]);
    assert.ok(markdownRequests > 0);
  });

  test("an over-deep parsed tree falls back to plain text for just that reply", async () => {
    // Each allowed list marker produces both a list and a listItem in the tree.
    const text = "- ".repeat(32) + "nested";
    assert.ok(!needsPlainText(text));
    sellerReplies("**Ready**", text, "**Still working**");
    const page = await openPage();
    await startDemo(page);
    const first = await send(page, "Start");
    await first.locator(".markdown strong").waitFor();
    const reply = await send(page, "Nested lists");
    assert.equal(await reply.locator(".plain-text").textContent(), text);
    const next = await send(page, "Continue");
    assert.equal(await next.locator(".markdown strong").textContent(), "Still working");
    forgive(/Markdown structure exceeds safe rendering limits/);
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
