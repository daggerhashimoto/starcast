/** The page's half of the bridge, with Rust played by the test. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { beforeEach, describe, test } from "node:test";
import { runInNewContext } from "node:vm";

const script = readFileSync(new URL("../src/bridge.js", import.meta.url), "utf8");
const URL_OF_SELLER = "https://directory.0ai.run/v1/route/ab/infer";
const bytes = (text) => new TextEncoder().encode(text).buffer;

/** Each call to Rust, with the means to answer it. */
let calls;
let page;
beforeEach(() => {
  calls = [];
  const invoke = (command, args) =>
    new Promise((resolve, reject) => calls.push({ command, args: args && JSON.parse(JSON.stringify(args)), resolve, reject }));
  page = Object.assign(new EventTarget(), {
    __TAURI_INTERNALS__: { invoke },
    fetch: async (url) => new Response(`native ${url}`),
    document: Object.assign(new EventTarget(), { documentElement: { dataset: {} } }),
    matchMedia: () => ({ matches: true }),
    MutationObserver: class {
      constructor(run) {
        page.changeTheme = (theme) => {
          page.document.documentElement.dataset.theme = theme;
          run();
        };
      }
      observe() {}
    },
  });
  runInNewContext(script, { window: page, Request, Response, ReadableStream, Uint8Array, URL, Promise, TypeError, Error });
});

const tick = () => new Promise((resolve) => setImmediate(resolve));
/** The next call that nobody has looked at yet. */
async function next(command) {
  for (let i = 0; i < 50 && calls.length === 0; i++) await tick();
  const call = calls.shift();
  assert.equal(call?.command, command);
  return call;
}

describe("the bridge", () => {
  test("sends a request through Rust and hands each piece over as it comes", async () => {
    const answer = page.fetch(URL_OF_SELLER, { method: "POST", headers: { Accept: "text/event-stream" }, body: "{}" });
    const open = await next("net_open");
    const { headers, ...request } = open.args.request;
    assert.deepEqual(request, { url: URL_OF_SELLER, method: "POST", body: "{}" });
    assert.equal(new Map(headers).get("accept"), "text/event-stream");
    open.resolve({ status: 200, headers: [["x-starcast-e2ee", "v1"]] });
    const response = await answer;
    assert.equal(response.headers.get("x-starcast-e2ee"), "v1");
    const reader = response.body.getReader();
    for (const text of ["one", "two"]) {
      const read = await next("net_read");
      assert.equal(read.args.id, open.args.id);
      read.resolve(bytes(text));
      assert.equal(new TextDecoder().decode((await reader.read()).value), text);
    }
    (await next("net_read")).resolve(bytes(""));
    assert.equal((await reader.read()).done, true);
    await tick();
    assert.deepEqual(calls, []);
  });

  test("stops upstream, before the first byte and after it", async () => {
    for (const hasAnswered of [false, true]) {
      const abort = new AbortController();
      const answer = page.fetch(URL_OF_SELLER, { method: "POST", body: "{}", signal: abort.signal });
      const open = await next("net_open");
      let failing = answer;
      if (hasAnswered) {
        open.resolve({ status: 200, headers: [] });
        failing = (await answer).text();
        await next("net_read");
      }
      abort.abort();
      await assert.rejects(failing, { name: "AbortError" });
      assert.equal((await next("net_cancel")).args.id, open.args.id);
    }
  });

  test("tells Rust when nobody wants the rest", async () => {
    const answer = page.fetch(URL_OF_SELLER);
    (await next("net_open")).resolve({ status: 200, headers: [] });
    const { body } = await answer;
    await next("net_read");
    await body.cancel();
    await next("net_cancel");
  });

  test("reads a short answer to its end, also if the page does not", async () => {
    const answer = page.fetch(URL_OF_SELLER);
    (await next("net_open")).resolve({ status: 404, headers: [] });
    assert.equal((await answer).status, 404);
    (await next("net_read")).resolve(bytes("not here"));
    (await next("net_read")).resolve(bytes(""));
  });

  test("fails like the fetch of a browser", async () => {
    const unreachable = page.fetch(URL_OF_SELLER);
    (await next("net_open")).reject("The host could not be reached");
    await assert.rejects(unreachable, { name: "TypeError" });
    const lost = page.fetch(URL_OF_SELLER);
    (await next("net_open")).resolve({ status: 200, headers: [] });
    const text = (await lost).text();
    (await next("net_read")).reject("The connection was lost");
    await assert.rejects(text, { name: "TypeError" });
    await assert.rejects(page.fetch(URL_OF_SELLER, { signal: AbortSignal.abort() }), { name: "AbortError" });
    assert.deepEqual(calls, []);
  });

  test("leaves everything but https to the browser", async () => {
    const own = "http://ipc.localhost/plugin";
    assert.equal(await (await page.fetch(own)).text(), `native ${own}`);
    assert.deepEqual(calls, []);
  });
});

const plain = (value) => JSON.parse(JSON.stringify(value));

describe("window.starcastDesktop", () => {
  test("has everything that the contract names, and no more", () => {
    const contract = readFileSync(new URL("../../starcast-web/src/desktop/bridge.ts", import.meta.url), "utf8");
    const membersOf = (name) => {
      const [, body] = contract.match(new RegExp(`interface ${name} \\{([^]*?)\n\\}`));
      return [...body.matchAll(/^ {2}(?:readonly )?(\w+)[(:]/gm)].map(([, member]) => member);
    };
    const { starcastDesktop } = page;
    assert.deepEqual(Object.keys(starcastDesktop), membersOf("DesktopBridge"));
    assert.deepEqual(Object.keys(starcastDesktop.wallet), membersOf("DesktopKeys"));
    assert.deepEqual(Object.keys(starcastDesktop.settings), membersOf("DesktopSettings"));
    for (const part of [starcastDesktop, starcastDesktop.wallet, starcastDesktop.settings]) assert.ok(Object.isFrozen(part));
  });

  test("hands over a command once, to the listener of the moment", async () => {
    const heard = [];
    const send = (detail) => page.dispatchEvent(new CustomEvent("starcast-command", { detail }));
    page.starcastDesktop.onCommand((command) => heard.push(["first", command.type]));
    await next("commands_ready");
    send({ type: "new-chat" });
    // React sets it again whenever the component does.
    page.starcastDesktop.onCommand((command) => heard.push(["second", command.type, command.id]));
    send({ type: "select-model", id: "qwen" });
    assert.deepEqual(heard, [["first", "new-chat"], ["second", "select-model", "qwen"]]);
    assert.deepEqual(calls, []);
  });

  test("sends bytes as numbers, and turns a refusal into an error", async () => {
    const { wallet } = page.starcastDesktop;
    const signed = wallet.signMessage(new Uint8Array([0, 128, 255]));
    const message = await next("wallet_sign_message");
    assert.deepEqual(message.args, { message: [0, 128, 255] });
    message.resolve("ab");
    assert.equal(await signed, "ab");

    const refused = wallet.signTransaction(new Uint8Array([1]));
    const transaction = await next("wallet_sign_transaction");
    assert.deepEqual(transaction.args, { signatureBase: [1] });
    transaction.reject("This transaction is not for Testnet");
    await assert.rejects(refused, { message: "This transaction is not for Testnet" });

    const none = wallet.publicKey();
    (await next("wallet_public_key")).resolve(null);
    assert.equal(await none, null);
    const shut = wallet.publicKey();
    (await next("wallet_public_key")).reject("The wallet's key did not open. Nothing was changed");
    await assert.rejects(shut, /did not open/);
  });

  test("passes the rest on as it is", async () => {
    const { starcastDesktop } = page;
    starcastDesktop.setBusy(true);
    assert.deepEqual((await next("page_busy")).args, { isBusy: true });
    starcastDesktop.setMenu({ hasChat: true });
    assert.deepEqual((await next("menu_state")).args, { state: { hasChat: true } });
    starcastDesktop.notify("Ready", "Your reply");
    assert.deepEqual((await next("notify")).args, { title: "Ready", body: "Your reply" });
    const saved = starcastDesktop.saveFile("a.md", "text");
    const save = await next("save_file");
    assert.deepEqual(save.args, { name: "a.md", text: "text" });
    save.resolve(false);
    assert.equal(await saved, false);
    const changed = starcastDesktop.settings.change({ keepRunning: false });
    const change = await next("settings_change");
    assert.deepEqual(change.args, { values: { keepRunning: false } });
    change.resolve({ openAtLogin: false, keepRunning: false, notifyWhenReady: true });
    assert.equal(plain(await changed).keepRunning, false);
  });

  test("names the theme as soon as the page has one, and when it changes", async () => {
    page.changeTheme("dark");
    assert.deepEqual((await next("page_theme")).args, { isLight: false });
    page.document.dispatchEvent(new Event("DOMContentLoaded"));
    page.changeTheme("dark");
    page.changeTheme("light");
    assert.deepEqual((await next("page_theme")).args, { isLight: true });
    assert.deepEqual(calls, []);
  });

  test("goes by the system if the page has no theme", async () => {
    page.document.dispatchEvent(new Event("DOMContentLoaded"));
    assert.deepEqual((await next("page_theme")).args, { isLight: true });
  });
});
