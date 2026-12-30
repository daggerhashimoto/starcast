/**
 * Files that go along with a message, as plain text. They are read in this browser, and reach nobody
 * but the model that is asked. A file is taken whole or refused with a reason, and never cut short.
 */

import { Store } from "./store.js";
import { type JsonRecord, errorText, optional, readArray, readInteger, readOneOf, readRecord, readText } from "./validate.js";
import { plainLine } from "./web_search.js";

/** For all files of a message together. Leaves half of a 32k context for the chat around them. */
export const MAX_ATTACHMENT_CHARS = 48_000;
export const MAX_ATTACHMENTS = 8;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_PDF_BYTES = 15 * 1024 * 1024;

export interface PdfText {
  text: string;
  pages: number;
  /** Numbers of the pages without selectable text, such as scans. The text says so in their place. Missing if there are none. */
  blankPages?: number[];
}

export interface Attachment {
  name: string;
  kind: "text" | "pdf";
  text: string;
  /** Of a PDF. */
  pages?: number;
  /** As in `PdfText`. */
  blankPages?: number[];
}

/** A file that was refused. The message is for the user. */
export class AttachmentError extends Error {
  constructor(
    readonly code: "image" | "binary" | "empty" | "too_large" | "too_many" | "password" | "scanned" | "incomplete" | "timeout" | "invalid",
    message: string,
  ) {
    super(message);
    this.name = "AttachmentError";
  }
}

/** `extractPdfText`, which is loaded with the first PDF. */
export type PdfReader = (bytes: Uint8Array, name: string, maxChars: number) => Promise<PdfText>;

const IMAGE = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif|hei[cf]|tiff?)$/i;
const count = (value: number) => value.toLocaleString("en-US");
const LIMIT = `Files can contain up to ${count(MAX_ATTACHMENT_CHARS)} characters in total`;

export const totalChars = (files: readonly Attachment[]) => files.reduce((sum, { text }) => sum + text.length, 0);

/** `room` is what the other files of the message leave. */
export async function readAttachment(file: File, room: number, readPdf: PdfReader): Promise<Attachment> {
  const name = plainLine(file.name, 120) || "untitled.txt";
  if (file.type.startsWith("image/") || IMAGE.test(name)) {
    throw new AttachmentError("image", `“${name}” is an image. Attach text, code, CSV or a PDF with selectable text.`);
  }
  if (file.size === 0) throw new AttachmentError("empty", `“${name}” is empty.`);
  const isPdf = file.type === "application/pdf" || /\.pdf$/i.test(name);
  if (file.size > (isPdf ? MAX_PDF_BYTES : MAX_TEXT_BYTES)) {
    throw new AttachmentError("too_large", isPdf ? `“${name}” is larger than 15 MB.` : `“${name}” is too long. ${LIMIT}.`);
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const { text, ...about } = isPdf ? await readPdf(bytes, name, MAX_ATTACHMENT_CHARS) : { text: decode(bytes, name) };
  if (!text.trim()) throw new AttachmentError("empty", `“${name}” contains no text.`);
  if (text.length > room) {
    const others = room < MAX_ATTACHMENT_CHARS ? `, and ${count(MAX_ATTACHMENT_CHARS - room)} are already in use` : "";
    throw new AttachmentError("too_large", `“${name}” has ${count(text.length)} characters. ${LIMIT}${others}.`);
  }
  return { name, kind: isPdf ? "pdf" : "text", text, ...about };
}

function decode(bytes: Uint8Array, name: string): string {
  const start = bytes.subarray(0, 8_192);
  const controls = start.filter((byte) => byte < 0x20 && ![0x09, 0x0a, 0x0c, 0x0d, 0x1b].includes(byte)).length;
  try {
    if (start.includes(0) || controls > start.length / 100) throw new Error("Not text");
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes).replace(/\r\n?/g, "\n");
  } catch {
    throw new AttachmentError("binary", `“${name}” is not a text file. Attach text, code, CSV or a PDF with selectable text.`);
  }
}

/** What the model reads: the message, then each file between two lines that name it. The relay knows this form. */
export function composeMessage(text: string, files: readonly Attachment[] = []): string {
  const blocks = files.map(({ name, text: content, pages }) => {
    const label = pages === undefined ? name : `${name} (${pages} ${pages === 1 ? "page" : "pages"})`;
    return `--- Attached file: ${label} ---\n${content}\n--- End of ${name} ---`;
  });
  return [text, ...blocks].filter(Boolean).join("\n\n");
}

/** From a stored chat. */
export function readAttachments(value: unknown): Attachment[] {
  return readArray(value, "attachments", MAX_ATTACHMENTS).map((entry) => {
    const raw: JsonRecord = readRecord(entry, "attachment");
    const pages = optional(raw.pages, (v) => readInteger(v, "attachment.pages", 1));
    const blankPages = optional(raw.blankPages, (v) =>
      readArray(v, "attachment.blankPages", MAX_ATTACHMENT_CHARS).map((page) => readInteger(page, "attachment.blankPages", 1, pages)));
    return {
      name: plainLine(raw.name, 120) || "untitled.txt",
      kind: readOneOf(raw.kind, "attachment.kind", ["text", "pdf"]),
      text: readText(raw.text, "attachment.text").slice(0, MAX_ATTACHMENT_CHARS),
      ...(pages === undefined ? {} : { pages }),
      ...(blankPages?.length ? { blankPages } : {}),
    };
  });
}

export interface Tray {
  files: readonly Attachment[];
  /** Names of files that are still being read. */
  reading: readonly string[];
  problems: readonly string[];
}

const EMPTY: Tray = { files: [], reading: [], problems: [] };

/** The files that wait to be sent, for each chat its own. */
export class AttachmentTrays extends Store<{ trays: Readonly<Record<string, Tray>> }> {
  readonly #readPdf: PdfReader;
  /** In each chat one file after the other, so that each knows how much room there is. No chat waits for another. */
  readonly #last = new Map<string, Promise<void>>();

  constructor(readPdf: PdfReader) {
    super({ trays: {} });
    this.#readPdf = readPdf;
  }

  async add(id: string, files: readonly File[]): Promise<void> {
    this.#change(id, (tray) => ({ ...tray, problems: [], reading: [...tray.reading, ...files.map(({ name }) => name)] }));
    const last = files.reduce((before, file) => before.then(() => this.#add(id, file)), this.#last.get(id) ?? Promise.resolve());
    this.#last.set(id, last);
    await last;
  }

  async #add(id: string, file: File): Promise<void> {
    const { files } = trayOf(this.state.trays, id);
    let change: (tray: Tray) => Partial<Tray>;
    try {
      if (files.length >= MAX_ATTACHMENTS) {
        throw new AttachmentError("too_many", `A message can have ${MAX_ATTACHMENTS} files. “${plainLine(file.name, 60)}” was left out.`);
      }
      const read = await readAttachment(file, MAX_ATTACHMENT_CHARS - totalChars(files), this.#readPdf);
      change = (tray) => ({ files: [...tray.files, read] });
    } catch (err) {
      const problem = err instanceof AttachmentError ? err.message : `“${plainLine(file.name, 60)}” couldn’t be read: ${errorText(err)}`;
      change = (tray) => ({ problems: [...new Set([...tray.problems, problem])] });
    }
    this.#change(id, (tray) => {
      const reading = [...tray.reading];
      reading.splice(reading.indexOf(file.name), 1);
      return { ...tray, reading, ...change(tray) };
    });
  }

  remove(id: string, file: Attachment): void {
    this.#change(id, (tray) => ({ ...tray, problems: [], files: tray.files.filter((other) => other !== file) }));
  }

  dismissProblems(id: string): void {
    this.#change(id, (tray) => ({ ...tray, problems: [] }));
  }

  /** Puts these in the place of what is there. */
  replace(id: string, files: readonly Attachment[]): void {
    this.#change(id, (tray) => ({ ...tray, problems: [], files }));
  }

  #change(id: string, change: (tray: Tray) => Tray): void {
    this.set({ trays: { ...this.state.trays, [id]: change(trayOf(this.state.trays, id)) } });
  }
}

export const trayOf = (trays: Readonly<Record<string, Tray>>, id: string): Tray => trays[id] ?? EMPTY;
