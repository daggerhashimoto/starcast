/** The text of real PDFs, read by the real PDF.js. Its worker runs in this process, behind a port. */

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { afterEach, beforeEach, describe, test } from "node:test";
import { WorkerMessageHandler } from "pdfjs-dist/build/pdf.worker.min.mjs";
import { AttachmentError, MAX_ATTACHMENT_CHARS } from "../src/lib/attachments.js";
import { extractPdfText } from "../src/lib/pdfExtract.js";
import { makePdf } from "./pdf.js";

const CMAPS = new URL("../../../node_modules/pdfjs-dist/cmaps/", import.meta.url);

type Message = { action?: string };
/** Which messages never reach the worker, as if it hung before it could read them. */
let isLost: (message: Message) => boolean;
let workers: PortWorker[];
let loaded: string[];

class PortWorker extends EventTarget {
  readonly #channel = new MessageChannel();
  terminations = 0;

  constructor(readonly url: string, readonly options: WorkerOptions) {
    super();
    WorkerMessageHandler.initializeFromPort(this.#channel.port2);
    this.#channel.port1.onmessage = ({ data }) => this.dispatchEvent(new MessageEvent("message", { data }));
    workers.push(this);
  }

  postMessage(message: Message, transfer: Transferable[] = []) {
    if (!isLost(message)) this.#channel.port1.postMessage(message, transfer);
  }

  terminate() {
    this.terminations += 1;
    this.#channel.port1.close();
    this.#channel.port2.close();
  }
}

const real = { Worker: globalThis.Worker, fetch: globalThis.fetch };
beforeEach(() => {
  [isLost, workers, loaded] = [() => false, [], []];
  globalThis.Worker = PortWorker as unknown as typeof Worker;
  globalThis.fetch = async (url) => {
    loaded.push(String(url));
    return new Response(await readFile(new URL(String(url).replace("/pdfjs/cmaps/", ""), CMAPS)));
  };
});
afterEach(() => {
  Object.assign(globalThis, real);
  // However it ended, no worker is left.
  assert.deepEqual(workers.map(({ terminations }) => terminations), workers.map(() => 1));
});

const extract = (options: Parameters<typeof makePdf>[0], maxChars = MAX_ATTACHMENT_CHARS, timeoutMs?: number) =>
  extractPdfText(new Uint8Array(makePdf(options)), "a.pdf", maxChars, timeoutMs === undefined ? {} : { timeoutMs });
const refusal = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => null, (err: unknown) => err);
  assert.ok(error instanceof AttachmentError, String(error));
  return error;
};

describe("pages without selectable text", () => {
  test("are named in their place, and counted", async () => {
    assert.deepEqual(await extract({ pages: ["Contract page one", null, "Signature page"] }), {
      text: "[Page 1]\nContract page one\n\n[Page 2: no selectable text]\n\n[Page 3]\nSignature page",
      pages: 3,
      blankPages: [2],
    });
    assert.deepEqual((await extract({ pages: [null, "Two", null, null] })).blankPages, [1, 3, 4]);
    assert.deepEqual(await extract({ pages: ["One", "Two"] }), { text: "[Page 1]\nOne\n\n[Page 2]\nTwo", pages: 2 });
    assert.deepEqual(await extract({ pages: ["Only"] }), { text: "Only", pages: 1 });
  });

  test("alone are a scan, however many there are", async () => {
    for (const pages of [[null], [null, null, null]]) assert.equal((await refusal(extract({ pages }))).code, "scanned");
    assert.equal((await refusal(extract({ pages: [null, null, null] }, 10))).code, "scanned");
  });

  test("take room like any other text", async () => {
    const options = { pages: ["One", null, null] };
    const { text } = await extract(options);
    assert.equal((await extract(options, text.length)).text, text);
    const error = await refusal(extract(options, text.length - 1));
    assert.deepEqual([error.code, /more than \d+ characters/.test(error.message)], ["too_large", true]);
  });
});

describe("Japanese in a font with a predefined encoding", () => {
  test("is read along with the English around it", async () => {
    const { text } = await extract({ pages: ["Invoice total"], hasJapanese: true });
    assert.match(text, /Invoice total/);
    assert.match(text, /日本語/);
    assert.ok(loaded.includes("/pdfjs/cmaps/90ms-RKSJ-H.bcmap"), loaded.join("\n"));
    assert.ok(loaded.every((url) => /^\/pdfjs\/cmaps\/[\w-]+\.bcmap$/.test(url)));
  });

  test("is never left out without a word", async () => {
    for (const answer of [async () => new Response("", { status: 404 }), async () => { throw new TypeError("offline"); }]) {
      globalThis.fetch = answer;
      assert.equal((await refusal(extract({ pages: ["Invoice total"], hasJapanese: true }))).code, "incomplete");
    }
    // Others need no character map.
    assert.equal((await extract({ pages: ["Invoice total"] })).text, "Invoice total");
  });
});

describe("a worker", () => {
  test("that never answers is ended at the limit, and the next file has its own", { timeout: 10_000 }, async () => {
    // At the start, and in the middle of the work.
    for (const lost of ["GetDocRequest", "GetTextContent"]) {
      isLost = ({ action }) => action === lost;
      const startedAt = performance.now();
      const error = await refusal(extract({ pages: ["One"] }, undefined, 300));
      const took = performance.now() - startedAt;
      assert.equal(error.code, "timeout");
      assert.match(error.message, /“a\.pdf” took too long to read/);
      assert.ok(took >= 290 && took < 3_000, `${took} ms`);
      assert.equal(workers.at(-1)!.terminations, 1);
      isLost = () => false;
      assert.equal((await extract({ pages: ["Next"] })).text, "Next");
    }
    assert.equal(workers.length, 4);
    assert.deepEqual([workers[0]!.url, workers[0]!.options], ["pdf.worker.min.mjs", { type: "module" }]);
  });

  test("that does not start is not waited for", { timeout: 10_000 }, async () => {
    isLost = () => true;
    const reading = extract({ pages: ["One"] });
    workers[0]!.dispatchEvent(new Event("error"));
    assert.equal((await refusal(reading)).code, "invalid");
  });

  test("is ended after a file that it refuses", async () => {
    assert.equal((await refusal(extract({ pages: ["Nobody reads this"], isLocked: true }))).code, "password");
    assert.equal((await refusal(extractPdfText(new Uint8Array(Buffer.from("%PDF-1.4 and then nothing")), "b.pdf", 100))).code, "invalid");
  });
});
