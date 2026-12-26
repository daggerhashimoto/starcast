import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { servePage } from "../src/main/page.js";
import { Quitter } from "../src/main/quit.js";
import { APP_ORIGIN, APP_PARTITION } from "../src/shared/origin.js";

const folder = mkdtempSync(join(tmpdir(), "starcast-page-"));
after(() => rmSync(folder, { recursive: true }));

test("the origin and the session of the page never change", () => {
  // Changing either one deletes the wallet, the chats and the channel records of everybody.
  assert.equal(APP_ORIGIN, "app://starcast");
  assert.equal(APP_PARTITION, "persist:starcast");
});

test("serves the page's files and nothing else", async () => {
  mkdirSync(join(folder, "web", "assets"), { recursive: true });
  writeFileSync(join(folder, "web", "index.html"), "<p>hi");
  writeFileSync(join(folder, "web", "assets", "a.js"), "1");
  writeFileSync(join(folder, "secret.txt"), "no");
  const serve = servePage(join(folder, "web"));
  const get = (path: string) => serve(new Request(`app://starcast${path}`));
  const page = await get("/");
  assert.equal(await page.text(), "<p>hi");
  assert.equal(page.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal((await get("/assets/a.js")).headers.get("content-type"), "text/javascript; charset=utf-8");
  for (const path of ["/missing.js", "/..%2fsecret.txt", "/%2e%2e/secret.txt", "/..%5csecret.txt", "/assets", "/%00.js", "/%zz"]) {
    assert.equal((await get(path)).status, 404, path);
  }
  assert.equal((await serve(new Request("app://other/"))).status, 404);
});

function openQuitter(options: { hasPage: boolean; chatMs?: number }) {
  const events: string[] = [];
  let servicesStopped = () => {};
  const quitter = new Quitter({
    emit: ({ status }) => events.push(status),
    hasPage: () => options.hasPage,
    uses: () => true,
    stopServices: () => new Promise((resolve) => (servicesStopped = resolve)),
    exit: () => events.push("exit"),
    chatMs: options.chatMs ?? 60_000,
  });
  return { quitter, events, stopServices: () => servicesStopped() };
}
const soon = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the app ends only after the chat and the services have settled", async () => {
  const { quitter, events, stopServices } = openQuitter({ hasPage: true });
  const done = quitter.quit("quit");
  void quitter.quit("quit");
  await quitter.handlers["quit.chatSettled"]({ stillOpen: 0 });
  await soon();
  assert.deepEqual(events, ["settling"]);
  stopServices();
  await done;
  assert.deepEqual(events, ["settling", "exit"]);
});

test("a page that never answers holds the app only for a while, the services for as long as they need", async () => {
  const { quitter, events, stopServices } = openQuitter({ hasPage: true, chatMs: 5 });
  const done = quitter.quit("quit");
  await soon();
  assert.deepEqual(events, ["settling"]);
  stopServices();
  await done;
  assert.deepEqual(events, ["settling", "exit"]);
});
