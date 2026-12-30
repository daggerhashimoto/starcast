/** Exclusive writer on one host with a local filesystem. A timeout alone can never steal it. */

import { randomBytes } from "node:crypto";
import { existsSync, linkSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";

export class StateOwner {
  readonly generation = randomBytes(16).toString("hex");
  readonly #record = JSON.stringify({ pid: process.pid, host: hostname(), generation: this.generation });

  constructor(private readonly path: string) {
    // Publish a complete record in one exclusive operation. A crash before link only leaves a temp file.
    const staging = path + "." + this.generation + ".tmp";
    writeFileSync(staging, this.#record, { flag: "wx", mode: 0o600 });
    try {
      if (existsSync(path)) this.#recover();
      try {
        linkSync(staging, path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
        throw new Error("Another writer owns this state");
      }
    } finally {
      unlinkSync(staging);
    }
  }

  #recover(): void {
    const raw = readFileSync(this.path, "utf8");
    const { pid, generation, host } = JSON.parse(raw) as { pid: number; generation: string; host: string };
    if (host !== hostname() || !Number.isSafeInteger(pid) || pid < 1 || !/^[0-9a-f]{32}$/.test(generation)) {
      throw new Error("Invalid owner record. Inspect the stopped service before recovery");
    }
    try {
      process.kill(pid, 0);
      throw new Error("Another writer owns this state");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err;
    }
    // Serialize contenders for this exact dead generation. A late contender must re-read the owner.
    const reclaim = this.path + ".reclaim-" + generation;
    writeFileSync(reclaim, this.#record, { flag: "wx", mode: 0o600 });
    try {
      if (readFileSync(this.path, "utf8") !== raw) throw new Error("State owner changed during recovery");
      unlinkSync(this.path);
    } finally {
      unlinkSync(reclaim);
    }
  }

  active(): boolean {
    try {
      return readFileSync(this.path, "utf8") === this.#record;
    } catch {
      return false;
    }
  }

  assertCurrent(): void {
    if (!this.active()) throw new Error("The writer no longer owns this state");
  }

  release(): void {
    if (this.active()) unlinkSync(this.path);
  }
}
