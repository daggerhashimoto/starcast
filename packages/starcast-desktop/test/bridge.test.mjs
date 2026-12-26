/** The page's half of the network, with Rust played by the test. */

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
    new Promise((resolve, reject) => calls.push({ command, args: JSON.parse(JSON.stringify(args)), resolve, reject }));
  page = { __TAURI_INTERNALS__: { invoke }, fetch: async (url) => new Response(`native ${url}`) };
  runInNewContext(script, { window: page, Request, Response, ReadableStream, Uint8Array, URL, Promise, TypeError });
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
