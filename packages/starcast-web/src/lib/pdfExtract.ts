/**
 * The text of a PDF. This module and PDF.js are loaded with the first PDF that somebody attaches, and
 * its worker comes from this site. Nothing is drawn, so it needs no WebAssembly, fonts or canvas.
 */

import { GlobalWorkerOptions, VerbosityLevel, getDocument } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { AttachmentError, type PdfReader } from "./attachments.js";

GlobalWorkerOptions.workerSrc = workerUrl;

/** Seconds of work on a hostile file, not on a long one: a page takes milliseconds. */
const TIMEOUT_MS = 45_000;

type Item = Awaited<ReturnType<Awaited<ReturnType<Awaited<ReturnType<typeof getDocument>["promise"]>["getPage"]>>["getTextContent"]>>["items"][number];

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

export const extractPdfText: PdfReader = async (bytes, name, maxChars) => {
  const task = getDocument({
    data: bytes,
    useWasm: false,
    disableFontFace: true,
    useWorkerFetch: false,
    useSystemFonts: false,
    isOffscreenCanvasSupported: false,
    isImageDecoderSupported: false,
    verbosity: VerbosityLevel.ERRORS,
  });
  const timer = setTimeout(() => void task.destroy(), TIMEOUT_MS);
  try {
    const pdf = await task.promise;
    const parts: string[] = [];
    let length = 0;
    for (let number = 1; number <= pdf.numPages; number++) {
      const page = await pdf.getPage(number);
      const text = toText((await page.getTextContent()).items);
      page.cleanup();
      if (!text) continue;
      parts.push(pdf.numPages > 1 ? `[Page ${number}]\n${text}` : text);
      length += parts.at(-1)!.length + 2;
      if (length > maxChars + 2) {
        throw new AttachmentError("too_large", `“${name}” has more than ${maxChars.toLocaleString("en-US")} characters. Attach the part you need.`);
      }
    }
    if (parts.length === 0) {
      throw new AttachmentError("scanned", `“${name}” has no selectable text. It may be a scan, which can’t be read here.`);
    }
    return { text: parts.join("\n\n"), pages: pdf.numPages };
  } catch (err) {
    if (err instanceof AttachmentError) throw err;
    if (err instanceof Error && err.name === "PasswordException") {
      throw new AttachmentError("password", `“${name}” is protected by a password. Save a copy without one and attach that.`);
    }
    throw new AttachmentError("invalid", `“${name}” couldn’t be read as a PDF. It may be damaged.`);
  } finally {
    clearTimeout(timer);
    await task.destroy().catch(() => {});
  }
};
