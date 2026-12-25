/**
 * Lazy-loaded browser PDF text extractor.
 *
 * Dynamically imported ONLY when a user attaches a `.pdf` file so normal page loads
 * fetch zero PDF.js bytes. Runs strictly under Starcast's `'self'` CSP:
 *   - Worker loaded from Vite's same-origin bundled asset (`?url`), never CDN or `blob:`.
 *   - `useWasm: false`, `disableFontFace: true`, `useWorkerFetch: false`, and no canvas
 *     rendering so neither WebAssembly nor external fetches are ever invoked.
 */

import { GlobalWorkerOptions, VerbosityLevel, getDocument } from "pdfjs-dist";
import type { TextItem } from "pdfjs-dist/types/src/display/api";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";

GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

export interface PdfExtractionResult {
  text: string;
  pageCount: number;
  exceededLimit?: boolean;
}

export class PdfExtractError extends Error {
  constructor(
    readonly code: "invalid" | "password" | "scanned" | "too_large",
    message: string,
  ) {
    super(message);
    this.name = "PdfExtractError";
  }
}

function hasPdfMagicHeader(bytes: Uint8Array): boolean {
  // PDF spec allows "%PDF-" within the first 1024 bytes.
  const limit = Math.min(bytes.length, 1024);
  for (let i = 0; i <= limit - 5; i++) {
    if (
      bytes[i] === 0x25 && // %
      bytes[i + 1] === 0x50 && // P
      bytes[i + 2] === 0x44 && // D
      bytes[i + 3] === 0x46 && // F
      bytes[i + 4] === 0x2d // -
    ) {
      return true;
    }
  }
  return false;
}

function isTextItem(item: unknown): item is TextItem {
  return typeof item === "object" && item !== null && "str" in item && typeof item.str === "string";
}

function joinPageItems(items: readonly unknown[]): string {
  const lines: string[] = [];
  let line = "";
  for (const raw of items) {
    if (!isTextItem(raw)) continue;
    const piece = raw.str;
    if (piece) {
      if (line && !line.endsWith(" ") && !piece.startsWith(" ")) {
        line += " ";
      }
      line += piece;
    }
    if (raw.hasEOL) {
      lines.push(line.trimEnd());
      line = "";
    }
  }
  if (line.trim()) lines.push(line.trimEnd());
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

export async function extractPdfText(
  bytes: Uint8Array,
  fileName: string,
  maxChars: number,
): Promise<PdfExtractionResult> {
  if (!hasPdfMagicHeader(bytes)) {
    throw new PdfExtractError(
      "invalid",
      `“${fileName}” doesn’t look like a valid PDF file.`,
    );
  }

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
  try {
    const doc = await task.promise;
    const pageCount = doc.numPages;
    const pages: string[] = [];
    let totalChars = 0;

    for (let pageNum = 1; pageNum <= pageCount; pageNum++) {
      const page = await doc.getPage(pageNum);
      try {
        const content = await page.getTextContent();
        const pageText = joinPageItems(content.items);
        if (pageText) {
          const formatted = pageCount > 1 ? `[Page ${pageNum}]\n${pageText}` : pageText;
          pages.push(formatted);
          totalChars += formatted.length + (pages.length > 1 ? 2 : 0);
          if (totalChars > maxChars) {
            throw new PdfExtractError(
              "too_large",
              `“${fileName}” has more than ${maxChars.toLocaleString("en-US")} characters of text. Attached files can total up to ${maxChars.toLocaleString("en-US")} characters and are never silently truncated.`,
            );
          }
        }
      } finally {
        page.cleanup();
      }
    }

    const text = pages.join("\n\n").trim();
    if (!text) {
      throw new PdfExtractError(
        "scanned",
        `“${fileName}” has no selectable text. Scanned or image-only PDFs aren’t supported — attach a PDF with selectable text instead.`,
      );
    }

    return { text, pageCount };
  } catch (err) {
    if (err instanceof PdfExtractError) throw err;
    const name = err instanceof Error ? err.name : "";
    if (name === "PasswordException") {
      throw new PdfExtractError(
        "password",
        `“${fileName}” is password-protected and can’t be read in the browser.`,
      );
    }
    throw new PdfExtractError(
      "invalid",
      `Couldn’t read “${fileName}”. Make sure it’s a valid, unencrypted PDF with selectable text.`,
    );
  } finally {
    await task.destroy().catch(() => undefined);
  }
}
