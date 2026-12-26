/** Replies travel through the test seller, encrypted stream and normal chat persistence. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ElementContent, Root } from "hast";
import { needsPlainText } from "../../src/components/markdownGuard.js";
import { remarkGuardAst, serializeMarkdown } from "../../src/components/markdownTree.js";
import { ZERO_USAGE } from "../../src/lib/metering.js";
import { button, context, forgive, net, openPage, origin, receipts, send, startDemo, walletButton } from "./harness.js";

const workerUrl = /\/assets\/markdownWorker-[^/]+\.js$/;
const squareTable = (size: number) => "|a".repeat(size) + "|\n" + "|-".repeat(size) + "|\n" + "a\n".repeat(size);
const emphasis = "**".repeat(10_000) + "a" + "**".repeat(10_000);
const nestedBrackets = "[".repeat(50_000) + "a" + "]".repeat(50_000);
const listFence = "- a\n  ```\n\n";
const attacks = [
  "x[^1]\n\n[^1]: " + "- ".repeat(900),
  "x[^1]\n\n[^1]: " + "> ".repeat(1800),
  squareTable(1_000),
  squareTable(2_000),
  emphasis,
  nestedBrackets,
  "*a _a ".repeat(2_000) + "x" + " _a*".repeat(2_000),
  ">".repeat(2500),
  "- ".repeat(1200),
  "> ".repeat(1800),
  Array.from({ length: 40 }, (_, i) => "  ".repeat(i) + "- x").join("\n"),
  listFence + emphasis,
  "<pre>\n```\n</pre>\n\n" + emphasis,
  listFence + nestedBrackets,
  "http://a.b/" + "?!.,:".repeat(24_000) + "x",
  "[1]: https://a.b/" + '"'.repeat(100_000) + "\n\n" + ("[1] ".repeat(400) + "\n\n").repeat(3),
  "> a\n\n".repeat(10_000),
  "a\n=\n".repeat(12_500),
];
const boldList = Array.from({ length: 250 }, (_, i) => `- **Item ${i}** details`).join("\n");
const snakeTable = "| One | Two | Three |\n| :- | :-: | -: |\n" + "| col_one_name | col_two_name | col_three_name |\n".repeat(200);
const indentedCode = "    const a_b = [x * y];\n".repeat(150);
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
    for (const text of [...normalMarkdown, boldList, snakeTable, indentedCode]) assert.ok(!needsPlainText(text));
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

  test("limits delimiters by line, paragraph and message, skipping only matching fenced code", () => {
    const line = "*[]*".repeat(50);
    const paragraph = (line + "\r\n").repeat(10);
    const full = (paragraph + " \t\r\n").repeat(10);
    assert.ok(!needsPlainText(full));
    assert.ok(needsPlainText(full + "~"));
    assert.ok(needsPlainText(line + "_"));
    assert.ok(needsPlainText(paragraph + "["));
    for (const fence of ["````", "~~~~"]) {
      const other = fence === "~~~~" ? "````" : "~~~~";
      const code = ["   " + fence + "md", fence.slice(1), other, fence + " still code", stars, brackets, squareTable(1000)];
      const fenced = [...code, "  " + fence + fence + "\t"].join("\n");
      assert.ok(!needsPlainText(fenced));
      assert.ok(needsPlainText(fenced + "\n" + stars));
    }
    assert.ok(needsPlainText("    ```\n" + stars));
    assert.ok(needsPlainText("```a`b\n" + stars));
    for (const tag of ["PRE", "style", "script", "textarea"]) {
      const raw = `<${tag} class=x>\n~~~\n</${tag}>\n\n`;
      assert.ok(needsPlainText(raw + brackets));
      assert.ok(!needsPlainText(raw + "```\n" + brackets));
    }
    assert.ok(needsPlainText("1. item\n\n   ~~~\n\n" + stars));
    assert.ok(needsPlainText("<!--\n```\n-->\n\n" + brackets));
    assert.ok(needsPlainText("<div>\n```\n</div>\n\n" + stars));
    assert.ok(!needsPlainText("- item\n\n```\n" + stars));
  });

  test("limits punctuation runs, flat blocks and reference expansion independently", () => {
    for (const prefix of ["http://a.b/", "https://a.b/", "www.a.b/", "plain "]) {
      assert.ok(!needsPlainText(prefix + "?".repeat(199)));
      assert.ok(needsPlainText(prefix + "?!.,:".repeat(40) + "x"));
    }
    assert.ok(needsPlainText("www.a.b/path" + ";".repeat(201)));
    assert.ok(!needsPlainText(("!".repeat(199) + "a").repeat(2_500)));
    const blocks = "> a\n\n".repeat(4_000);
    assert.ok(!needsPlainText(blocks));
    assert.ok(needsPlainText(blocks + "> a"));
    const definition = "[r]:" + "x".repeat(20_000);
    assert.ok(!needsPlainText(definition + "\n\n" + "[r] ".repeat(5)));
    assert.ok(needsPlainText(definition + "\n\n" + "[r] ".repeat(6)));
    assert.ok(needsPlainText("[r] ".repeat(6) + "\n\n" + definition));
    assert.ok(needsPlainText(("[r]:" + "x".repeat(9_000) + "\n").repeat(6) + "\n" + "[r] ".repeat(6)));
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

  test("the remark guard charges resolved URLs and titles in either definition order", () => {
    const guard = remarkGuardAst();
    const definition = { type: "definition", identifier: "Some label", url: "x".repeat(49_999), title: "t" };
    const link = { type: "linkReference", identifier: "some\t LABEL" };
    const image = { type: "imageReference", identifier: "Some label" };
    const footnote = { type: "footnoteReference", identifier: "SOME LABEL" };
    guard({ type: "root", children: [link, definition, image] });
    const children = [link, image, footnote, definition];
    assert.throws(() => guard({ type: "root", children }), /Markdown structure/);
    assert.throws(() => guard({ type: "root", children: children.reverse() }), /Markdown structure/);
    const second = { ...definition, identifier: "other", title: "tt" };
    assert.throws(() => guard({ type: "root", children: [
      link, definition, second, { ...image, identifier: "other" },
    ] }), /Markdown structure/);
  });

  test("serialization strips source metadata, unknown tags, image URLs and arbitrary attributes", () => {
    const href = "https://example.com/";
    const text = { type: "text", value: "Read", data: { private: "unused" } } as const;
    const tree = serializeMarkdown({ type: "root", children: [
      { type: "element", tagName: "script", properties: {}, children: [text] },
      { type: "comment", value: "ignored" },
      { type: "element", tagName: "img", properties: { alt: "image", src: href }, children: [] },
      { type: "element", tagName: "a", properties: { href: "data:text/html,test" }, children: [text] },
      { type: "element", tagName: "a", properties: { href, id: "danger", style: "display:none" }, children: [text],
        position: { start: { line: 1, column: 1 }, end: { line: 1, column: 5 } } },
    ] });
    assert.deepEqual(tree, [
      { t: "text", v: "image" },
      { t: "el", tag: "span", c: [{ t: "text", v: "Read" }] },
      { t: "el", tag: "a", props: { href }, c: [{ t: "text", v: "Read" }] },
    ]);
  });

  test("the worker bounds HAST depth, width and text plus URLs before structured cloning", () => {
    let node: ElementContent = { type: "text", value: "x" };
    for (let i = 0; i < 63; i++) node = { type: "element", tagName: "em", properties: {}, children: [node] };
    serializeMarkdown({ type: "root", children: [node] });
    const deep: Root = {
      type: "root", children: [{ type: "element", tagName: "p", properties: {}, children: [node] }],
    };
    assert.throws(() => serializeMarkdown(deep), /Markdown structure/);
    const many: Root = { type: "root", children: Array(19_999).fill({ type: "text", value: "a" }) };
    assert.equal(serializeMarkdown(many).length, 19_999);
    many.children.push({ type: "text", value: "" });
    assert.throws(() => serializeMarkdown(many), /Markdown structure/);
    const href = "https://a.b/";
    const full: Root = { type: "root", children: [
      { type: "element", tagName: "a", properties: { href }, children: [] },
      { type: "text", value: "a".repeat(250_000 - href.length) },
    ] };
    serializeMarkdown(full);
    full.children.push({ type: "element", tagName: "img", properties: { alt: "x" }, children: [] });
    assert.throws(() => serializeMarkdown(full), /Markdown structure/);
  });

  test("encrypted pathological replies bypass Markdown entirely, including when the chat is reopened", async () => {
    sellerReplies(...attacks, normalMarkdown.join("\n\n"));
    const page = await openPage();
    let markdownRequests = 0;
    page.on("request", (request) => {
      if (/\/assets\/RichText-.*\.js$/.test(request.url()) || workerUrl.test(request.url())) markdownRequests++;
    });
    await startDemo(page);
    for (const [i, text] of attacks.entries()) {
      const start = performance.now();
      const reply = await send(page, `Example ${i + 1}`);
      assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
      await page.getByLabel("Message", { exact: true }).fill("Still responsive");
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
    assert.equal(markdownRequests, 2);
  });

  test("FIN-01: long lists, snake_case tables and indented code stay rich", async () => {
    sellerReplies(boldList, snakeTable, indentedCode);
    const page = await openPage();
    await startDemo(page);
    const list = await send(page, "Long list");
    const items = list.locator(".markdown ul li strong");
    assert.equal(await items.last().textContent(), "Item 249");
    assert.equal(await items.count(), 250);
    const table = await send(page, "Long table");
    const rows = table.locator('.markdown-table[tabindex="0"] table tbody tr');
    assert.equal(await rows.last().locator("td").nth(1).textContent(), "col_two_name");
    assert.equal(await rows.count(), 200);
    assert.equal(await rows.first().locator("td").last().evaluate(cell => getComputedStyle(cell).textAlign), "right");
    const code = await send(page, "Indented code");
    assert.equal(await code.locator(".markdown .code-block pre code").textContent(), "const a_b = [x * y];\n".repeat(150).trimEnd());
    assert.equal(page.workers().filter(worker => workerUrl.test(worker.url())).length, 1);
  });

  test("the same-origin worker loads lazily under the shipped CSP and renders only safe GFM", async () => {
    const code = 'const text = "<b>literal</b>";';
    sellerReplies([
      "**Fish &amp; Chips &copy; &semi; &notit;** and ~~old~~",
      "[Web](https://example.com/) [local](/path) [other](javascript:alert%281%29)",
      "![Image alt](/pixel.png) <img src='/pixel.png'>",
      "<script>bad()</script>",
      "- [x] Done\n- [ ] Pending",
      "4. First",
      "```js\n" + code + "\n```",
    ].join("\n\n"));
    const page = await context.newPage();
    const requests: string[] = [];
    page.on("request", request => requests.push(request.url()));
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", event => {
        document.documentElement.dataset.cspViolation = event.effectiveDirective;
      });
    });
    await page.goto(origin);
    await button(page, "Start Private Chat in 10s").waitFor();
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    assert.match(policy!, /(^|; )script-src 'self';/);
    await startDemo(page);
    assert.ok(!requests.some(url => /\/assets\/(RichText|markdownWorker)-/.test(url)));
    const reply = await send(page, "GFM");
    const content = reply.locator(".markdown");
    assert.equal(await content.locator("strong").textContent(), "Fish & Chips © ; &notit;");
    assert.equal(await content.locator("del").textContent(), "old");
    assert.equal(await content.locator("a").getAttribute("href"), "https://example.com/");
    assert.equal(await content.locator("a").getAttribute("rel"), "noreferrer noopener");
    assert.equal(await content.locator("a").getAttribute("target"), "_blank");
    assert.deepEqual(await content.locator("p span").allTextContents(), ["local", "other"]);
    assert.match((await content.textContent())!, /Image alt/);
    assert.equal(await content.locator("img, script, b").count(), 0);
    assert.ok(!requests.some(url => url.endsWith("/pixel.png")));
    const checks = content.locator("ul.contains-task-list li.task-list-item input[type=checkbox][disabled][readonly]");
    assert.equal(await checks.count(), 2);
    assert.ok(await checks.first().isChecked());
    assert.ok(!await checks.last().isChecked());
    assert.equal(await content.locator("ol").getAttribute("start"), "4");
    assert.equal(await content.locator("pre code.hljs").textContent(), code);
    const workers = requests.filter(url => workerUrl.test(url));
    assert.equal(workers.length, 1);
    assert.equal(new URL(workers[0]!).origin, origin);
    assert.equal(await page.locator("html").getAttribute("data-csp-violation"), null);
  });

  test("the worker rejects over-deep and over-budget trees without disrupting other replies", async () => {
    // Each allowed list marker produces both a list and a listItem in the tree.
    const text = "- ".repeat(32) + "nested";
    assert.ok(!needsPlainText(text));
    const large = "x".repeat(250_001);
    assert.ok(!needsPlainText(large));
    sellerReplies("**Ready**", text, large, "**Still working**");
    const page = await openPage();
    const workers: string[] = [];
    page.on("worker", worker => workers.push(worker.url()));
    await startDemo(page);
    const first = await send(page, "Start");
    await first.locator(".markdown strong").waitFor();
    const reply = await send(page, "Nested lists");
    const long = await send(page, "Long text");
    const next = await send(page, "Continue");
    assert.equal(await next.locator(".markdown strong").textContent(), "Still working");
    // Check after the queue drained so the initial pending fallback cannot yield a false positive.
    assert.equal(await reply.locator(".plain-text").textContent(), text);
    assert.equal(await long.locator(".plain-text").textContent(), large);
    assert.equal(workers.filter(url => workerUrl.test(url)).length, 1);
  });

  test("streaming keeps the previous tree and only queues the latest text", async () => {
    const pieces = ["**First**", " one", " two", " three", " four", " **Last**"];
    net.addSeller().model.infer = async function* () {
      for (const text of pieces) yield { type: "delta", text };
      yield { type: "usage", ...ZERO_USAGE, input_tokens: 1, output_tokens: pieces.length };
      yield { type: "done", finish_reason: "stop" };
    };
    const page = await openPage();
    await startDemo(page);
    await page.evaluate(() => {
      // The harness buffers the seller's encrypted SSE response. Deliver it one frame at a time.
      const request = window.fetch;
      window.fetch = async (...args) => {
        const response = await request(...args);
        if (!response.url.endsWith("/infer")) return response;
        const frames = (await response.text()).split("\n\n").filter(Boolean);
        const body = new ReadableStream({
          async start(controller) {
            for (const [i, frame] of frames.entries()) {
              controller.enqueue(new TextEncoder().encode(frame + "\n\n"));
              if (i === 0) await new Promise(resolve => window.addEventListener("continue-stream", resolve, { once: true }));
              else await new Promise(resolve => setTimeout(resolve, 45));
            }
            controller.close();
          },
        });
        return new Response(body, { headers: response.headers });
      };
      // Hold the second job while subsequent deltas update the same message.
      const post = Worker.prototype.postMessage;
      let calls = 0;
      Worker.prototype.postMessage = function (data: { text: string }) {
        performance.mark("parse", { detail: data.text });
        if (++calls === 2) window.addEventListener("resume-parse", () => post.call(this, data), { once: true });
        else post.call(this, data);
      };
    });
    await page.getByLabel("Message", { exact: true }).fill("Stream");
    await button(page, "Send").click();
    await page.locator('[data-status="streaming"] .markdown strong').waitFor();
    await page.evaluate(() => window.dispatchEvent(new Event("continue-stream")));
    const reply = page.locator('[data-role="assistant"][data-status="complete"]');
    assert.equal(await reply.locator(".markdown").textContent(), "First");
    await page.evaluate(() => window.dispatchEvent(new Event("resume-parse")));
    await reply.locator(".markdown").getByText("Last", { exact: true }).waitFor();
    const posted = await page.evaluate(() =>
      performance.getEntriesByName("parse").map(entry => (entry as PerformanceMark).detail));
    assert.equal(posted.length, 3);
    assert.equal(posted[0], pieces[0]);
    assert.equal(posted.at(-1), pieces.join(""));
  });

  test("terminates a busy worker after 1.5s, remembers the failed reply and recovers on the next turn", async () => {
    const text = "**Too slow**";
    sellerReplies(text, "**Recovered**");
    const page = await openPage();
    // Stall a real worker's event loop. The next request receives the actual production chunk.
    await page.route(workerUrl, route => route.fulfill({
      contentType: "application/javascript",
      body: `self.onmessage = () => {
        console.info("parser busy");
        const until = performance.now() + 5000;
        while (performance.now() < until) {}
      }`,
    }), { times: 1 });
    await startDemo(page);
    // Chromium may delay the debugger's 'close' event. Measure the actual terminate() call.
    await page.evaluate(() => {
      const post = Worker.prototype.postMessage;
      const terminate = Worker.prototype.terminate;
      Worker.prototype.postMessage = function (data: unknown) {
        performance.mark("parse");
        post.call(this, data);
      };
      Worker.prototype.terminate = function () {
        terminate.call(this);
        performance.measure("terminated", "parse");
      };
    });
    const started = page.waitForEvent("worker", worker => workerUrl.test(worker.url()));
    const busy = page.waitForEvent("console", message => message.text() === "parser busy");
    const [slow, , reply] = await Promise.all([started, busy, send(page, "Slow parse")]);
    const closed = slow.waitForEvent("close");
    await reply.getByRole("button", { name: /Inspect receipt/ }).click();
    await button(receipts(page), "Close drawer").click();
    await page.getByLabel("Message", { exact: true }).fill("Still interactive");
    assert.equal(await page.evaluate(() => performance.getEntriesByName("terminated").length), 0);
    const elapsed = await page.waitForFunction(() => performance.getEntriesByName("terminated")[0]?.duration);
    const ms = await elapsed.jsonValue();
    assert.ok(ms >= 1_490 && ms < 2_000, `Worker terminated after ${ms}ms`);
    assert.equal(await reply.locator(".plain-text").textContent(), text);
    await button(page, "New chat").click();
    await button(page, "Slow parse").click();
    const next = await send(page, "Next turn");
    assert.equal(await next.locator(".markdown strong").textContent(), "Recovered");
    assert.equal(await reply.locator(".plain-text").textContent(), text);
    assert.ok(page.workers().some(worker => worker !== slow && workerUrl.test(worker.url())));
    await closed;
  });

  test("a messageerror only affects its own reply even when two turns arrive together", async () => {
    const bad = "**Unreadable**";
    sellerReplies(bad, "**Other reply**", "**Recovered**");
    const page = await openPage();
    await startDemo(page);
    // Suspense can commit the second reply first. Fail the intended message in either order.
    await page.evaluate(text => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (data: { text: string }) {
        if (data.text !== text) return post.call(this, data);
        this.dispatchEvent(new MessageEvent("messageerror", { cancelable: true }));
        performance.mark("messageerror");
      };
    }, bad);
    const failed = await send(page, "First");
    const other = await send(page, "Second");
    await page.waitForFunction(() => performance.getEntriesByName("messageerror").length > 0);
    assert.equal(await other.locator(".markdown strong").textContent(), "Other reply");
    const next = await send(page, "Third");
    assert.equal(await next.locator(".markdown strong").textContent(), "Recovered");
    assert.equal(await failed.locator(".plain-text").textContent(), bad);
  });

  for (const chunk of ["RichText", "markdownWorker", "common"]) {
    test(`a 404 loading ${chunk} preserves the reply, receipts and follow-up turns`, async () => {
      const code = 'const example = "<b>literal</b>";';
      const text = `**Example**\n\n\`\`\`js\n${code}\n\`\`\``;
      sellerReplies(text, "**Next turn**");
      const page = await openPage();
      const url = new RegExp(`/assets/${chunk}-[^/]+\\.js$`);
      await page.route(url, (route) => route.fulfill({ status: 404, body: "Not Found" }), { times: 1 });
      await startDemo(page);
      const [missing, reply] = await Promise.all([page.waitForResponse(url), send(page, "Show code")]);
      assert.equal(missing.status(), 404);
      await reply.getByRole("button", { name: /Inspect receipt/ }).click();
      await button(receipts(page), "Close drawer").click();
      const next = await send(page, "Try again");
      if (chunk === "markdownWorker") {
        assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
        assert.equal(await next.locator(".markdown strong").textContent(), "Next turn");
      } else if (chunk === "RichText") {
        assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
        assert.equal(await next.locator(".plain-text").textContent(), "**Next turn**");
      } else {
        assert.equal(await reply.locator(".markdown strong").textContent(), "Example");
        assert.equal(await reply.locator("pre > code:not(.hljs)").textContent(), code);
        assert.equal(await reply.locator("pre b").count(), 0);
        assert.equal(await next.locator(".markdown strong").textContent(), "Next turn");
      }
      assert.ok(await page.locator("#root .composer").isVisible());
      if (chunk !== "markdownWorker") {
        forgive(new RegExp(`(Failed to load resource: .*404|Failed to fetch dynamically imported module: ).*/assets/${chunk}-`));
      }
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
