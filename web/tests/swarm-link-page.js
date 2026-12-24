// What the pages of swarm-link-browsers.test.mjs can do.
import * as bridge from "/swarm/link/bridge.ts";
import * as describe from "/swarm/link/describe.ts";
import * as lobby from "/swarm/link/lobby.ts";
import * as room from "/swarm/link/room.ts";
import * as rtc from "/swarm/link/rtc.ts";
import * as why from "/swarm/link/why.ts";

/** The board of the test server. */
const board = {
  now: () => Date.now() / 1000,
  async say(to, data) {
    const response = await fetch("/board", { method: "POST", body: JSON.stringify({ to: [...to], data: [...data] }) });
    if (!response.ok) throw new Error(await response.text());
  },
  listen(onpost) {
    const source = new EventSource("/board");
    source.onmessage = ({ data }) => {
      const post = JSON.parse(data);
      onpost({ to: Uint8Array.from(post.to), data: Uint8Array.from(post.data), at: post.at });
    };
    return () => source.close();
  },
};

/** A new identity. */
async function newPerson() {
  const pair = await crypto.subtle.generateKey("Ed25519", false, ["sign"]);
  return {
    key: new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)),
    sign: async (message) => new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, message)),
  };
}

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Keeps what a port delivers. `next()` waits for a message, and gives null once the connection has ended. */
function mailbox(port) {
  const messages = [];
  const waiting = [];
  let isOver = false;
  port.listen({
    message: (bytes) => (waiting.length > 0 ? waiting.shift()(bytes) : messages.push(bytes)),
    closed: () => {
      isOver = true;
      for (const resolve of waiting.splice(0)) resolve(null);
    },
  });
  const next = () => {
    if (messages.length > 0) return Promise.resolve(messages.shift());
    return isOver ? Promise.resolve(null) : new Promise((resolve) => waiting.push(resolve));
  };
  return { port, next };
}

/** The same for a port that has been handed to a worker. */
function farMailbox(port) {
  const { port1, port2 } = new MessageChannel();
  bridge.bridge(port, port1);
  const worker = new Worker("/swarm-link-worker.js", { type: "module" });
  worker.postMessage(port2, [port2]);
  const box = {
    send: (bytes) => worker.postMessage({ bytes }),
    close: () => worker.postMessage({ isOver: true }),
    listen({ message, closed }) {
      worker.onmessage = ({ data }) => (data ? message(data) : closed());
    },
  };
  /** Has the worker send something there and back `rounds` times, and says how many ms each took. */
  const race = (rounds) => {
    const { onmessage } = worker;
    return new Promise((resolve) => {
      worker.onmessage = ({ data }) => {
        worker.onmessage = onmessage;
        resolve(data);
      };
      worker.postMessage({ rounds });
    });
  };
  return { ...mailbox(box), race, echo: () => worker.postMessage({ isEcho: true }) };
}

globalThis.swarm = { ...bridge, ...describe, ...lobby, ...room, ...rtc, ...why, board, newPerson, hex, mailbox, farMailbox };
