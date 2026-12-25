/**
 * Browser-local file attachment extraction and validation.
 *
 * Supports text, Markdown, CSV, code files, and selectable-text PDFs (via lazy-loaded
 * `./pdfExtract`). Image uploads and scanned PDFs are rejected with clear errors.
 *
 * Size limit rationale (verified against `ml/free_tier.py`, `ml/bedrock_catalog.py`,
 * and `ml/bedrock_relay_server.py`):
 *   - Combined attachment text is capped at 48,000 characters (~12k–16k tokens).
 *   - Paired with the 12,000-character composer draft cap, a full user message never
 *     exceeds 60,000 characters (~15k–20k tokens).
 *   - Leaves >50% headroom inside 32,768-token free models (`gemma-4-31b-abliterated`,
 *     `llama-3.1-8b-abliterated`, `qwen3-14b-abliterated`, `llama-3.3-70b-abliterated`)
 *     and guarantees multiple follow-up turns within the $0.03 guest daily cap even on
 *     the highest-priced free model (which re-sends full history with no cache discount).
 *   - Files exceeding the limit are rejected clearly and NEVER silently truncated.
 */

export const MAX_ATTACHMENT_CHARS = 48_000;
export const MAX_ATTACHMENTS = 8;
export const MAX_RAW_TEXT_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_RAW_PDF_BYTES = 15 * 1024 * 1024; // 15 MiB

export interface AttachedFile {
  id: string;
  name: string;
  kind: "pdf" | "text";
  sizeBytes: number;
  text: string;
  charCount: number;
  pageCount?: number;
}

export type AttachmentMeta = Pick<
  AttachedFile,
  "name" | "kind" | "sizeBytes" | "charCount" | "pageCount"
>;

export class AttachmentError extends Error {
  constructor(
    readonly code:
      | "image_unsupported"
      | "unsupported_type"
      | "binary_content"
      | "empty"
      | "too_large"
      | "too_many"
      | "pdf_error",
    message: string,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

const IMAGE_EXTENSIONS = new Set([
  ".png",
  ".jpg",
  ".jpeg",
  ".gif",
  ".webp",
  ".svg",
  ".bmp",
  ".ico",
  ".avif",
  ".heic",
  ".heif",
  ".tif",
  ".tiff",
]);

const TEXT_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".markdown",
  ".csv",
  ".tsv",
  ".json",
  ".jsonl",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".rs",
  ".go",
  ".java",
  ".c",
  ".cc",
  ".cpp",
  ".cxx",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".swift",
  ".kt",
  ".kts",
  ".scala",
  ".r",
  ".lua",
  ".pl",
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".less",
  ".sql",
  ".yaml",
  ".yml",
  ".toml",
  ".sh",
  ".bash",
  ".zsh",
  ".fish",
  ".xml",
  ".log",
  ".ini",
  ".cfg",
  ".conf",
  ".env",
  ".tex",
  ".bib",
  ".diff",
  ".patch",
  ".graphql",
  ".gql",
  ".proto",
  ".vue",
  ".svelte",
  ".astro",
  ".prisma",
  ".sol",
  ".move",
  ".tf",
  ".hcl",
  ".dockerfile",
  ".makefile",
]);

const TEXT_BASENAMES = new Set([
  "makefile",
  "dockerfile",
  "readme",
  "license",
  "changelog",
  ".gitignore",
  ".env",
  ".editorconfig",
]);

export const ATTACH_ACCEPT = [...TEXT_EXTENSIONS, ".pdf", "text/plain", "application/pdf"].join(
  ",",
);

export function sanitizeFileName(rawName: string): string {
  // Remove control characters and line breaks so filenames cannot forge message delimiters.
  const cleaned = rawName.replace(/[\x00-\x1f\x7f\r\n]+/g, " ").trim();
  if (!cleaned) return "untitled.txt";
  return cleaned.length > 120 ? cleaned.slice(0, 117) + "…" : cleaned;
}

function fileExtension(name: string): string {
  const lower = name.toLowerCase();
  const dot = lower.lastIndexOf(".");
  if (dot <= 0) return "";
  return lower.slice(dot);
}

function isImageFile(file: File, ext: string): boolean {
  return file.type.toLowerCase().startsWith("image/") || IMAGE_EXTENSIONS.has(ext);
}

function isPdfFile(file: File, ext: string): boolean {
  return ext === ".pdf" || file.type.toLowerCase() === "application/pdf";
}

function isSupportedTextFile(file: File, ext: string, name: string): boolean {
  if (TEXT_EXTENSIONS.has(ext)) return true;
  if (TEXT_BASENAMES.has(name.toLowerCase())) return true;
  const mime = file.type.toLowerCase();
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/javascript" ||
    mime === "application/x-javascript" ||
    mime === "application/typescript" ||
    mime === "application/x-yaml" ||
    mime === "application/toml" ||
    mime === "application/sql"
  ) {
    return true;
  }
  if (mime.startsWith("text/") && mime !== "text/rtf") return true;
  return false;
}

function looksBinary(bytes: Uint8Array): boolean {
  const sample = Math.min(bytes.length, 8192);
  let controlCount = 0;
  for (let i = 0; i < sample; i++) {
    const b = bytes[i];
    if (b === 0) return true;
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d && b !== 0x0c) {
      controlCount++;
    }
  }
  return sample > 0 && controlCount / sample > 0.1;
}

export function totalAttachmentChars(attachments: readonly Pick<AttachedFile, "charCount">[]): number {
  let total = 0;
  for (const file of attachments) total += file.charCount;
  return total;
}

export function formatFileMeta(file: AttachmentMeta): string {
  const chars =
    file.charCount >= 1000
      ? `${(file.charCount / 1000).toFixed(file.charCount >= 10000 ? 0 : 1)}k chars`
      : `${file.charCount} chars`;
  if (file.kind === "pdf" && file.pageCount) {
    return `PDF · ${file.pageCount} ${file.pageCount === 1 ? "page" : "pages"} · ${chars}`;
  }
  return chars;
}

export async function readAttachedFile(
  file: File,
  existingChars = 0,
): Promise<AttachedFile> {
  const name = sanitizeFileName(file.name);
  const ext = fileExtension(name);
  const remainingChars = Math.max(0, MAX_ATTACHMENT_CHARS - existingChars);

  if (isImageFile(file, ext)) {
    throw new AttachmentError(
      "image_unsupported",
      `Images aren’t supported (“${name}”). Attach a text, Markdown, CSV, code, or text-based PDF file.`,
    );
  }

  if (isPdfFile(file, ext)) {
    if (file.size === 0) {
      throw new AttachmentError("empty", `“${name}” is empty and has no text to attach.`);
    }
    if (file.size > MAX_RAW_PDF_BYTES) {
      throw new AttachmentError(
        "too_large",
        `“${name}” is larger than the 15 MB PDF limit. Try a smaller PDF or copy the relevant section.`,
      );
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { extractPdfText } = await import("./pdfExtract");
    let extracted: { text: string; pageCount: number };
    try {
      extracted = await extractPdfText(bytes, name, MAX_ATTACHMENT_CHARS);
    } catch (err) {
      const msg = err instanceof Error ? err.message : `Couldn’t read “${name}”.`;
      const isTooLarge =
        typeof err === "object" && err !== null && "code" in err && err.code === "too_large";
      throw new AttachmentError(isTooLarge ? "too_large" : "pdf_error", msg);
    }

    const charCount = extracted.text.length;
    if (charCount > MAX_ATTACHMENT_CHARS) {
      throw new AttachmentError(
        "too_large",
        `“${name}” is too large (${charCount.toLocaleString("en-US")} characters). Attached files can total up to ${MAX_ATTACHMENT_CHARS.toLocaleString("en-US")} characters.`,
      );
    }
    if (charCount > remainingChars) {
      throw new AttachmentError(
        "too_large",
        `Adding “${name}” (${charCount.toLocaleString("en-US")} characters) exceeds the ${MAX_ATTACHMENT_CHARS.toLocaleString("en-US")}-character limit (${existingChars.toLocaleString("en-US")} already attached).`,
      );
    }

    return {
      id: crypto.randomUUID(),
      name,
      kind: "pdf",
      sizeBytes: file.size,
      text: extracted.text,
      charCount,
      pageCount: extracted.pageCount,
    };
  }

  if (!isSupportedTextFile(file, ext, name)) {
    throw new AttachmentError(
      "unsupported_type",
      `“${name}” isn’t a supported file type. Attach text, Markdown, CSV, code, or text-based PDF files.`,
    );
  }

  if (file.size === 0) {
    throw new AttachmentError("empty", `“${name}” is empty and has no text to attach.`);
  }

  if (file.size > MAX_RAW_TEXT_BYTES) {
    throw new AttachmentError(
      "too_large",
      `“${name}” is too large. Attached files can total up to ${MAX_ATTACHMENT_CHARS.toLocaleString("en-US")} characters and are never silently truncated.`,
    );
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  if (looksBinary(bytes)) {
    throw new AttachmentError(
      "binary_content",
      `“${name}” appears to be a binary file and can’t be read as plain text.`,
    );
  }

  let decoded: string;
  try {
    decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new AttachmentError(
      "binary_content",
      `“${name}” isn’t valid UTF-8 text and can’t be attached.`,
    );
  }

  const normalized = decoded.replace(/\r\n?/g, "\n");
  if (!normalized.trim()) {
    throw new AttachmentError("empty", `“${name}” has no text to attach.`);
  }

  const charCount = normalized.length;
  if (charCount > MAX_ATTACHMENT_CHARS) {
    throw new AttachmentError(
      "too_large",
      `“${name}” is too large (${charCount.toLocaleString("en-US")} characters). Attached files can total up to ${MAX_ATTACHMENT_CHARS.toLocaleString("en-US")} characters.`,
    );
  }
  if (charCount > remainingChars) {
    throw new AttachmentError(
      "too_large",
      `Adding “${name}” (${charCount.toLocaleString("en-US")} characters) exceeds the ${MAX_ATTACHMENT_CHARS.toLocaleString("en-US")}-character limit (${existingChars.toLocaleString("en-US")} already attached).`,
    );
  }

  return {
    id: crypto.randomUUID(),
    name,
    kind: "text",
    sizeBytes: file.size,
    text: normalized,
    charCount,
  };
}

export function formatAttachedFiles(attachments: readonly AttachedFile[]): string {
  return attachments
    .map((file) => {
      const safeName = sanitizeFileName(file.name);
      const header = file.pageCount
        ? `${safeName} (${file.pageCount} ${file.pageCount === 1 ? "page" : "pages"})`
        : safeName;
      return `--- Attached file: ${header} ---\n${file.text}\n--- End of ${safeName} ---`;
    })
    .join("\n\n");
}

export function composeUserMessage(
  draft: string,
  attachments: readonly AttachedFile[],
): string {
  const trimmed = draft.trim();
  if (!attachments.length) return trimmed;
  const block = formatAttachedFiles(attachments);
  return trimmed ? `${trimmed}\n\n${block}` : block;
}

export function toAttachmentMeta(attachments: readonly AttachedFile[]): AttachmentMeta[] {
  return attachments.map(({ name, kind, sizeBytes, charCount, pageCount }) => ({
    name,
    kind,
    sizeBytes,
    charCount,
    ...(pageCount !== undefined ? { pageCount } : {}),
  }));
}
