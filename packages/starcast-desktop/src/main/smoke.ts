/**
 * `--smoke-test <file>`: loads the page as always, checks that it rendered and that the bridge answers,
 * writes what it found to the file, and ends. The builds use it on the packaged app, on each system. It
 * runs in a folder of its own and signs nothing.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BrowserWindow, app } from "electron";

const TIMEOUT_MS = 60_000;

/** Reads only what the page shows, and asks the bridge what any page may ask. */
const PROBE = `(async () => {
  const until = async (find) => {
    for (let i = 0; i < 100; i++) {
      const found = find();
      if (found) return found;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return null;
  };
  await until(() => document.querySelector("nav a"));
  const bridge = window.starcastDesktop;
  const directory = await fetch("https://directory.0ai.run/v1/health").then((r) => r.status, (e) => String(e));
  return {
    origin: location.origin,
    title: document.title,
    views: [...document.querySelectorAll("nav a")].map((a) => a.textContent.trim()),
    hasNode: typeof process !== "undefined" || typeof require !== "undefined",
    canStorePage: (() => { localStorage.setItem("smoke", "1"); return localStorage.getItem("smoke") === "1"; })(),
    info: await bridge?.call("app.info"),
    wallet: await bridge?.call("wallet.state"),
    unknownCall: await bridge?.call("no.such.call"),
    badParams: await bridge?.call("wallet.signMessage", { messageHex: "zz" }),
    directory,
  };
})()`;

export function smokeTestFile(argv: readonly string[]): string | null {
  const at = argv.indexOf("--smoke-test");
  return at === -1 ? null : (argv[at + 1] ?? null);
}

/** Must run before the app is ready, so that the test never sees the user's own data. */
export function useOwnFolder(): void {
  app.setPath("userData", mkdtempSync(join(tmpdir(), "starcast-smoke-")));
}

export async function runSmokeTest(window: BrowserWindow, file: string): Promise<void> {
  const messages: string[] = [];
  window.webContents.on("console-message", ({ level, message }) => {
    if (level === "error" || level === "warning") messages.push(message);
  });
  const timer = setTimeout(() => finish({ error: "timeout" }), TIMEOUT_MS);
  const finish = (result: Record<string, unknown>) => {
    clearTimeout(timer);
    const { electron, chrome } = process.versions;
    writeFileSync(file, JSON.stringify({ isPackaged: app.isPackaged, electron, chrome, ...result, messages }, null, 2));
    app.exit(isGood(result) ? 0 : 1);
  };
  try {
    finish((await window.webContents.executeJavaScript(PROBE)) as Record<string, unknown>);
  } catch (err) {
    finish({ error: String(err) });
  }
}

/** Reaching the directory is reported but not required: a service that is down is not a broken build. */
function isGood(result: Record<string, unknown>): boolean {
  const is = (name: string, ok: boolean, code?: string) => {
    const reply = result[name] as { ok?: boolean; error?: { code?: string } } | undefined;
    return reply?.ok === ok && reply?.error?.code === code;
  };
  return (
    result.origin === "app://starcast" &&
    (result.views as string[] | undefined)?.length === 4 &&
    result.hasNode === false &&
    result.canStorePage === true &&
    is("info", true) &&
    is("wallet", true) &&
    is("unknownCall", false, "bad_request") &&
    is("badParams", false, "bad_request")
  );
}
