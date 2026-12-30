/** One JSON file that survives a crash at any moment: each write takes the old file's place whole. */

import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { StateOwner } from "./state_owner.js";

export class StateFile {
  /** The write that runs now, or the last one. */
  #writing: Promise<void> = Promise.resolve();
  /** The write after it, which every call until it starts shares. */
  #next: Promise<void> | null = null;
  #owner: StateOwner | undefined;
  #original: string | undefined;

  constructor(
    private readonly path: string,
    private readonly snapshot: () => unknown,
    initial?: { value: unknown },
  ) {
    if (initial) this.#original = JSON.stringify(initial.value);
  }

  /** Acquire before opening the listener or starting even one manual probe. */
  claim(): void {
    if (this.#owner) return this.#owner.assertCurrent();
    const owner = new StateOwner(this.path + ".writer");
    try {
      if (this.#original !== undefined && JSON.stringify(StateFile.read(this.path)) !== this.#original) {
        throw new Error("State changed since startup. Reload before taking ownership");
      }
      this.#owner = owner;
    } catch (err) {
      owner.release();
      throw err;
    }
  }

  active(): boolean {
    return this.#owner?.active() ?? false;
  }

  release(): void {
    this.#owner?.release();
  }

  /** Null if there is no file yet. A file that cannot be read is an error, never a fresh start. */
  static read(path: string): unknown {
    let text: string;
    try {
      if (!lstatSync(path).isFile()) throw new Error(`${path} is not a regular file`);
      text = readFileSync(path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (parsed === null) throw new Error("Empty state");
      return parsed;
    } catch {
      throw new Error(`${path} is damaged. Restore the last verified backup`);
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
    this.#owner?.assertCurrent();
    const temporary = `${this.path}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(text);
        await file.sync();
      } finally {
        await file.close();
      }
      this.#owner?.assertCurrent();
      await rename(temporary, this.path);
      const directory = await open(dirname(this.path), "r");
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch (err) {
      await rm(temporary, { force: true }).catch(() => {});
      throw err;
    }
  }
}
