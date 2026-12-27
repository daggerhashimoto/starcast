/** Drives the page of a build with the feature `drive`, see `src-tauri/src/drive.rs`. */

import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class Driver {
  #lines;
  #socket;
  #last = Promise.resolve();

  constructor(socket) {
    this.#socket = socket;
    this.#lines = createInterface({ input: socket })[Symbol.asyncIterator]();
  }

  /**
   * Starts `Starcast.app` the way the Finder does. Started from a shell, the system would hold the shell
   * responsible for the app's WebKit helpers, and `measure.py` would not find them.
   */
  static async launch(bundle, environment = {}) {
    const path = `${mkdtempSync(`${tmpdir()}/starcast-`)}/drive`;
    const settings = Object.entries({ ...environment, STARCAST_DRIVE: path }).flatMap(([name, value]) => ["--env", `${name}=${value}`]);
    spawnSync("open", ["-n", ...settings, bundle], { stdio: "inherit" });
    for (let i = 0; i < 200; i++) {
      await sleep(50);
      const socket = createConnection(path);
      try {
        await once(socket, "connect");
        return new Driver(socket);
      } catch {
        socket.destroy();
      }
    }
    throw new Error("The app did not open its socket");
  }

  /** One order at a time, since the answers bear no name. */
  order(order) {
    const answer = this.#last.then(async () => {
      this.#socket.write(`${JSON.stringify(order)}\n`);
      const { value, done } = await this.#lines.next();
      if (done) throw new Error("The app is gone");
      return JSON.parse(value);
    });
    this.#last = answer.catch(() => {});
    return answer;
  }

  do(action) {
    return this.order({ do: action });
  }

  /** Writes a picture of the whole window, as a PNG. */
  shoot(path) {
    return this.order({ shoot: path });
  }

  /** Runs a function in the page, also an async one. It can use nothing but its JSON arguments. */
  async run(fn, ...args) {
    const key = `r${Math.random().toString(36).slice(2)}`;
    await this.order({
      eval: `(async () => (${fn})(...${JSON.stringify(args)}))().then(
        (value) => { window.${key} = { value }; }, (error) => { window.${key} = { error: String(error?.stack ?? error) }; }); 1`,
    });
    for (;;) {
      const result = await this.order({ eval: `window.${key} ?? null` });
      if (result?.failed) throw new Error(result.failed);
      if (result?.error) throw new Error(result.error);
      if (result) return result.value;
      await sleep(20);
    }
  }

  /** Waits until the function returns something true, and returns that. */
  async until(what, fn, ...args) {
    return this.untilWithin(30_000, what, fn, ...args);
  }

  async untilWithin(ms, what, fn, ...args) {
    const end = Date.now() + ms;
    for (;;) {
      const value = await this.run(fn, ...args);
      if (value) return value;
      if (Date.now() > end) throw new Error(`Waited too long for ${what}`);
      await sleep(100);
    }
  }

  click(text, scope = "body") {
    return this.until(`"${text}"`, (text, scope) => {
      const hit = [...document.querySelectorAll(`${scope} button, ${scope} a`)].find(
        (el) => (el.getAttribute("aria-label") ?? el.textContent).trim().includes(text) && !el.disabled && el.getClientRects().length,
      );
      hit?.click();
      return Boolean(hit);
    }, text, scope);
  }

  /** What went wrong on the page since it was loaded. */
  complaints() {
    return this.run(() => window.driveComplaints);
  }

  async quit() {
    const gone = once(this.#socket, "close");
    await this.do("quit").catch(() => {});
    await gone;
  }
}
