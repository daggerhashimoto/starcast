// Browsers that meet each other: a page with the production CSP, a board, and home routers in between.
import dgram from "node:dgram";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { stripTypeScriptTypes } from "node:module";
import { networkInterfaces } from "node:os";
import * as playwright from "playwright";
import { MemoryBoard } from "../src/swarm/link/board.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

/** The rules of the production page, as `vite.config.ts` writes them. */
const rules = /const csp = \[([^]*?)\]/.exec(read("../vite.config.ts"))[1];
export const CSP = [...rules.matchAll(/^\s*["`](.*)["`],$/gm)]
  .map(([, rule]) => rule.replace("${scriptSrc}", "'self'"))
  .join("; ");

/** Serves the page, the modules without their types, and a board that all pages share. */
export async function servePage(port = 0) {
  const board = new MemoryBoard();
  const streams = new Set();
  const server = createServer((request, response) => {
    const { pathname } = new URL(request.url, "http://localhost");
    if (pathname === "/board" && request.method === "POST") {
      const parts = [];
      request.on("data", (part) => parts.push(part));
      request.on("end", () => {
        const { to, data } = JSON.parse(Buffer.concat(parts));
        board.say(Uint8Array.from(to), Uint8Array.from(data)).then(
          () => response.end(),
          (error) => response.writeHead(400).end(error.message),
        );
      });
    } else if (pathname === "/board") {
      response.writeHead(200, { "content-type": "text/event-stream" });
      const stop = board.listen(({ to, data, at }) => {
        response.write(`data: ${JSON.stringify({ to: [...to], data: [...data], at })}\n\n`);
      });
      streams.add(response);
      response.on("close", () => (stop(), streams.delete(response)));
    } else if (pathname.startsWith("/swarm/")) {
      response.setHeader("content-type", "text/javascript");
      response.end(stripTypeScriptTypes(read(`../src${pathname}`)));
    } else if (/^\/[\w-]+\.js$/.test(pathname)) {
      response.setHeader("content-type", "text/javascript");
      response.end(read(`.${pathname}`));
    } else {
      response.setHeader("content-type", "text/html");
      response.end(`<!doctype html><meta charset="UTF-8" />
        <meta http-equiv="Content-Security-Policy" content="${CSP}" />
        <title>Two devices</title><script type="module" src="/swarm-link-page.js"></script>`);
    }
  });
  await new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    board,
    origin: `http://localhost:${server.address().port}`,
    close() {
      for (const stream of streams) stream.end();
      server.close();
    },
  };
}

/** The browsers that are installed. Chromium has to be. */
export const engines = ["chromium", "firefox", "webkit"].filter(
  (name) => name === "chromium" || existsSync(playwright[name].executablePath()),
);
export const launch = (name) => playwright[name].launch();

/**
 * Puts the pages of a browser into a network. `stun` are its servers. `lan` is where the others in the same
 * network find it: names that end in `.local` can only be looked up in a real network.
 */
export function plugIn(context, { stun, lan }) {
  return context.addInitScript(
    ({ stun, lan }) => {
      const Real = globalThis.RTCPeerConnection;
      globalThis.RTCPeerConnection = class extends Real {
        constructor(config) {
          super({ ...config, iceServers: [{ urls: stun }] });
        }
        addIceCandidate(place) {
          const candidate = place.candidate.replace(/\S+\.local/, lan ?? "elsewhere");
          return candidate.includes("elsewhere") ? Promise.resolve() : super.addIceCandidate({ ...place, candidate });
        }
      };
    },
    { stun, lan },
  );
}

/** Opens the page in a browser of its own person. See `plugIn`. */
export async function open(browser, origin, { path = "/", ...network }) {
  const context = await browser.newContext();
  await plugIn(context, network);
  const page = await context.newPage();
  await page.goto(origin + path);
  await page.waitForFunction(() => globalThis.swarm);
  return page;
}

const COOKIE = 0x2112a442;
/** A router loses what would have to wait longer than this, in ms. */
const LONGEST_WAIT = 500;
const nameOf = ({ address, port }) => `${address}:${port}`;

/** An address of this machine at which it reaches itself. Null if there is none, as without a network. */
export async function findLan() {
  const addresses = Object.values(networkInterfaces()).flat();
  for (const { address, family, internal } of addresses) {
    if (family !== "IPv4" || internal) continue;
    const socket = await bind(address);
    const isHere = new Promise((resolve) => {
      socket.on("message", () => resolve(true));
      setTimeout(resolve, 300, false);
    });
    socket.send("?", socket.address().port, address);
    if (await isHere.finally(() => socket.close())) return address;
  }
  return null;
}

function bind(address) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket("udp4");
    socket.bind(0, address, () => resolve(socket));
  });
}

/**
 * The internet on one machine. Every browser is behind a home router, which lets in only packets from where
 * the device has sent something before. A strict router shows the device under a new port to everybody.
 */
export class Internet {
  /** How many ms a packet takes from one home to another, and how many bytes get into a home per ms. */
  delay = 0;
  rate = Infinity;
  #lan;
  #sockets = [];
  #devices = new Map();
  #isClosed = false;

  constructor(lan, line = {}) {
    this.#lan = lan;
    Object.assign(this, line);
  }

  /** Two STUN servers for the devices of one kind of network. They answer with the outside of the router. */
  async network({ isStrict = false } = {}) {
    return Promise.all([0, 1].map(async () => {
      const server = await this.#bind();
      server.on("message", async (message, from) => {
        if (message.length < 20 || message.readUInt16BE(0) !== 1) return;
        const name = nameOf(from);
        if (!this.#devices.has(name)) this.#devices.set(name, { inside: from, isStrict, outsides: new Map(), sent: new Set() });
        const outside = await this.#outside(this.#devices.get(name), nameOf(server.address()));
        const { address, port } = outside.address();
        const answer = Buffer.alloc(32);
        answer.writeUInt16BE(0x0101, 0);
        answer.writeUInt16BE(12, 2);
        message.copy(answer, 4, 4, 20);
        answer.writeUInt32BE(0x00200008, 20);
        answer.writeUInt16BE(1, 24);
        answer.writeUInt16BE(port ^ (COOKIE >>> 16), 26);
        answer.writeUInt32BE((Buffer.from(address.split(".")).readUInt32BE() ^ COOKIE) >>> 0, 28);
        server.send(answer, from.port, from.address);
      });
      return `stun:${nameOf(server.address())}`;
    }));
  }

  /** STUN servers that never answer, as when a network lets nothing out. */
  async silence() {
    return [`stun:${nameOf((await this.#bind()).address())}`];
  }

  async #bind() {
    const socket = await bind(this.#lan);
    this.#sockets.push(socket);
    return socket;
  }

  /** The socket under which a router shows a device to `other`. */
  #outside(device, other) {
    const key = device.isStrict ? other : "everybody";
    if (!device.outsides.has(key)) {
      device.outsides.set(key, this.#bind().then((socket) => {
        socket.on("message", async (message, from) => {
          const sender = this.#devices.get(nameOf(from));
          if (!sender) return;
          const here = nameOf(socket.address());
          const outside = await this.#outside(sender, here);
          sender.sent.add(here);
          const isKnown = device.sent.has(nameOf(outside.address()));
          const pass = () => this.#isClosed || outside.send(message, device.inside.port, device.inside.address);
          if (!isKnown) return;
          const now = performance.now();
          const [begin, takes] = [Math.max(now, device.free ?? 0), message.length / this.rate];
          // Whatever has to wait too long gets lost.
          if (begin - now > LONGEST_WAIT) return;
          device.free = begin + takes;
          const wait = this.delay + device.free - now;
          if (wait > 0) setTimeout(pass, wait);
          else pass();
        });
        return socket;
      }));
    }
    return device.outsides.get(key);
  }

  close() {
    this.#isClosed = true;
    for (const socket of this.#sockets) socket.close();
  }
}
