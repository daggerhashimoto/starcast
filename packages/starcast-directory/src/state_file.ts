/** One JSON file that survives a crash at any moment: each write takes the old file's place whole. */

import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";

export class StateFile {
  /** The write that runs now, or the last one. */
  #writing: Promise<void> = Promise.resolve();
  /** The write after it, which every call until it starts shares. */
  #next: Promise<void> | null = null;

  constructor(
    private readonly path: string,
    private readonly snapshot: () => unknown,
  ) {}

  /** Null if there is no file yet. A file that cannot be read is an error, never a fresh start. */
  static read(path: string): unknown {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${path} is damaged. Move it away to start without it`);
    }
  }

  /** Resolves when everything known at the time of the call is on disk. */
  save(): Promise<void> {
    this.#next ??= this.#writing
      .catch(() => {})
      .then(() => {
        this.#next = null;
        this.#writing = this.#write(JSON.stringify(this.snapshot()));
        return this.#writing;
      });
    return this.#next;
  }

  async #write(text: string): Promise<void> {
    const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, this.path);
    } catch (err) {
      await rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
  }
}
