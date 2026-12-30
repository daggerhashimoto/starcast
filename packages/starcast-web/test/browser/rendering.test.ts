/** Replies travel through the test seller, encrypted stream and normal chat persistence. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { ElementContent, Root } from "hast";
import type { Locator, Page } from "playwright";
import { hasExcessiveBidi, hasRiskyRun } from "../../src/components/PlainText.js";
import { needsPlainText } from "../../src/components/markdownGuard.js";
import { remarkGuardAst, serializeMarkdown } from "../../src/components/markdownTree.js";
import { ZERO_USAGE } from "../../src/lib/metering.js";
import { button, closeSettings, context, forgive, net, openPage, openSettings, origin, receipts, send, startDemo, walletButton } from "./harness.js";

const workerUrl = /\/assets\/markdownWorker-[^/]+\.js$/;
const highlightUrl = /\/assets\/highlightWorker-[^/]+\.js$/;
const rendererUrl = /\/assets\/(RichText|markdownWorker|highlightWorker)-[^/]+\.js$/;
const fence = (value: string, language = "js") => "```" + language + "\n" + value + "\n```";
const squareTable = (size: number) => "| a ".repeat(size) + "|\n" + "| - ".repeat(size) + "|\n" + "a\n".repeat(size);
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
// Keep runs short enough to exercise the Markdown guards independently of text layout.
const stars = Array(10).fill("*".repeat(200)).join(" ");
const brackets = Array(10).fill("[".repeat(200)).join(" ");
const unicodeBidi = ["אя".repeat(65_000), "אé".repeat(30_000), "\u{1E900}a".repeat(30_000)];
// Break up long runs so only the direction changes can trigger the fallback.
const nonLetterBidi = [
  ("א\u0482".repeat(250) + " ").repeat(260),
  ("אⅠ".repeat(250) + " ").repeat(180),
  "א १ ".repeat(30_000),
  ("א\uE000".repeat(250) + " ").repeat(180),
  ("א\u0661".repeat(250) + " ").repeat(120),
  ("א\u06F1".repeat(250) + " ").repeat(120),
  ("א\u093E".repeat(250) + " ").repeat(96),
];
const arabicWithDigits = "**bold** " + "في هذا المثال نكتب الأرقام العربية من الصفر إلى التسعة بالترتيب التالي: ٠١٢٣٤٥٦٧٨٩. ".repeat(33);
const rtlProse = {
  Hebrew: "שָׁלוֹם, אֵיךְ אַתָּה הַיּוֹם? ".repeat(35),
  Arabic: "مَرْحَبًا، كَيْفَ حَالُكَ الْيَوْمَ؟ ".repeat(30),
};
const mark = "\u106B";
const riskyReplies = [
  mark.repeat(5_000),
  (mark.repeat(15) + " ").repeat(30),
  ("a" + mark.repeat(5)).repeat(150),
  ("a" + mark.repeat(10)).repeat(100),
  "\u1078".repeat(20_000),
  ("\u1078".repeat(1_500) + "x").repeat(14),
  "!".repeat(511) + "🪐" + "\u1078".repeat(3_585),
];
const riskyReasoning = mark.repeat(4_096);
const normalMarkdown = [
  "**Bold** and *italic* with [a link](https://example.com/).",
  "- First\n- Second",
  "Note[^1]\n\n[^1]: Footnote text.",
  "| A | B | C | D | E |\n| :- | -: | :-: | - | - |\n" + "| a | b | c | d | e |\n".repeat(20),
  "```\n" + stars + "\n```",
  "~~~\n" + brackets + "\n~~~",
];

function sellerReplies(...replies: (string | { text: string; reasoning: string })[]) {
  const seller = net.addSeller();
  seller.model.infer = async function* () {
    const reply = replies.shift();
    assert.ok(reply);
    const { text, reasoning } = typeof reply === "string" ? { text: reply } : reply;
    if (reasoning) yield { type: "delta", reasoning };
    yield { type: "delta", text };
    yield { type: "usage", ...ZERO_USAGE, input_tokens: 1, output_tokens: 1, reasoning_tokens: reasoning ? 1 : 0 };
    yield { type: "done", finish_reason: "stop" };
  };
}

async function checkChunks(container: Locator, text: string, maxLength = 512) {
  assert.equal(await container.textContent(), text);
  const chunks = container.locator(":scope > div.plain-chunk");
  const parts = await chunks.allTextContents();
  assert.equal(parts.join(""), text);
  for (const part of parts) {
    assert.ok(part.length > 0 && part.length <= maxLength);
    assert.doesNotMatch(part, /\p{Cs}/u, "Chunk split a surrogate pair");
  }
  const style = await chunks.first().evaluate(chunk => {
    const css = getComputedStyle(chunk);
    return [css.display, css.contentVisibility, css.containIntrinsicSize];
  });
  assert.deepEqual(style.slice(0, 2), ["block", "auto"]);
  assert.match(style[2]!, /^auto /);
  return parts;
}

async function recordHighlights(page: Page) {
  await page.evaluate(() => {
    const post = Worker.prototype.postMessage;
    Worker.prototype.postMessage = function (data: { language?: string; value: string }) {
      if (data.language) performance.mark("highlight", { detail: [data.language, data.value.length] });
      post.call(this, data);
    };
  });
  return () => page.evaluate(() => performance.getEntriesByName("highlight").map(mark => (mark as PerformanceMark).detail));
}

describe("reply rendering", () => {
  test("WRK-02: counts direction changes across neutral text and controls before skipping fences", () => {
    for (const rtl of ["\u0590", "א", "\u08ff", "\ufb1d", "\ufdff", "\ufe70", "\ufefc",
      "\u{10800}", "\u{10D3A}", "\u{10D3F}", "\u{10FFF}", "\u{1E800}", "\u{1E900}", "\u{1EFFF}"]) {
      const limit = rtl + (" -- A09z ... " + rtl).repeat(250);
      assert.ok(!hasExcessiveBidi(limit));
      assert.ok(hasExcessiveBidi(limit + "1"));
      assert.ok(!hasExcessiveBidi(rtl.repeat(50_000)));
    }
    for (const ltr of ["я", "é", "Ω", "漢", "अ", "\u1078", "\u{10400}", "\u0482", "Ⅰ", "१", "\uE000", "\u{F0000}",
      "\u0600", "\u0661", "\u066B", "\u06DD", "\u06F1", "\u0891", "\u08E2", "\u093E", "\u0903",
      "\u{10D30}", "\u{10D39}", "\u{10D40}", "\u{10D49}", "\u{10E7E}"]) {
      const limit = "א" + (" " + ltr + " א").repeat(250);
      assert.ok(!hasExcessiveBidi(limit));
      assert.ok(hasExcessiveBidi(limit + ltr));
      assert.ok(needsPlainText(fence(limit + ltr)));
    }
    for (const text of unicodeBidi) assert.ok(hasExcessiveBidi(text));
    for (const text of nonLetterBidi) {
      assert.ok(!hasRiskyRun(text));
      assert.ok(hasExcessiveBidi(text));
      assert.ok(needsPlainText(text));
    }
    const atLimit = "א" + "aא".repeat(250);
    for (const neutral of ["\u00a0", "\u0301", "\u20dd", "\u0085", "\u200d", ...Object.values(rtlProse)]) {
      assert.ok(!hasExcessiveBidi(atLimit + neutral));
    }
    for (const control of ["\u202a", "\u202e", "\u2066", "\u2069", "\u200e", "\u200f", "\u061c"]) {
      assert.ok(!hasExcessiveBidi(control.repeat(100)));
      assert.ok(needsPlainText(fence(control.repeat(101))));
    }
    assert.ok(!needsPlainText("Hello שלום world. مرحبا بالعالم!"));
    assert.ok(!needsPlainText(arabicWithDigits));
    assert.ok(needsPlainText("| Heading |\n| --- |\n| " + "אa".repeat(251) + " |"));
  });

  test("WRK-08/10: bound complex runs, mark stacks and marks per word, even inside fences", () => {
    for (const char of ["\u1078", "🪐"]) {
      const limit = char.repeat(1_500);
      assert.ok(!hasRiskyRun(limit));
      assert.ok(hasRiskyRun(limit + char));
      assert.ok(hasRiskyRun(limit + mark));
      assert.ok(needsPlainText(fence(limit + char)));
    }
    const fullRun = "\u1078".repeat(1_500);
    const fullMarks = ("a" + mark.repeat(5)).repeat(120);
    assert.ok(!hasRiskyRun(mark.repeat(12)));
    assert.ok(hasRiskyRun(mark.repeat(13)));
    assert.ok(!hasRiskyRun(fullMarks));
    for (const separator of ["x", "漢", "𠀀", "あ", "ア", "한", "。", "！"]) {
      assert.ok(!hasRiskyRun(separator.repeat(2_000)));
      assert.ok(!hasRiskyRun(fullRun + separator));
      assert.ok(hasRiskyRun(fullRun + separator + "\u1078"));
      assert.ok(hasRiskyRun(fullMarks + separator + mark));
    }
    for (const space of [" ", "\n", "\u00a0"]) {
      assert.ok(!hasRiskyRun(fullRun + space + fullRun));
      assert.ok(!hasRiskyRun(fullMarks + space + fullMarks));
      assert.ok(!hasRiskyRun(mark.repeat(12) + space + mark.repeat(12)));
    }
    for (const text of [...riskyReplies, riskyReasoning]) {
      assert.ok(hasRiskyRun(text));
      assert.ok(needsPlainText(fence(text)));
    }
    assert.ok(!needsPlainText("See https://example.com/" + "a".repeat(600)));
  });

  test("limits quote, list and indentation depth without counting markers in prose or sibling items", () => {
    const limit = "x ".repeat(250_000);
    assert.ok(!needsPlainText(limit));
    assert.ok(needsPlainText(limit + "x"));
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
    assert.ok(!needsPlainText(("!".repeat(199) + " ").repeat(2_500)));
    const blocks = "> a\n\n".repeat(4_000);
    assert.ok(!needsPlainText(blocks));
    assert.ok(needsPlainText(blocks + "> a"));
    const definition = '[r]: /url "' + "x ".repeat(9_996) + '"'; // 20,000 characters after the colon.
    assert.ok(!needsPlainText(definition + "\n\n" + "[r] ".repeat(5)));
    assert.ok(needsPlainText(definition + "\n\n" + "[r] ".repeat(6)));
    assert.ok(needsPlainText("[r] ".repeat(6) + "\n\n" + definition));
    assert.ok(needsPlainText(('[r]: /url "' + "x ".repeat(4_496) + '"\n').repeat(6) + "\n" + "[r] ".repeat(6)));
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
      await reply.getByRole("img", { name: "Encrypted", exact: true }).waitFor();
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

  const bidi = "אa".repeat(80_000);
  const bidiReplies = [bidi, fence(bidi, "c"), "אa".repeat(251), ...unicodeBidi];
  for (const [name, replies] of [
    ["WRK-02: alternating Unicode prose and code", bidiReplies],
    ["WRK-02: alternating RTL and non-letter LTR characters", nonLetterBidi],
    ["WRK-08: combining marks and unspaced runs", riskyReplies],
  ] as const) {
    test(name + " bypass Markdown and stay responsive after reload", async () => {
      sellerReplies(...replies);
      const page = await openPage();
      const requests: string[] = [];
      page.on("request", request => {
        if (rendererUrl.test(request.url())) requests.push(request.url());
      });
      await startDemo(page);
      for (const [i, text] of replies.entries()) {
        const start = performance.now();
        const reply = await send(page, "Example " + i);
        await checkChunks(reply.locator('.plain-text[dir="auto"]'), text);
        await page.getByLabel("Message", { exact: true }).fill("Still responsive");
        assert.ok(performance.now() - start < 2_000, "Example " + i + " took at least 2s");
      }
      const start = performance.now();
      await page.reload();
      await button(page, "Example 0").click();
      const plain = page.locator('[data-role="assistant"] .plain-text');
      await plain.nth(replies.length - 1).waitFor();
      assert.deepEqual(await plain.allTextContents(), replies);
      for (const [i, text] of replies.entries()) await checkChunks(plain.nth(i), text);
      assert.ok(performance.now() - start < 2_000, "Reopening the chat took at least 2s");
      assert.deepEqual(requests, []);
    });
  }

  for (const [name, reasoning, maxLength] of [
    ["WRK-04: long reasoning", '"'.repeat(200_000), 2_048],
    ["WRK-08: 4,096 combining marks in reasoning", riskyReasoning, 512],
  ] as const) {
    test(name + " opens quickly and preserves the full text", async () => {
      sellerReplies({ text: "**Answer**", reasoning });
      const page = await openPage();
      await startDemo(page);
      const reply = await send(page, "Show reasoning");
      await reply.locator(".markdown strong").waitFor();
      const details = reply.locator("details.reasoning");
      const start = performance.now();
      await details.locator("summary").click();
      const parts = await checkChunks(reply.locator('details.reasoning[open] > div[dir="auto"]'), reasoning, maxLength);
      assert.equal(parts[0]!.length, maxLength);
      const inset = await details.locator(".plain-chunk").first().evaluate(chunk => {
        const css = getComputedStyle(chunk);
        return [css.borderTopWidth, css.paddingTop, css.marginTop];
      });
      assert.deepEqual(inset, ["0px", "0px", "0px"]);
      await page.getByLabel("Message", { exact: true }).fill("Still responsive");
      assert.ok(performance.now() - start < 2_000, "Opening reasoning took at least 2s");
    });
  }

  test("WRK-09: ordinary plain replies only split above 32,768 UTF-16 units", async () => {
    // Punctuation triggers the Markdown fallback, but each run is safe to lay out.
    const limit = ("!".repeat(255) + " ").repeat(128);
    sellerReplies(limit, limit + "x");
    const page = await openPage();
    await startDemo(page);
    const plain = (await send(page, "At limit")).locator(".plain-text");
    assert.equal(await plain.textContent(), limit);
    assert.equal(await plain.locator("*").count(), 0);
    await checkChunks((await send(page, "Over limit")).locator(".plain-text"), limit + "x", 2_048);
  });

  test("WRK-09: wide unhighlighted code scrolls and keeps exactly one row per source line", async () => {
    const samples = [[18, 300], [120, 300], [55, 700]].map(([lines, width]) =>
      Array.from({ length: lines }, (_, i) => ("line " + i + " ").padEnd(width, "x")).join("\n"));
    sellerReplies(...samples.map(text => fence(text, "")));
    const page = await openPage();
    // Keep all 120 rows in view so content-visibility measures real lines, not offscreen estimates.
    await page.setViewportSize({ width: 1440, height: 3600 });
    await startDemo(page);
    for (const text of samples) {
      const reply = await send(page, "Wide code " + text.length);
      const pre = reply.locator(".markdown .code-block pre");
      const code = pre.locator("code:not(.hljs)");
      assert.equal(await code.textContent(), text);
      if (text.length < 32_768) {
        assert.equal(await code.locator(".plain-chunk").count(), 0);
      } else {
        const parts = await checkChunks(code, text, 2_048);
        assert.ok(parts.slice(0, -1).every(part => part.endsWith("\n")));
      }
      const layout = await pre.evaluate(el => {
        const css = getComputedStyle(el);
        const height = el.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
        el.scrollLeft = el.scrollWidth;
        return {
          lines: Math.round(height / parseFloat(css.lineHeight)),
          width: el.clientWidth, scrollWidth: el.scrollWidth, scrolled: el.scrollLeft,
          chunksWide: [...el.querySelectorAll(".plain-chunk")].every(chunk => chunk.clientWidth > el.clientWidth),
        };
      });
      assert.equal(layout.lines, text.split("\n").length);
      assert.ok(layout.scrollWidth > 1800 && layout.scrollWidth > layout.width && layout.scrolled > 0);
      assert.ok(layout.chunksWide);
    }
  });

  test("WRK-09: ordinary reasoning stays intact and huge paragraphs split between words", async () => {
    const paragraph = "The seller checks the payment before sending a reply. ".repeat(100);
    const samples = [paragraph, paragraph.repeat(7)];
    sellerReplies(...samples.map(reasoning => ({ text: "**Answer**", reasoning })));
    const page = await openPage();
    await startDemo(page);
    for (const text of samples) {
      const reply = await send(page, "Reasoning " + text.length);
      await reply.locator("details.reasoning summary").click();
      const content = reply.locator('details.reasoning[open] > div[dir="auto"]');
      if (text === paragraph) {
        assert.equal(await content.textContent(), text);
        assert.equal(await content.locator(".plain-chunk").count(), 0);
      } else {
        const parts = await checkChunks(content, text, 2_048);
        assert.ok(parts.slice(0, -1).every(part => /[ \t]$/.test(part)));
      }
    }
  });

  test("WRK-02: ordinary Arabic with native digits retains bold Markdown", async () => {
    sellerReplies(arabicWithDigits);
    const page = await openPage();
    await startDemo(page);
    const reply = await send(page, "Arabic with digits");
    assert.equal(await reply.locator(".markdown strong").textContent(), "bold");
    assert.ok((await reply.locator(".markdown").textContent())!.includes("٠١٢٣٤٥٦٧٨٩"));
  });

  test("WRK-02/10: ordinary multilingual paragraphs retain bold text and links", async () => {
    const samples = {
      ...rtlProse,
      Chinese: "今天我们一起去公园散步。".repeat(50),
      Japanese: "日本語の文章を読みます。".repeat(50),
      Hindi: "आज मौसम अच्छा है और बच्चे खेल रहे हैं। ".repeat(30),
      Tamil: "இன்று வானிலை நன்றாக இருக்கிறது. ".repeat(35),
      Bengali: "আজকের আবহাওয়া খুব সুন্দর। ".repeat(40),
      Burmese: "ဒီနေ့ ရာသီဥတု သာယာပါတယ်။ ".repeat(48),
      Thai: "วันนี้อากาศดีมาก เราไปเดินเล่นกัน ".repeat(35),
      unspacedBurmese: "ဒီနေ့ရာသီဥတုသာယာပါတယ်။".repeat(54),
      unspacedThai: "วันนี้อากาศดีมากเราไปเดินเล่นกัน".repeat(37),
    };
    const href = "https://example.com/";
    sellerReplies(...Object.entries(samples).map(([name, text]) => `**${name}** ${text} [link](${href})`));
    const page = await openPage();
    await startDemo(page);
    for (const [name, text] of Object.entries(samples)) {
      const reply = await send(page, name);
      assert.equal(await reply.locator(".markdown strong").textContent(), name);
      assert.equal(await reply.locator(".markdown a").getAttribute("href"), href);
      assert.ok((await reply.locator(".markdown").textContent())!.includes(text));
    }
  });

  test("WRK-10: one-line JSON, base64 and long signed links retain Markdown formatting", async () => {
    const json = JSON.stringify({ data: "x".repeat(1_013) });
    const base64 = "QUJD".repeat(200);
    const href = "https://example.com/file?expires=123&signature=".padEnd(600, "a");
    sellerReplies([fence(json, "json"), fence(base64, ""), `[Download](${href})`].join("\n\n"));
    const page = await openPage();
    await startDemo(page);
    const reply = await send(page, "Show data");
    assert.equal(await reply.locator(".markdown a").getAttribute("href"), href);
    assert.deepEqual(await reply.locator(".markdown pre code").allTextContents(), [json, base64]);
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

  test("both same-origin workers load lazily under the shipped CSP and render only safe GFM", async () => {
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
    const scripts: Promise<string>[] = [];
    page.on("response", response => {
      if (response.url().endsWith(".js")) scripts.push(response.text());
    });
    await page.addInitScript(() => {
      document.addEventListener("securitypolicyviolation", event => {
        document.documentElement.dataset.cspViolation = event.effectiveDirective;
      });
    });
    await page.goto(origin);
    await page.getByRole("group", { name: "Get started" }).waitFor();
    const policy = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
    assert.match(policy!, /(^|; )script-src 'self';/);
    assert.ok(scripts.length > 0);
    for (const script of await Promise.all(scripts)) {
      assert.doesNotMatch(script, /js-stellar-sdk|FREIGHTER_EXTERNAL|registerLanguage/);
    }
    await startDemo(page);
    assert.ok(!requests.some(url => rendererUrl.test(url)));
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
    assert.equal(await content.locator("pre .hljs-keyword").textContent(), "const");
    assert.equal(await content.locator("pre b").count(), 0);
    for (const url of [workerUrl, highlightUrl]) {
      const workers = requests.filter(request => url.test(request));
      assert.equal(workers.length, 1);
      assert.equal(new URL(workers[0]!).origin, origin);
      assert.ok(page.workers().some(worker => worker.url() === workers[0]));
    }
    assert.equal(await page.locator("html").getAttribute("data-csp-violation"), null);
  });

  test("formulas are set by KaTeX, which loads with the first of them, with its fonts from this site", async () => {
    sellerReplies(
      "It costs $5, or $10-$20 for two. **$0.08** in · **$0.45** out.",
      [
        "Inline $e^{i\\pi} + 1 = 0$ and \\(a_1*b_1*c_1\\), for $5 each.",
        "$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$",
        "\\[\n\\sum_{k=1}^n k = \\frac{n(n+1)}{2}\n\\]",
        "- in a list: $x_1$ and $x_2$",
        "| Term | Cost |\n| - | - |\n| $y^2$ | $5 |",
        "Code: `$PATH$` and\n\n```sh\necho $A$B$\n```",
        "Broken: $\\frac{1$ and $\\nosuchcommand{x}$",
        "\\(\\href{javascript:alert(1)}{x}\\) \\(\\includegraphics{https://evil.example/x.png}\\)",
      ].join("\n\n"),
    );
    const page = await openPage();
    const requests: string[] = [];
    page.on("request", request => requests.push(request.url()));
    const katex = () => requests.filter(url => /katex|MathExpr/i.test(url));
    await startDemo(page);
    const prices = await send(page, "Prices");
    await prices.locator(".markdown strong").first().waitFor();
    assert.equal(await prices.locator(".markdown").textContent(), "It costs $5, or $10-$20 for two. $0.08 in · $0.45 out.");
    assert.equal(await prices.locator(".math, .math-raw").count(), 0);
    assert.deepEqual(katex(), []);

    const reply = await send(page, "Formulas");
    const content = reply.locator(".markdown");
    await content.locator(".math .katex-html").nth(6).waitFor();
    assert.equal(await content.locator("div.math .katex-display").count(), 2);
    assert.deepEqual(await content.locator("p > span.math annotation").allTextContents().then(all => all.slice(0, 2)), ["e^{i\\pi} + 1 = 0", "a_1*b_1*c_1"]);
    assert.equal(await content.locator("li .katex").count(), 2);
    assert.equal(await content.locator("td .katex").count(), 1);
    assert.equal(await content.locator("td").last().textContent(), "$5");
    assert.match((await content.locator("p").first().textContent())!, /for \$5 each\.$/);
    assert.equal(await content.locator("p > code").textContent(), "$PATH$");
    assert.equal(await content.locator("pre code").textContent(), "echo $A$B$");
    assert.ok((await content.locator(".math-raw").allTextContents()).includes("$\\frac{1$"));
    assert.equal(await content.locator(".math a, .math img, .markdown em").count(), 0);
    const fonts = await page.evaluate(async () => {
      await document.fonts.ready;
      return [...document.fonts].filter(font => font.family.startsWith("KaTeX") && font.status === "loaded").length;
    });
    assert.ok(fonts > 0);
    const files = katex().filter(url => url.endsWith(".woff2"));
    assert.ok(files.length > 0 && files.every(url => url.startsWith(`${origin}/assets/`)));
    assert.ok(requests.every(url => !url.includes("evil.example")));
    const { height, right, width } = await content.locator("div.math").first().evaluate(el => {
      const box = el.querySelector(".katex-html")!.getBoundingClientRect();
      return { height: box.height, right: box.right, width: window.innerWidth };
    });
    assert.ok(height > 20 && right <= width);
  });

  test("WRK-01: large C fences never reach highlight.js and smaller expensive code cannot block chat", async () => {
    const large = "function a".repeat(4_999);
    const slow = "function a".repeat(1_500);
    const small = "int answer = 42;";
    sellerReplies(Array(5).fill(fence(large, "c")).join("\n\n"), fence(slow, "c"), fence(small, "c"));
    const page = await openPage();
    const jobs = await recordHighlights(page);
    await startDemo(page);
    const start = performance.now();
    const reply = await send(page, "Large C files");
    const plain = reply.locator("pre > code:not(.hljs)");
    await plain.nth(4).waitFor();
    assert.deepEqual(await plain.allTextContents(), Array(5).fill(large));
    await checkChunks(plain.first(), large, 2_048);
    assert.deepEqual(await jobs(), []);
    assert.ok(!page.workers().some(worker => highlightUrl.test(worker.url())));
    assert.ok(performance.now() - start < 2_000, "Five large fences took at least 2s");

    const interactive = performance.now();
    const slowReply = await send(page, "Expensive C");
    await page.waitForFunction(() => performance.getEntriesByName("highlight").length > 0);
    await page.getByLabel("Message", { exact: true }).fill("Still responsive");
    assert.equal(await slowReply.locator("pre code").textContent(), slow);
    assert.ok(performance.now() - interactive < 2_000, "Highlighting blocked the composer");
    const next = await send(page, "Small C");
    assert.equal(await next.locator("pre code.hljs").textContent(), small);
    assert.deepEqual(await jobs(), [["c", slow.length], ["c", small.length]]);
  });

  test("WRK-01: 20k per block and 40k per reply include nested code and reset on the next reply", async () => {
    const full = "//" + " x".repeat(9_999);
    const small = "const ok = true;";
    const nested = fence(full).replace(/^/gm, "> ");
    const text = [fence(full + "x"), nested, fence(full), fence(small)].join("\n\n");
    sellerReplies(text, fence(small));
    const page = await openPage();
    const jobs = await recordHighlights(page);
    await startDemo(page);
    const reply = await send(page, "Code budget");
    await reply.locator("pre code.hljs").nth(1).waitFor();
    const next = await send(page, "Fresh budget");
    assert.equal(await next.locator("pre code.hljs").textContent(), small);
    assert.equal(await reply.locator("blockquote pre code.hljs").textContent(), full);
    assert.deepEqual(await reply.locator("pre code:not(.hljs)").allTextContents(), [full + "x", small]);
    assert.deepEqual(await jobs(), [["js", 20_000], ["js", 20_000], ["js", small.length]]);
  });

  test("WRK-06: excessive highlighted HTML, prototype keys and unknown languages stay plain", async () => {
    const dense = "1; ".repeat(6_000); // More than 200,000 characters of highlighted markup.
    const code = 'const example = "<b>literal</b>";';
    const invalid = ["constructor", "__proto__", "unknown"].map(language => fence(code, language));
    sellerReplies([fence(dense), ...invalid, fence(code)].join("\n\n"));
    const page = await openPage();
    const jobs = await recordHighlights(page);
    await startDemo(page);
    const reply = await send(page, "Dense tokens");
    await reply.locator(".code-block").last().locator("pre code.hljs").waitFor();
    const plain = reply.locator("pre code:not(.hljs)");
    assert.deepEqual(await plain.allTextContents(), [dense, code, code, code]);
    assert.equal(await plain.first().locator(".plain-chunk").count(), 0);
    assert.equal(await reply.locator("pre b").count(), 0);
    assert.equal((await jobs()).length, 5);
  });

  test("WRK-07: only the latest 64 failed highlight inputs are remembered", async () => {
    const blocks = Array.from({ length: 65 }, (_, i) => fence(String(i), "unknown"));
    sellerReplies([...blocks, blocks[1], blocks[0], fence("const end = 1;")].join("\n\n"));
    const page = await openPage();
    const jobs = await recordHighlights(page);
    await startDemo(page);
    const reply = await send(page, "Failure limit");
    await reply.locator("pre code.hljs").waitFor();
    assert.equal(await reply.locator("pre code:not(.hljs)").count(), 67);
    // Input 1 is cached. Input 0 was evicted, so exactly one of the two is retried.
    assert.equal((await jobs()).length, 65 + 1 + 1);
  });

  test("the worker rejects over-deep and over-budget trees without disrupting other replies", async () => {
    // Each allowed list marker produces both a list and a listItem in the tree.
    const text = "- ".repeat(32) + "nested";
    assert.ok(!needsPlainText(text));
    const large = "x ".repeat(125_000) + "x";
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

  test("WRK-01: streaming keeps the previous tree, queues only the latest text and highlights only the final code", async () => {
    const pieces = ["**First**\n\n```js\nconst x = 1;", " // one", " two", " three", " four", "\n```\n\n**Last**"];
    net.addSeller().model.infer = async function* () {
      for (const text of pieces) yield { type: "delta", text };
      yield { type: "usage", ...ZERO_USAGE, input_tokens: 1, output_tokens: pieces.length };
      yield { type: "done", finish_reason: "stop" };
    };
    const page = await openPage();
    const jobs = await recordHighlights(page);
    await startDemo(page);
    await page.evaluate(() => {
      // The harness buffers the seller's encrypted SSE response. Deliver it one frame at a time.
      const request = window.fetch;
      window.fetch = async (...args) => {
        const response = await request(...args);
        if (!response.url.endsWith("/infer")) return response;
        const frames = (await response.text()).split("\n\n").filter(Boolean);
        let next = 0;
        const body = new ReadableStream({
          async pull(controller) {
            const frame = frames[next++];
            if (frame === undefined) return controller.close();
            controller.enqueue(new TextEncoder().encode(frame + "\n\n"));
            if (next === 1) await new Promise(resolve => window.addEventListener("continue-stream", resolve, { once: true }));
            else await new Promise(resolve => setTimeout(resolve, 45));
          },
        });
        return new Response(body, { headers: response.headers });
      };
      // Hold the second job while subsequent deltas update the same message.
      const post = Worker.prototype.postMessage;
      let calls = 0;
      Worker.prototype.postMessage = function (data: { text?: string }) {
        if (data.text === undefined) return post.call(this, data);
        performance.mark("parse", { detail: data.text });
        if (++calls === 2) window.addEventListener("resume-parse", () => post.call(this, data), { once: true });
        else post.call(this, data);
      };
    });
    await page.getByLabel("Message", { exact: true }).fill("Stream");
    await button(page, "Send").click();
    const preview = page.locator('[data-status="streaming"] .markdown');
    assert.equal(await preview.locator("pre code:not(.hljs)").textContent(), "const x = 1;");
    assert.deepEqual(await jobs(), []);
    assert.ok(!page.workers().some(worker => highlightUrl.test(worker.url())));
    await page.evaluate(() => window.dispatchEvent(new Event("continue-stream")));
    const reply = page.locator('[data-role="assistant"][data-status="complete"]');
    assert.equal(await reply.locator(".markdown strong").textContent(), "First");
    assert.deepEqual(await jobs(), []);
    await page.evaluate(() => window.dispatchEvent(new Event("resume-parse")));
    await reply.locator(".markdown").getByText("Last", { exact: true }).waitFor();
    const code = "const x = 1; // one two three four";
    assert.equal(await reply.locator("pre code.hljs").textContent(), code);
    assert.deepEqual(await jobs(), [["js", code.length]]);
    const posted = await page.evaluate(() =>
      performance.getEntriesByName("parse").map(entry => (entry as PerformanceMark).detail));
    assert.equal(posted.length, 3);
    assert.equal(posted[0], pieces[0]);
    assert.equal(posted.at(-1), pieces.join(""));
  });

  test("WRK-03: two-second worker downloads do not consume the execution budget of three queued replies", async () => {
    const labels = ["First", "Second", "Third"];
    sellerReplies(...labels.map(label => `**${label}**\n\n` + fence(`const ${label} = 1;`)));
    const page = await openPage();
    const loads: string[] = [];
    for (const url of [workerUrl, highlightUrl]) {
      await page.route(url, async route => {
        loads.push(route.request().url());
        await new Promise(resolve => setTimeout(resolve, 2_000));
        await route.continue();
      });
    }
    await startDemo(page);
    const replies = [];
    for (const label of labels) replies.push(await send(page, label));
    for (const [i, reply] of replies.entries()) {
      assert.equal(await reply.locator(".markdown strong").textContent(), labels[i]);
      assert.equal(await reply.locator("pre code.hljs").textContent(), `const ${labels[i]} = 1;`);
    }
    assert.equal(loads.length, 2);
  });

  for (const [name, url] of [["markdownWorker", workerUrl], ["highlightWorker", highlightUrl]] as const) {
    const highlighting = name === "highlightWorker";
    const code = 'const example = "<b>literal</b>";';
    const text = highlighting ? fence(code) : "**Too slow**";
    const plain = highlighting ? "pre > code:not(.hljs)" : ".plain-text";

    test(`WRK-03: ${name} gets ten seconds to signal readiness and can retry the same input`, async () => {
      sellerReplies(text, text);
      const page = await openPage();
      await page.clock.install();
      await page.route(url, route => route.fulfill({
        contentType: "application/javascript",
        body: 'self.onmessage = () => console.error("Job sent before ready");',
      }), { times: 1 });
      await startDemo(page);
      const [loading, reply] = await Promise.all([
        page.waitForEvent("worker", worker => url.test(worker.url())),
        send(page, "No handshake"),
      ]);
      const closed = loading.waitForEvent("close");
      await page.clock.runFor(9_000);
      assert.ok(page.workers().includes(loading));
      await page.clock.runFor(1_100);
      await closed;
      const next = await send(page, "Retry");
      assert.equal(await next.locator(highlighting ? "pre code.hljs" : ".markdown strong").textContent(),
        highlighting ? code : "Too slow");
      assert.equal(await reply.locator(plain).textContent(), highlighting ? code : text);
    });

    test(`WRK-03: terminates a busy ${name} after 1.5s, remembers the input and recovers`, async () => {
      sellerReplies(text, highlighting ? fence("const ok = true;") : "**Recovered**");
      const page = await openPage();
      // Stall a real worker after its handshake. The next request gets the production chunk.
      await page.route(url, route => route.fulfill({
        contentType: "application/javascript",
        body: `self.onmessage = () => {
          console.info("worker busy");
          const until = performance.now() + 5000;
          while (performance.now() < until) {}
        };
        self.postMessage({ type: "ready" });`,
      }), { times: 1 });
      await startDemo(page);
      // Chromium may delay the debugger's 'close' event. Measure the actual terminate() call.
      await page.evaluate(highlight => {
        const post = Worker.prototype.postMessage;
        const terminate = Worker.prototype.terminate;
        Worker.prototype.postMessage = function (data: { language?: string }) {
          if (Boolean(data.language) === highlight) performance.mark("job");
          post.call(this, data);
        };
        Worker.prototype.terminate = function () {
          terminate.call(this);
          performance.measure("terminated", "job");
        };
      }, highlighting);
      const started = page.waitForEvent("worker", worker => url.test(worker.url()));
      const busy = page.waitForEvent("console", message => message.text() === "worker busy");
      const [slow, , reply] = await Promise.all([started, busy, send(page, "Slow worker")]);
      const closed = slow.waitForEvent("close");
      await reply.getByRole("button", { name: /Inspect receipt/ }).click();
      await button(receipts(page), "Close drawer").click();
      await page.getByLabel("Message", { exact: true }).fill("Still interactive");
      assert.equal(await page.evaluate(() => performance.getEntriesByName("terminated").length), 0);
      const elapsed = await page.waitForFunction(() => performance.getEntriesByName("terminated")[0]?.duration);
      const ms = await elapsed.jsonValue();
      assert.ok(ms >= 1_490 && ms < 2_000, `Worker terminated after ${ms}ms`);
      assert.equal(await reply.locator(plain).textContent(), highlighting ? code : text);
      await button(page, "New chat").click();
      await button(page, "Slow worker").click();
      const next = await send(page, "Next turn");
      assert.equal(await next.locator(highlighting ? "pre code.hljs" : ".markdown strong").textContent(),
        highlighting ? "const ok = true;" : "Recovered");
      assert.equal(await reply.locator(plain).textContent(), highlighting ? code : text);
      assert.equal(await reply.locator("pre b").count(), 0);
      assert.equal(await page.evaluate(() => performance.getEntriesByName("job").length), 2);
      assert.ok(page.workers().some(worker => worker !== slow && url.test(worker.url())));
      await closed;
    });
  }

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

  for (const chunk of ["RichText", "markdownWorker", "highlightWorker"]) {
    test(`a 404 loading ${chunk} preserves the reply, receipts and follow-up turns`, async () => {
      const code = 'const example = "<b>literal</b>";';
      const text = `**Example**\n\n\`\`\`js\n${code}\n\`\`\``;
      // Retrying identical input distinguishes a load failure from a cached rejection.
      sellerReplies(text, chunk === "RichText" ? "**Next turn**" : text);
      const page = await openPage();
      const url = new RegExp(`/assets/${chunk}-[^/]+\\.js$`);
      await page.route(url, (route) => route.fulfill({ status: 404, body: "Not Found" }), { times: 1 });
      await startDemo(page);
      const [missing, reply] = await Promise.all([page.waitForResponse(url), send(page, "Show code")]);
      assert.equal(missing.status(), 404);
      await reply.getByRole("button", { name: /Inspect receipt/ }).click();
      await button(receipts(page), "Close drawer").click();
      const next = await send(page, "Try again");
      if (chunk === "RichText") {
        assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
        assert.equal(await next.locator(".plain-text").textContent(), "**Next turn**");
        forgive(new RegExp(`(Failed to load resource: .*404|Failed to fetch dynamically imported module: ).*/assets/${chunk}-`));
      } else {
        assert.equal(await next.locator(".markdown strong").textContent(), "Example");
        assert.equal(await next.locator("pre code.hljs").textContent(), code);
        if (chunk === "markdownWorker") {
          assert.equal(await reply.locator('.plain-text[dir="auto"]').textContent(), text);
        } else {
          assert.equal(await reply.locator(".markdown strong").textContent(), "Example");
          assert.equal(await reply.locator("pre > code:not(.hljs)").textContent(), code);
        }
      }
      assert.equal(await page.locator("pre b").count(), 0);
      assert.ok(await page.locator("#root .composer").isVisible());
    });
  }

  test("the root fallback explains Freighter recovery and reloads in either theme", async () => {
    const page = await openPage();
    for (const theme of ["dark", "light"]) {
      if (theme === "light") {
        await (await openSettings(page)).getByRole("switch", { name: "Light theme", checked: false }).click();
        await closeSettings(page);
      }
      // Fail a drawer layout effect outside the message boundaries, for this document only.
      await page.evaluate(() => {
        HTMLDialogElement.prototype.showModal = () => { throw new Error("Test drawer failure"); };
      });
      await walletButton(page).click();
      const alert = page.getByRole("alert");
      await alert.getByText(/Reloading clears this tab’s Freighter signing key.*Reconnect and open Receipts.*Review refund options.*waiting period/).waitFor();
      assert.equal(await page.locator("html").getAttribute("data-theme"), theme);
      await button(alert, "Reload page").click();
      await page.getByRole("group", { name: "Get started" }).waitFor();
    }
    forgive(/Test drawer failure/);
  });
});
