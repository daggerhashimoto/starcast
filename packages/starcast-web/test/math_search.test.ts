/** What the Markdown worker does before and after it parses, and what may come from a web search. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createRemarkCitationsPlugin } from "../src/lib/citations.js";
import { MAX_TEX, MAX_TOTAL_TEX, type MdastNode, createRemarkMathPlugin, extractMathTokens } from "../src/lib/math.js";
import { parseSafeHttpUrl, parseSearchProgress, parseWebSearchInfo, readWebSources } from "../src/lib/web_search.js";

const formulas = (text: string) => extractMathTokens(text).tokens.map(({ tex, display }) => [tex, display]);
const text = (value: string): MdastNode => ({ type: "text", value });
const node = (type: string, ...children: MdastNode[]): MdastNode => ({ type, children });

describe("formulas in a reply", () => {
  test("all four ways to write one are found", () => {
    assert.deepEqual(formulas("Inline $a_1 + b_1$ and \\(x*y*z\\), then\n\n$$\n\\int_0^1 x^2\\,dx\n$$\n\nand \\[e^{i\\pi} = -1\\]"), [
      ["a_1 + b_1", false],
      ["x*y*z", false],
      ["\\int_0^1 x^2\\,dx", true],
      ["e^{i\\pi} = -1", true],
    ]);
    assert.deepEqual(formulas("$5x + 1$ and $2^{10} = 1024$, $n$-th"), [["5x + 1", false], ["2^{10} = 1024", false], ["n", false]]);
    assert.deepEqual(formulas("$a \\$ b$"), [["a \\$ b", false]]);
    assert.deepEqual(formulas("> $$\n> a\n> + b\n> $$"), [["a\n+ b", true]]);
  });

  test("money stays money", () => {
    for (const price of [
      "It costs $5.",
      "Between $10-$20, or $10–$20",
      "$0.08 in · $0.45 out",
      "$1.50/$2.50 per million",
      "You pay $5 and get $10 back",
      "from $5, or 5$ in cash",
      "$5k to $10k, $3M and $1,000.50",
      "**$5** or **$10**, ($5) or ($10), \"$5\" vs \"$10\"",
      "Escaped \\$5 and \\$10$",
      "US$5 and US$10",
      "$ 5 $",
      "$HOME and $PATH_X",
      "$$",
      "$$$$",
    ]) {
      const found = extractMathTokens(price);
      assert.deepEqual(found.tokens, [], price);
      assert.equal(found.text, price);
    }
  });

  test("code and links are left alone", () => {
    for (const literal of [
      "`$x$` and ``a ` $y$``",
      "```sh\necho $A$B$\n$$\n```",
      "~~~\n\\[x\\]\n~~~",
      "```\nnever closed $x$",
      "https://example.com/?a=$x$&b=$y$",
      "$a `code$` b",
    ]) assert.deepEqual(extractMathTokens(literal).tokens, [], literal);
    assert.deepEqual(formulas("`$no$` but $yes$\n```\n$no$\n```\n$again$"), [["yes", false], ["again", false]]);
    // Half a formula, as it looks while a reply comes in.
    assert.deepEqual(formulas("So $$\\frac{1}{2"), []);
    assert.deepEqual(formulas("$a\nb$"), []);
  });

  test("hostile replies take no longer than others, and long formulas stay as they are", () => {
    const size = 200_000;
    for (const unit of ["$", "$$ ", "\\(", "\\[", "$a ", "`", "` `` ", "```\n", "\\", "$x\n", "$$x`", "https://a.b/$", "\\(\\[$$ $"]) {
      const input = unit.repeat(size / unit.length);
      const start = performance.now();
      extractMathTokens(input);
      const took = performance.now() - start;
      assert.ok(took < 700, `${JSON.stringify(unit)} took ${took.toFixed(0)} ms`);
    }
    assert.equal(formulas(`$$${"x".repeat(MAX_TEX)}$$`).length, 1);
    assert.equal(formulas(`$$${"x".repeat(MAX_TEX + 1)}$$`).length, 0);
    const many = extractMathTokens(`$$${"x".repeat(MAX_TEX)}$$\n\n`.repeat(20));
    assert.equal(many.tokens.length, MAX_TOTAL_TEX / MAX_TEX);
  });

  test("the plugin puts them back as nodes, and as text where text is literal", () => {
    const math = extractMathTokens("$a$ and \\(b\\) and $$c$$");
    const place = (i: number) => `${math.sentinel}X${i}X`;
    const formula = (i: number, block: boolean) => {
      const { tex, display, raw } = math.tokens[i]!;
      return { type: "math", data: { hName: "math", hProperties: { tex, display, block, raw } } };
    };
    const tree = node(
      "root",
      node("paragraph", text(`See ${place(0)}, or ${place(1)}.`)),
      node("paragraph", text(`${place(2)}\n`)),
      node("paragraph", { type: "inlineCode", value: `x ${place(0)}` }, { type: "link", url: `https://a.b/${place(1)}`, children: [text("go")] } as MdastNode),
      node("paragraph", text(`${math.sentinel}X99X`)),
    );
    createRemarkMathPlugin(math)()(tree);
    assert.deepEqual(tree.children, [
      node("paragraph", text("See "), formula(0, false), text(", or "), formula(1, false), text(".")),
      formula(2, true),
      node("paragraph", { type: "inlineCode", value: "x $a$" }, { type: "link", url: "https://a.b/\\(b\\)", children: [text("go")] } as MdastNode),
      node("paragraph", text(`${math.sentinel}X99X`)),
    ]);
    assert.ok(!"SCMATH $x$".includes(extractMathTokens("SCMATH $x$").sentinel));
  });
});

describe("web search", () => {
  test("only addresses on the public web become links", () => {
    for (const url of ["https://example.com/a?b=1#c", "http://sub.example.co.uk", "https://xn--bcher-kva.example/", "https://8.8.8.8/", " https://example.com "]) {
      assert.ok(parseSafeHttpUrl(url), url);
    }
    for (const url of [
      "javascript:alert(1)", "data:text/html,x", "ftp://example.com", "//example.com", "/path", "", null, 5,
      "https://user@example.com", "https://user:pass@example.com", "https://localhost", "https://a.localhost", "http://printer.local",
      "https://db.internal", "https://intranet", "https://example.com.",
      "http://127.0.0.1", "http://127.1", "http://2130706433", "http://0x7f.0.0.1", "http://10.0.0.1", "http://172.16.0.1", "http://172.31.255.1",
      "http://192.168.1.1", "http://169.254.169.254", "http://100.64.0.1", "http://0.0.0.0", "http://224.0.0.1", "http://255.255.255.255",
      "http://[::1]", "http://[2606:4700::1111]/", "http://[::ffff:8.8.8.8]",
      "https://exam\nple.com", "https://example.com/\u202Egnp.exe", "https://example.com/a b", `https://example.com/${"a".repeat(2_050)}`,
    ]) assert.equal(parseSafeHttpUrl(url), null, String(url));
  });

  test("a list of sources keeps its numbers and drops what is unsafe or said twice", () => {
    assert.deepEqual(
      readWebSources([
        { index: 1, title: "First\u202E <b>page</b>\n", url: "https://www.example.com/1", domain: "bank.example", published_at: "2026" },
        { index: 2, title: "Bad", url: "javascript:alert(1)" },
        { index: 3, title: "", url: "https://docs.example.org/x" },
        { index: 4, title: "Again", url: "https://www.example.com/1" },
        { index: 3, title: "Same number", url: "https://other.example/" },
        { title: "No number", url: "https://six.example/" },
        "nonsense",
      ]),
      [
        { index: 1, title: "First <b>page</b>", url: "https://www.example.com/1", domain: "example.com" },
        { index: 3, title: "docs.example.org", url: "https://docs.example.org/x", domain: "docs.example.org" },
        { index: 6, title: "No number", url: "https://six.example/", domain: "six.example" },
      ],
    );
    assert.deepEqual(readWebSources({ 0: {} }), []);
    const many = Array.from({ length: 60 }, (_, i) => ({ index: i + 1, title: "x".repeat(900), url: `https://example.com/${i}` }));
    assert.equal(readWebSources(many).length, 16);
    assert.equal(readWebSources(many)[0]!.title.length, 160);
  });

  test("progress is a step that the page knows, in plain words", () => {
    for (const stage of ["planning", "searching", "reading", "following_up", "verifying"]) assert.equal(parseSearchProgress({ stage })?.stage, stage);
    for (const bad of [null, [], "searching", {}, { stage: "hacking" }, { stage: "constructor" }, { stage: 1 }]) assert.equal(parseSearchProgress(bad), null);
    assert.deepEqual(
      parseSearchProgress({
        stage: "reading", hop: 1, detail: "ignored", count: 8,
        queries: ["one\u0007 two", "one two", "x".repeat(200), "dropped"],
        domains: ["WWW.Example.com", "localhost", "127.0.0.1", "<img>", 7],
      }),
      { stage: "reading", queries: ["one two", `${"x".repeat(79)}…`], domains: ["example.com"], count: 8 },
    );
    assert.equal(parseSearchProgress({ stage: "reading", count: -1 })?.count, null);
  });

  test("a relay searches only if it says so", () => {
    assert.equal(parseWebSearchInfo({ enabled: "yes" }), null);
    assert.equal(parseWebSearchInfo(undefined), null);
    assert.deepEqual(parseWebSearchInfo({ enabled: true, provider_name: "SearXNG", privacy_url: "http://example.com" }), { provider: "SearXNG", privacyUrl: null });
    assert.equal(parseWebSearchInfo({ enabled: true, privacy_url: "https://example.com/p" })?.privacyUrl, "https://example.com/p");
  });

  test("a number in prose becomes a link only if it is that of a source", () => {
    const cite = (index: number) => ({ type: "cite", data: { hName: "cite", hProperties: { index } } });
    const run = (indices: number[], ...children: MdastNode[]) => {
      const tree = node("root", node("paragraph", ...children));
      createRemarkCitationsPlugin(new Set(indices))()(tree);
      return tree.children![0]!.children;
    };
    assert.deepEqual(run([1, 3], text("It is so [1][3], see [1, 3, 1].")), [
      text("It is so "), cite(1), cite(3), text(", see "), cite(1), cite(3), text("."),
    ]);
    for (const other of ["a[2]", "[1, 2]", "[12]", "[x]", "[1] = 5", "[1](no)", "[]"]) assert.deepEqual(run([1, 3], text(other)), [text(other)], other);
    const literal = [{ type: "inlineCode", value: "a[1]" }, { type: "link", children: [text("[1]")] }, { type: "code", value: "[1]" }];
    assert.deepEqual(run([1], ...literal), literal);
    assert.deepEqual(run([], text("[1]")), [text("[1]")]);
  });
});
