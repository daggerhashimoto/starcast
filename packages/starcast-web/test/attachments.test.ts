/** Files on a message: which are taken, what the model reads, and what waits in the message box. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AttachmentError, AttachmentTrays, MAX_ATTACHMENTS, MAX_ATTACHMENT_CHARS, type PdfReader, composeMessage, readAttachment, readAttachments, trayOf,
} from "../src/lib/attachments.js";

const noPdf: PdfReader = async () => {
  throw new Error("PDF.js must not be loaded");
};
const read = (name: string, content: BlobPart, type = "", room = MAX_ATTACHMENT_CHARS, pdf = noPdf) =>
  readAttachment(new File([content], name, { type }), room, pdf);
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (err: unknown) => err);
  assert.ok(error instanceof AttachmentError, String(error));
  return error;
};

describe("a file", () => {
  test("of text is taken whole, whatever its name", async () => {
    for (const name of ["notes.md", "main.rs", "data.csv", "a.json", "Makefile", ".env.example"]) {
      assert.deepEqual(await read(name, "a\r\nb\tü"), { name, kind: "text", text: "a\nb\tü" });
    }
    assert.equal((await read("bad\u202Egnp.txt\n", "x")).name, "bad gnp.txt");
  });

  test("is refused with a reason that says what it is", async () => {
    for (const [code, attempt] of [
      ["image", read("photo.PNG", "x")],
      ["image", read("photo", "x", "image/webp")],
      ["binary", read("a.zip", new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 1, 2]))],
      ["binary", read("latin.txt", new Uint8Array([0x63, 0x61, 0x66, 0xe9]))],
      ["empty", read("none.txt", "")],
      ["empty", read("blank.txt", " \n ")],
      ["too_large", read("long.txt", "x".repeat(MAX_ATTACHMENT_CHARS + 1))],
      ["too_large", read("huge.txt", new Uint8Array(2 * 1024 * 1024 + 1))],
      ["password", read("a.pdf", "%PDF", "", undefined, async (_, name) => { throw new AttachmentError("password", name); })],
    ] as const) assert.equal((await refusal(attempt)).code, code);
    assert.equal((await read("just.txt", "x".repeat(MAX_ATTACHMENT_CHARS))).text.length, MAX_ATTACHMENT_CHARS);
    assert.match((await refusal(read("b.txt", "x".repeat(20), "", 10))).message, /“b\.txt” has 20 characters.*47,990 are taken/);
  });

  test("goes to the model between two lines that the relay knows", () => {
    const files = [{ name: "a.txt", kind: "text", text: "one" }, { name: "b.pdf", kind: "pdf", text: "two", pages: 1 }] as const;
    assert.equal(
      composeMessage("Compare", files),
      "Compare\n\n--- Attached file: a.txt ---\none\n--- End of a.txt ---\n\n--- Attached file: b.pdf (1 page) ---\ntwo\n--- End of b.pdf ---",
    );
    assert.equal(composeMessage("", files).startsWith("--- Attached file: a.txt ---"), true);
    assert.equal(composeMessage("hi"), "hi");
    assert.deepEqual(readAttachments(JSON.parse(JSON.stringify(files))), files);
    assert.throws(() => readAttachments([{ name: "a", kind: "exe", text: "" }]));
  });
});

describe("the files that wait", () => {
  const file = (name: string, size = 1) => new File(["x".repeat(size)], name);

  test("share one limit, and each chat has its own", async () => {
    const trays = new AttachmentTrays(noPdf);
    const tray = (id = "a") => trayOf(trays.getSnapshot().trays, id);
    const adding = trays.add("a", [file("one.txt", 30_000), file("two.txt", 30_000), file("three.txt", 10_000)]);
    assert.deepEqual(tray().reading, ["one.txt", "two.txt", "three.txt"]);
    await adding;
    assert.deepEqual(tray().files.map(({ name }) => name), ["one.txt", "three.txt"]);
    assert.equal(tray().reading.length, 0);
    assert.match(tray().problems[0]!, /two\.txt.*30,000 are taken/);
    assert.deepEqual(tray("b").files, []);
    trays.remove("a", tray().files[0]!);
    assert.deepEqual([tray().files.length, tray().problems.length], [1, 0]);
    await trays.add("a", Array.from({ length: MAX_ATTACHMENTS }, (_, i) => file(`${i}.txt`)));
    assert.equal(tray().files.length, MAX_ATTACHMENTS);
    assert.match(tray().problems[0]!, /8 files.*“7\.txt” was left out/);
  });

  test("the reader for PDFs is loaded by the first one", async () => {
    let calls = 0;
    const trays = new AttachmentTrays(async (bytes) => ({ text: `${bytes.length} bytes, call ${++calls}`, pages: 3 }));
    await trays.add("a", [file("a.txt")]);
    assert.equal(calls, 0);
    await trays.add("a", [new File(["%PDF"], "b.pdf")]);
    assert.deepEqual(trayOf(trays.getSnapshot().trays, "a").files[1], { name: "b.pdf", kind: "pdf", text: "4 bytes, call 1", pages: 3 });
  });
});
