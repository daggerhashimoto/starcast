// Browsers with a graphics card, for the tests of src/swarm/gpu. The engine runs in a worker, like in
// the app. Node strips the types of its files, so nothing has to be built.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { chromium, webkit } from "playwright";
import { KEY } from "./swarm-gpu-models.mjs";

const web = new URL("../", import.meta.url);
const software = ["--enable-unsafe-webgpu", "--use-webgpu-adapter=swiftshader", "--enable-unsafe-swiftshader"];

/** Three ways to run WebGPU that share little: two compilers, and one without a graphics card. */
export const BROWSERS = {
  Chrome: () => chromium.launch({ channel: "chrome" }),
  WebKit: () => webkit.launch(),
  SwiftShader: () => chromium.launch({ args: software }),
};

/** Serves the engine, and the sections of `models` as /models/<name>/<section>. */
async function serve(models) {
  const answer = (path) => {
    if (path === "/") return ["text/html", "<!doctype html><title>Swarm</title>"];
    const [, folder, name, section] = path.split("/");
    if (folder === "models") return ["application/octet-stream", models.get(decodeURIComponent(name)).section(+section)];
    const file = new URL(`.${path}`, web);
    if (!/^\/(src\/swarm|tests)\//.test(path) || !existsSync(file)) return null;
    const code = readFileSync(file, "utf8");
    return ["text/javascript", path.endsWith(".ts") ? stripTypeScriptTypes(code) : code];
  };
  const server = createServer((request, response) => {
    const found = answer(new URL(request.url, "http://localhost").pathname);
    response.writeHead(found ? 200 : 404, { "content-type": found?.[0] ?? "text/plain" });
    response.end(found?.[1]);
  });
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  return server;
}

/** Runs in the page: lets worker number `n` do some work. Workers start when they are needed. */
const ask = ([n, work, given]) =>
  new Promise((resolve, reject) => {
    globalThis.workers ??= [];
    const worker = (workers[n] ??= new Worker("/tests/swarm-gpu-worker.js", { type: "module" }));
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = ({ data }) => ("error" in data ? reject(new Error(data.error)) : resolve(data.result));
    worker.onerror = ({ message }) => reject(new Error(message || "The worker does not start."));
    worker.postMessage([work, given], [port2]);
  });

/** A page with a graphics card, or the reason why there is none. */
export async function openGpu(name) {
  const models = new Map();
  let browser;
  try {
    browser = await BROWSERS[name]();
  } catch (error) {
    return `${name} does not start here: ${error.message.split("\n")[0]}`;
  }
  const server = await serve(models);
  const close = async () => {
    await browser.close();
    server.close();
  };
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const call = (work, given, worker = 0) => page.evaluate(ask, [worker, work, given]);
  const problem = await call("open", KEY);
  if (problem) {
    await close();
    return `${name} ${problem}`;
  }
  return { models, close, call };
}
