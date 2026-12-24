// What a port makes of a data channel. The channel is simulated, and so is the time.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { RtcPort } from "../src/swarm/link/rtc.ts";
import { PIECE } from "../src/swarm/link/wire.ts";
import { Clock, FakeChannel, page } from "./swarm-link-fakes.mjs";

const MB = 1024 * 1024;

let clock;
beforeEach(() => (clock = new Clock()));
afterEach(() => clock.stop());

/** Bytes that differ from place to place, so that a mix-up shows. */
const noise = (length, seed = 1) => new Uint8Array(length).map((_, i) => (i * 31 + (i >> 8) * 7 + seed) & 255);

/** A message as it goes over the wire. */
const cut = (bytes) =>
  bytes.length <= PIECE
    ? [bytes]
    : [String(bytes.length), ...Array.from({ length: Math.ceil(bytes.length / PIECE) }, (_, i) => bytes.slice(i * PIECE, (i + 1) * PIECE))];

/** A port on a channel, and what its owner sees. */
function open(channel, longest) {
  const connection = {
    connectionState: "connected",
    /** What has come from the other side's browser, in bytes. */
    received: 100,
    getStats: async () => new Map([["pair", { type: "candidate-pair", bytesReceived: connection.received }]]),
    close() {
      this.connectionState = "closed";
      channel.close();
    },
  };
  const seen = { messages: [], ends: 0 };
  const port = new RtcPort(connection, channel, longest);
  const listen = () => port.listen({ message: (bytes) => seen.messages.push(bytes), closed: () => seen.ends++ });
  return { port, channel, connection, seen, listen };
}

/** Two ports that are connected. */
function openBoth(longest) {
  const both = FakeChannel.pair().map((channel) => open(channel, longest));
  for (const { listen } of both) listen();
  return both;
}

/** A port whose other side is not ours. `say` sends something raw to it. */
function openToStranger(longest) {
  const [near, far] = FakeChannel.pair();
  const mine = open(near, longest);
  mine.listen();
  const heard = [];
  far.onmessage = ({ data }) => heard.push(data);
  const say = (...items) => {
    for (const item of items) far.send(item);
    far.flow();
  };
  return { ...mine, far, heard, say };
}

test("messages of every size arrive whole and in order, in both directions", async () => {
  const [a, b] = openBoth();
  const sizes = [1, 6_144, PIECE - 1, PIECE, PIECE + 1, 3, 2 * PIECE, 2 * PIECE + 1, 40_000, 5 * MB, 2];
  for (const [i, size] of sizes.entries()) {
    a.port.send(noise(size, i));
    b.port.send(noise(size, i + 100));
  }
  await clock.pass(100);
  assert.deepEqual(b.seen.messages.map(({ length }) => length), sizes);
  sizes.forEach((size, i) => {
    assert.deepEqual(b.seen.messages[i], noise(size, i));
    assert.deepEqual(a.seen.messages[i], noise(size, i + 100));
  });
});

test("small messages cost nothing extra on the wire, big ones one short note", () => {
  const { port, channel } = open(FakeChannel.pair()[0]);
  port.send(noise(PIECE));
  assert.equal(channel.log.length, 1);
  port.send(noise(PIECE + 1));
  assert.deepEqual(channel.log.slice(1).map((data) => data.byteLength ?? data), [String(PIECE + 1), PIECE, 1]);
});

test("the browser never gets much more than a megabyte to hold, and everything arrives", async () => {
  const [a, b] = openBoth();
  a.channel.isFlowing = false;
  const messages = [noise(5 * MB), noise(10), noise(3 * MB, 5)];
  for (const message of messages) a.port.send(message);
  for (let most = 0; b.seen.messages.length < 3; a.channel.flow(1)) {
    most = Math.max(most, a.channel.bufferedAmount);
    assert(most <= MB + PIECE);
  }
  assert.deepEqual(b.seen.messages, messages);
});

test("messages wait until somebody listens", () => {
  const [near, far] = FakeChannel.pair();
  const { seen, listen } = open(near);
  far.send(noise(5));
  far.send(noise(6));
  far.flow();
  assert.equal(seen.messages.length, 0);
  listen();
  assert.deepEqual(seen.messages, [noise(5), noise(6)]);
});

test("a stranger cannot fill the memory before anybody listens", () => {
  for (const [count, size] of [[1_001, 1], [3, 50_000]]) {
    const [near, far] = FakeChannel.pair();
    const { port, connection } = open(near, 100_000);
    for (let i = 0; i < count; i++) far.send(noise(size));
    far.flow();
    assert(port.ended);
    assert.equal(connection.connectionState, "closed");
  }
});

test("no message may be longer than agreed", () => {
  const { port, seen, say } = openToStranger(200_000);
  assert.throws(() => port.send(noise(200_001)), RangeError);
  port.send(noise(200_000));
  say(...cut(noise(200_000)));
  assert.deepEqual(seen.messages, [noise(200_000)]);
  assert(!port.ended);
  say("200001");
  assert(port.ended);

  const small = openToStranger(1_000);
  small.say(noise(1_000));
  assert(!small.port.ended);
  small.say(noise(1_001));
  assert(small.port.ended);
});

test("whoever sends something that makes no sense is dropped, and nothing of it is delivered", () => {
  const [whole, length] = [noise(PIECE), String(PIECE + 100)];
  const nonsense = {
    "a word that means nothing": ["hello"],
    "an empty word": [""],
    "no length": ["0"],
    "a length below zero": ["-70000"],
    "a length that is no whole number": ["70000.5"],
    "a length in another notation": ["7e4"],
    "a huge length": ["99999999999999999999"],
    "a length above the limit": [String(64 * MB + 1)],
    "a length for a message that fits into one piece": [String(PIECE)],
    "an empty message": [new Uint8Array()],
    "a piece that is too long": [noise(PIECE + 1)],
    "a second length before the first message is whole": [length, length],
    "a first piece that is too short": [length, noise(100)],
    "a last piece that is too short": [length, whole, noise(99)],
    "a last piece that is too long": [length, whole, noise(101)],
    "an empty piece": [length, whole, new Uint8Array()],
  };
  for (const [name, items] of Object.entries(nonsense)) {
    const { port, connection, seen, say } = openToStranger();
    say(...items);
    assert(port.ended, name);
    assert.equal(connection.connectionState, "closed", name);
    assert.deepEqual(seen, { messages: [], ends: 1 }, name);
  }
});

test("whoever asks without end, but takes no answers, does not fill the memory", () => {
  const { port, channel, say } = openToStranger();
  channel.isFlowing = false;
  port.send(new Uint8Array(2 * MB));
  const before = channel.bufferedAmount;
  assert(before >= MB);
  say(...new Array(1_000).fill("ping"));
  assert(!port.ended);
  assert.equal(channel.bufferedAmount, before);
});

test("the other side may open one more channel for what it sends, but not two", () => {
  const { port, connection, seen } = openToStranger();
  const [near, far] = FakeChannel.pair();
  connection.ondatachannel({ channel: near });
  for (const item of cut(noise(2 * PIECE))) far.send(item);
  far.flow();
  assert.deepEqual(seen.messages, [noise(2 * PIECE)]);
  assert(!port.ended);
  connection.ondatachannel({ channel: FakeChannel.pair()[0] });
  assert(port.ended);
});

test("two devices with nothing to say stay connected, for a word now and then", async () => {
  const [a, b] = openBoth();
  await clock.pass(60_000);
  assert(!a.port.ended && !b.port.ended);
  assert.deepEqual([...new Set(a.channel.log)].sort(), ["ping", "pong", "ready"]);
  assert(a.channel.log.length <= 120);
});

test("a device that vanishes without a word is gone after about five seconds", async () => {
  for (const start of [0, 300, 700, 950]) {
    const { port, seen, connection, say } = openToStranger();
    await clock.pass(3_000 + start);
    say("pong");
    await clock.pass(4_400);
    assert(!port.ended, "not yet");
    await clock.pass(1_200);
    assert(port.ended);
    assert.equal(seen.ends, 1);
    assert.equal(connection.connectionState, "closed");
  }
});

test("a device whose page is busy is not gone as long as its browser answers, but not for ever", async () => {
  const live = async (connection, seconds) => {
    for (let i = 0; i < seconds; i++) {
      connection.received += 40;
      await clock.pass(1_000);
    }
  };
  const busy = openToStranger();
  await live(busy.connection, 20);
  assert(!busy.port.ended);
  busy.say("pong");
  await live(busy.connection, 28);
  assert(!busy.port.ended, "it has said something in between");
  await live(busy.connection, 4);
  assert(busy.port.ended);

  const gone = openToStranger();
  await live(gone.connection, 10);
  await clock.pass(6_600);
  assert(gone.port.ended, "its browser does not answer either");
});

test("a device that vanishes in the middle of a big message is noticed too", async () => {
  const { port, channel, far, say } = openToStranger();
  say(...cut(noise(5 * PIECE)).slice(0, 3));
  port.send(noise(5 * MB));
  far.close();
  channel.isFlowing = false;
  await clock.pass(5_600);
  assert(port.ended);
});

test("a slow connection is not a dead one", async () => {
  const { port, channel } = openToStranger();
  channel.isFlowing = false;
  port.send(noise(3 * MB));
  for (let i = 0; i < 20; i++) {
    channel.flow(1);
    await clock.pass(3_000);
  }
  assert(!port.ended);
});

test("a page that wakes up asks first whether the other side is still there", async () => {
  for (const isThere of [true, false]) {
    const { port, heard, say } = openToStranger();
    await clock.pass(1_000);
    clock.sleep(600_000);
    await clock.pass(1_000);
    assert(!port.ended);
    assert.equal(heard.pop(), "ping");
    if (isThere) say("pong");
    await clock.pass(4_000);
    assert(!port.ended);
    if (isThere) say("pong");
    await clock.pass(1_500);
    assert.equal(port.ended, !isThere);
  }
});

test("closing sends what is left, says goodbye and lets go", async () => {
  const [a, b] = openBoth();
  a.channel.isFlowing = false;
  const messages = [noise(3 * MB), noise(4)];
  for (const message of messages) a.port.send(message);
  a.port.close();
  assert.equal(a.seen.ends, 1, "the own listener is told at once");
  a.port.send(noise(1));
  while (!b.port.ended) a.channel.flow(1);
  assert.deepEqual(b.seen, { messages, ends: 1 });
  assert.equal(b.connection.connectionState, "closed");
  a.channel.onclose();
  assert.equal(a.connection.connectionState, "closed");
  assert.deepEqual([a.seen.ends, b.seen.ends], [1, 1]);
});

test("a closed port hears nothing more, and does not wait for ever", async () => {
  const { port, connection, seen, say } = openToStranger();
  port.close();
  say(noise(5), "70000", "nonsense");
  assert.deepEqual(seen, { messages: [], ends: 1 });
  for (let i = 0; i < 6; i++) {
    say("ping");
    await clock.pass(1_000);
  }
  assert.equal(connection.connectionState, "closed");
});

test("a closed port gives up when nobody takes what it still has", async () => {
  const { port, channel, connection, say } = openToStranger();
  channel.isFlowing = false;
  port.send(noise(5 * MB));
  port.close();
  for (let i = 0; i < 6; i++) {
    say("ping");
    await clock.pass(1_000);
  }
  assert.equal(connection.connectionState, "closed");
});

test("leaving the page ends the connection", () => {
  const { port, connection } = openToStranger();
  page.dispatchEvent(new Event("pagehide"));
  assert(port.ended);
  assert.equal(connection.connectionState, "closed");
});

test("after the end nothing goes on in the background", async () => {
  const { port, channel, connection, say } = openToStranger();
  say("bye");
  assert(port.ended);
  const { length } = channel.log;
  await clock.pass(10_000);
  assert.equal(channel.log.length, length);
  assert.deepEqual([channel.onmessage, channel.onclose, connection.onconnectionstatechange], [null, null, null]);
  port.send(noise(1));
  port.close();
  page.dispatchEvent(new Event("pagehide"));
});

test("somebody who never reads cannot fill the memory", () => {
  const { port, channel, connection } = openToStranger();
  channel.isFlowing = false;
  const message = new Uint8Array(8 * MB);
  for (let i = 0; i < 8; i++) port.send(message);
  assert.equal(connection.connectionState, "connected", "a lot of work can wait");
  port.send(message);
  assert(port.ended);
  assert.equal(connection.connectionState, "closed");
});
