import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { createForwarder, PageRequests } from "../src/bridge/network.js";
import { APP_ORIGIN, NETWORK_HOSTS } from "../src/shared/origin.js";

const HOST = NETWORK_HOSTS[0];
let base: string;
let seen: IncomingMessage[] = [];
let handle: (req: IncomingMessage, res: ServerResponse) => void;
const server = createServer((req, res) => {
  seen.push(req);
  handle(req, res);
});

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  seen = [];
  handle = (_req, res) => void res.end("{}");
});

const requests = new PageRequests();
const forward = createForwarder({
  hosts: NETWORK_HOSTS,
  fetch: (url, init) => fetch(url.replace(`https://${HOST}`, base), init),
  givenUp: (request) => requests.claim(request.method, request.url),
});

function fromPage(url: string, init: RequestInit = {}, initiatorOrigin: string | null = APP_ORIGIN): Request {
  return Object.assign(new Request(url, init), { initiatorOrigin });
}

test("the hosts are those of the page's own security policy", () => {
  const html = readFileSync("../starcast-web/index.html", "utf8");
  const [, sources] = /connect-src ([^;]+);/.exec(html)!;
  assert.deepEqual(sources!.split(" ").sort(), ["'self'", ...NETWORK_HOSTS.map((host) => `https://${host}`)].sort());
});

test("sends on only what a request needs", async () => {
  handle = (_req, res) => {
    res.writeHead(402, { "content-type": "application/json", "retry-after": "3", "set-cookie": "a=b", server: "x" });
    res.end('{"paid":false}');
  };
  const headers = { "content-type": "application/json", "x-starcast-auth": "abc", cookie: "c=d", authorization: "no" };
  const response = await forward(fromPage(`https://${HOST}/v1/x?y=1`, { method: "POST", headers, body: "{}" }));
  assert.equal(response.status, 402);
  assert.equal(await response.text(), '{"paid":false}');
  assert.equal(response.headers.get("retry-after"), "3");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.equal(response.headers.get("server"), null);
  const [request] = seen;
  assert.equal(request!.url, "/v1/x?y=1");
  assert.equal(request!.headers["x-starcast-auth"], "abc");
  for (const name of ["origin", "referer", "cookie", "authorization"]) assert.equal(request!.headers[name], undefined);
});

test("refuses other hosts, ports, methods and askers", async () => {
  const refused = [
    fromPage("https://example.com/"),
    fromPage(`https://${HOST}.example.com/`),
    fromPage(`https://${HOST}:8443/`),
    fromPage(`http://${HOST}/`),
    fromPage(`https://${HOST}/`, { method: "DELETE" }),
    fromPage(`https://${HOST}/`, {}, "https://example.com"),
    fromPage(`https://${HOST}/`, {}, null),
    new Request(`https://${HOST}/`),
  ];
  for (const request of refused) assert.equal((await forward(request)).status, 403);
  assert.equal(seen.length, 0);
});

test("does not follow a redirect", async () => {
  handle = (_req, res) => void res.writeHead(302, { location: "/elsewhere" }).end();
  assert.equal((await forward(fromPage(`https://${HOST}/`))).type, "error");
  assert.equal(seen.length, 1);
});

test("passes pieces on as they come, and ends the request when the page stops reading", async () => {
  const closed = new Promise<void>((resolve) => {
    handle = (_req, res) => {
      res.write("one");
      res.on("close", resolve);
    };
  });
  const response = await forward(fromPage(`https://${HOST}/`));
  const reader = response.body!.getReader();
  assert.equal(new TextDecoder().decode((await reader.read()).value), "one");
  await reader.cancel();
  await closed;
});

test("ends a request that the page gave up before the first byte", async () => {
  const url = `https://${HOST}/silent`;
  let arrived = () => {};
  const waiting = new Promise<void>((resolve) => (arrived = resolve));
  const closed = new Promise<void>((resolve) => {
    handle = (_req, res) => {
      res.on("close", resolve);
      arrived();
    };
  });
  requests.started(1, "GET", url);
  const response = forward(fromPage(url));
  await waiting;
  requests.ended(1, true);
  await closed;
  assert.equal((await response).type, "error");
});

test("gives up the right one of several equal requests", () => {
  const all = new PageRequests();
  for (const id of [1, 2, 3]) all.started(id, "POST", "https://a/");
  all.started(4, "GET", "https://a/");
  const get = all.claim("GET", "https://a/");
  const posts = [1, 2, 3].map(() => all.claim("POST", "https://a/"));
  all.ended(2, true);
  all.ended(1, false);
  assert.deepEqual([...posts, get].map((signal) => signal.aborted), [false, true, false, false]);
});
