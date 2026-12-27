/**
 * The text of a PDF. This module and PDF.js are loaded with the first PDF that somebody attaches, and
 * its worker comes from this site. Nothing is drawn, so it needs no WebAssembly, fonts or canvas.
 */

import { PDFWorker, VerbosityLevel, getDocument } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { AttachmentError, type PdfText } from "./attachments.js";

/** Seconds of work on a hostile file, not on a long one: a page takes milliseconds. */
const TIMEOUT_MS = 45_000;
/** What many Chinese, Japanese and Korean PDFs need to be read. `vite.config.ts` puts the files there. */
const CMAP_URL = "/pdfjs/cmaps/";

type Task = ReturnType<typeof getDocument>;
type Item = Awaited<ReturnType<Awaited<ReturnType<Awaited<Task["promise"]>["getPage"]>>["getTextContent"]>>["items"][number];

function toText(items: readonly Item[]): string {
  let text = "";
  for (const item of items) {
    if (!("str" in item)) continue;
    // Pieces of one line can stand apart without a space of their own.
    if (item.str && text && !/\s$/.test(text) && !item.str.startsWith(" ")) text += " ";
    text += item.str + (item.hasEOL ? "\n" : "");
  }
  return text.replaceAll("\0", "").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Without a character map PDF.js leaves out the text that needs it and says nothing, so this remembers it. */
function characterMaps() {
  const state = { hasFailed: false };
  class Factory {
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      // The other kinds are for drawing.
      if (kind !== "cMapUrl") throw new Error(`Nothing is loaded for ${kind}`);
      try {
        const response = await fetch(CMAP_URL + filename);
        if (!response.ok) throw new Error(`${filename}: ${response.status}`);
        return new Uint8Array(await response.arrayBuffer());
      } catch (err) {
        state.hasFailed = true;
        throw err;
      }
    }
  }
  return { state, Factory };
}

async function readPages(task: Task, maps: { hasFailed: boolean }, name: string, maxChars: number): Promise<PdfText> {
  const pdf = await task.promise;
  const parts: string[] = [];
  const blankPages: number[] = [];
  let length = 0;
  for (let number = 1; number <= pdf.numPages; number++) {
    const page = await pdf.getPage(number);
    const text = toText((await page.getTextContent()).items);
    page.cleanup();
    if (maps.hasFailed) {
      throw new AttachmentError("incomplete", `Part of “${name}” couldn’t be read, because a character table didn’t load. Check your connection and attach it again.`);
    }
    if (!text) blankPages.push(number);
    parts.push(!text ? `[Page ${number}: no selectable text]` : pdf.numPages > 1 ? `[Page ${number}]\n${text}` : text);
    length += parts.at(-1)!.length + 2;
    // A long scan is refused as a scan.
    if (length > maxChars + 2 && blankPages.length < number) {
      throw new AttachmentError("too_large", `“${name}” has more than ${maxChars.toLocaleString("en-US")} characters. Attach the part you need.`);
    }
  }
  if (blankPages.length === pdf.numPages) {
    throw new AttachmentError("scanned", `“${name}” has no selectable text. It may be a scan, which can’t be read here.`);
  }
  return { text: parts.join("\n\n"), pages: pdf.numPages, ...(blankPages.length ? { blankPages } : {}) };
}

/** A `PdfReader`. */
export async function extractPdfText(
  bytes: Uint8Array,
  name: string,
  maxChars: number,
  { timeoutMs = TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<PdfText> {
  // Each file has a worker of its own, so that one that hangs takes no other file along.
  const port = new Worker(workerUrl, { type: "module" });
  const worker = PDFWorker.create({ port, verbosity: VerbosityLevel.ERRORS });
  const maps = characterMaps();
  const task = getDocument({
    data: bytes,
    worker,
    cMapUrl: CMAP_URL,
    cMapPacked: true,
    BinaryDataFactory: maps.Factory,
    useWasm: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const failure = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new AttachmentError("timeout", `“${name}” took too long to read, so it was stopped. Attach a smaller part of it, or paste the text.`));
    }, timeoutMs);
    port.addEventListener("error", () => reject(new Error("The worker failed")), { once: true });
  });
  try {
    return await Promise.race([readPages(task, maps.state, name, maxChars), failure]);
  } catch (err) {
    if (err instanceof AttachmentError) throw err;
    if (err instanceof Error && err.name === "PasswordException") {
      throw new AttachmentError("password", `“${name}” is protected by a password. Save a copy without one and attach that.`);
    }
    throw new AttachmentError("invalid", `“${name}” couldn’t be read as a PDF. It may be damaged.`);
  } finally {
    clearTimeout(timer);
    // `task.destroy()` would ask the worker first, and one that hangs never answers.
    port.terminate();
    worker.destroy();
  }
}
