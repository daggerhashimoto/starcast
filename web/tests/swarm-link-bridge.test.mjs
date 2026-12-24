// How two workers talk to each other over a connection that their pages have made. Everything is simulated.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { bridge } from "../src/swarm/link/bridge.ts";
import { FarPort } from "../src/swarm/link/far.ts";
import { RtcPort } from "../src/swarm/link/rtc.ts";
import { PIECE } from "../src/swarm/link/wire.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { Clock, FakeChannel, FakeMessageChannel } from "./swarm-link-fakes.mjs";

let clock;
beforeEach(() => (clock = new Clock()));
afterEach(() => clock.stop());

const noise = (length, seed = 1) => new Uint8Array(length).map((_, i) => (i * 31 + (i >> 8) * 7 + seed) & 255);

/** Two connections that are open. Each can make more channels. */
function connected() {
  const ends = FakeChannel.pair().map((channel) => ({ connectionState: "connected", channels: [channel] }));
  for (const [i, end] of ends.entries()) {
    const other = ends[1 - i];
    end.createDataChannel = () => {
      const [mine, theirs] = FakeChannel.pair();
      mine.readyState = "connecting";
      end.channels.push(mine);
      other.channels.push(theirs);
      queueMicrotask(() => {
        other.ondatachannel?.({ channel: theirs });
        if (mine.readyState !== "connecting") return;
        mine.readyState = "open";
        mine.onopen?.();
      });
      return mine;
    };
    end.getStats = async () => new Map();
    end.close = () => {
      if (end.connectionState === "closed") return;
      end.connectionState = "closed";
      for (const { channels } of ends) {
        for (const channel of channels) {
          if (channel.readyState === "closed") continue;
          channel.readyState = "closed";
          if (channels === other.channels) queueMicrotask(() => channel.onclose?.());
        }
      }
    };
  }
  return ends;
}

/** A page and its worker, on their end of a connection. `isAble` says whether the browser can hand channels over. */
function open(connection, isAble = true) {
  const page = new RtcPort(connection, connection.channels[0]);
  const { port1, port2 } = new FakeMessageChannel(isAble);
  const side = { connection, page, messages: [], ends: 0, isOver: false };
  bridge(page, port1).then(() => (side.isOver = true));
  side.start = () => {
    side.worker = new FarPort(port2);
    side.worker.listen({ message: (bytes) => side.messages.push(bytes), closed: () => side.ends++ });
    return side;
  };
  return side;
}
const openBoth = (...able) => connected().map((connection, i) => open(connection, able[i]).start());

/** How many messages a page has sent itself. Words do not count. */
const byPage = ({ connection }) => connection.channels[0].log.filter((data) => typeof data !== "string").length;

test("two workers talk to each other, and their pages have nothing to do with it", async () => {
  const [a, b] = openBoth();
  const sizes = [1, PIECE, 3 * PIECE + 5, 2, 100_000];
  for (const [i, size] of sizes.entries()) {
    a.worker.send(noise(size, i));
    b.worker.send(noise(size, i + 50));
  }
  await clock.pass(100);
  assert.deepEqual(b.messages, sizes.map((size, i) => noise(size, i)));
  assert.deepEqual(a.messages, sizes.map((size, i) => noise(size, i + 50)));
  assert.deepEqual([byPage(a), byPage(b)], [0, 0]);
});

test("everything arrives in order, whichever of the two browsers can hand channels over", async () => {
  for (const able of [[true, false], [false, true], [false, false]]) {
    const [a, b] = openBoth(...able);
    for (let i = 0; i < 20; i++) {
      a.worker.send(noise(i * 700 + 1, i));
      if (i % 2) b.worker.send(noise(i * 900 + 1, i));
      if (i % 5 === 4) await clock.pass(50);
    }
    await clock.pass(100);
    assert.deepEqual(b.messages, Array.from({ length: 20 }, (_, i) => noise(i * 700 + 1, i)));
    assert.deepEqual(a.messages, Array.from({ length: 10 }, (_, i) => noise((2 * i + 1) * 900 + 1, 2 * i + 1)));
    assert.deepEqual([byPage(a) > 0, byPage(b) > 0], able.map((isAble) => !isAble));
  }
});

test("a worker that starts late misses nothing", async () => {
  const [near, far] = connected();
  const [a, b] = [open(near).start(), open(far)];
  for (let i = 0; i < 5; i++) a.worker.send(noise(5_000, i));
  await clock.pass(3_000);
  b.start();
  await clock.pass(100);
  assert.deepEqual(b.messages, Array.from({ length: 5 }, (_, i) => noise(5_000, i)));
});

test("a page that listens itself also hears what a worker says", async () => {
  const [near, far] = connected();
  const a = open(near).start();
  const [port, heard] = [new RtcPort(far, far.channels[0]), []];
  port.listen({ message: (bytes) => heard.push(bytes), closed: () => heard.push("closed") });
  a.worker.send(noise(9_000));
  port.send(noise(7));
  await clock.pass(100);
  assert.deepEqual([heard, a.messages], [[noise(9_000)], [noise(7)]]);
  a.worker.close();
  await clock.pass(100);
  assert.equal(heard[1], "closed");
});

for (const [name, close] of Object.entries({ worker: ({ worker }) => worker.close(), page: ({ page }) => page.close() })) {
  test(`if the ${name} ends the connection, everything that was sent before still arrives`, async () => {
    for (const able of [[true, true], [false, true], [true, false]]) {
      const [a, b] = openBoth(...able);
      await clock.pass(50);
      for (const channel of a.connection.channels) channel.isFlowing = false;
      const messages = [noise(50_000), noise(3)];
      for (const bytes of messages) a.worker.send(bytes);
      await clock.pass(50);
      close(a);
      await clock.pass(50);
      assert.equal(a.ends, 1, "the own worker is told at once");
      a.worker.send(noise(1));
      for (let i = 0; !b.ends; i++) {
        assert(i < 100);
        for (const channel of a.connection.channels) channel.flow(1);
        await clock.pass(50);
      }
      assert.deepEqual(b.messages, messages);
      await clock.pass(50);
      assert.deepEqual([a, b].map(({ connection, ends, isOver }) => [connection.connectionState, ends, isOver]), [
        ["closed", 1, true],
        ["closed", 1, true],
      ]);
    }
  });
}

test("nobody sends anything before somebody listens on the other side", async () => {
  const [near, far] = connected();
  const a = open(near).start();
  const port = new RtcPort(far, far.channels[0]);
  a.worker.send(noise(10));
  await clock.pass(3_000);
  assert.deepEqual([byPage(a), near.channels.length], [0, 1]);
  const heard = [];
  port.listen({ message: (bytes) => heard.push(bytes), closed: () => heard.push("closed") });
  await clock.pass(50);
  assert.deepEqual([heard, near.channels.length], [[noise(10)], 2]);
});

test("a worker may leave at any moment, and the other side is told", async () => {
  const [near, far] = connected();
  // Nobody has listened on the other side.
  const [a, port] = [open(near).start(), new RtcPort(far, far.channels[0])];
  a.worker.close();
  await clock.pass(50);
  assert.deepEqual([port.ended, a.isOver, near.connectionState], [true, true, "closed"]);
  // The channel is on its way to the worker.
  for (let turns = 0; turns < 12; turns++) {
    const [a, b] = openBoth();
    for (let i = 0; i < turns; i++) await null;
    a.worker.close();
    await clock.pass(50);
    assert.deepEqual([a.isOver, b.ends, b.isOver, a.connection.connectionState], [true, 1, true, "closed"], `${turns}`);
  }
});

test("a stranger who does not wait until somebody listens cannot fill the memory of a worker", async () => {
  const [near, far] = connected();
  const page = new RtcPort(near, near.channels[0]);
  const channel = far.createDataChannel("");
  await clock.pass(50);
  for (let i = 0; i < 1_001; i++) channel.send(noise(5));
  await clock.pass(50);
  assert(page.ended);
});

test("a worker is told when the other side has vanished", async () => {
  const [a, b] = openBoth();
  a.worker.send(noise(10));
  await clock.pass(3_000);
  for (const { channels } of [a.connection, b.connection]) for (const channel of channels) channel.isFlowing = false;
  await clock.pass(3_500);
  assert.equal(a.ends, 0, "not yet");
  await clock.pass(3_000);
  assert.deepEqual([a.ends, a.isOver, a.connection.connectionState], [1, true, "closed"]);
});

test("a page that is too busy to answer is not gone while its worker sends something", async () => {
  const [near, far] = connected();
  const a = open(near).start();
  const channel = far.createDataChannel("");
  await clock.pass(100);
  for (let i = 0; i < 20; i++) {
    channel.send(noise(5));
    await clock.pass(1_000);
  }
  assert.deepEqual([a.ends, a.messages.length], [0, 20]);
  await clock.pass(6_500);
  assert.equal(a.ends, 1);
});

test("a connection ends, even if the other side does not let go", async () => {
  const [a, b] = openBoth();
  await clock.pass(100);
  // It goes on answering, but does not want to hear the goodbye.
  for (const channel of b.connection.channels.slice(1)) channel.onmessage = null;
  a.worker.close();
  await clock.pass(5_000);
  assert.equal(a.connection.connectionState, "connected", "something may still be on its way");
  await clock.pass(15_000);
  assert.equal(a.connection.connectionState, "closed");
});

test("nonsense on the channel of a worker ends the connection", async () => {
  for (const nonsense of ["hello", "0", new Uint8Array(), noise(PIECE + 1)]) {
    const [near, far] = connected();
    const a = open(near).start();
    const channel = far.createDataChannel("");
    await clock.pass(50);
    channel.send(nonsense);
    await clock.pass(50);
    assert.deepEqual([a.messages, a.ends, near.connectionState], [[], 1, "closed"]);
  }
});

test("a worker can also talk to another one in the same page that speaks first", async () => {
  for (const isLeaving of [true, false]) {
    const { port1, port2 } = new FakeMessageChannel();
    const [worker, other] = [new FarPort(port2), new LocalPort(port1)];
    const heard = [worker, other].map((port) => {
      const all = [];
      port.listen({ message: (bytes) => all.push(bytes), closed: () => all.push("closed") });
      return all;
    });
    worker.send(noise(4));
    other.send(noise(3));
    await clock.pass(50);
    (isLeaving ? worker : other).close();
    await clock.pass(50);
    assert.deepEqual(heard, [[noise(3), "closed"], [noise(4), "closed"]]);
  }
});
