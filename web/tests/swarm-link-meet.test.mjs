// How devices meet, and what strangers can do about it. WebRTC and the time are simulated, the crypto is real.
import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { join } from "../src/swarm/engine.ts";
import { writeAnnouncement } from "../src/swarm/link/announcement.ts";
import { EVERYONE, LONGEST_POST } from "../src/swarm/link/board.ts";
import { discreet, pack, unpack } from "../src/swarm/link/describe.ts";
import { announce, connect, watch } from "../src/swarm/link/lobby.ts";
import { remember } from "../src/swarm/link/meet.ts";
import { createRoom, hostRoom, inviteLink, joinRoom, readInvite } from "../src/swarm/link/room.ts";
import { Attempt } from "../src/swarm/link/rtc.ts";
import { addressOf, newKeyPair, seal, secretsOf, unseal } from "../src/swarm/link/secrets.ts";
import { whyNot } from "../src/swarm/link/why.ts";
import { hex } from "../src/swarm/protocol.ts";
import { Clock, FakeConnection, HostileBoard, newPerson, page } from "./swarm-link-fakes.mjs";

const [HERE, CALL, ANSWER] = [1, 2, 3];
const offer = { kind: "phone", memory: 1_500, speed: 900, wants: 1, gpu: true, holds: [] };
const text = new TextEncoder();

let clock, board, me, you;
beforeEach(async () => {
  clock = new Clock();
  board = new HostileBoard();
  [me, you] = await Promise.all([newPerson(), newPerson()]);
  globalThis.RTCPeerConnection = FakeConnection;
  FakeConnection.network = FakeConnection.hostNetwork = "open";
  Object.assign(FakeConnection, { home: "203.0.113.7", isLocal: true });
});
afterEach(() => {
  // Whatever is still open has to end while its clock runs, or it would stop timers of the next test.
  page.dispatchEvent(new Event("pagehide"));
  for (const connection of FakeConnection.all) connection.close();
  clock.stop();
});

/** Takes in everybody who comes. */
function receive(callers) {
  const peers = [];
  const over = (async () => {
    for await (const peer of callers) peers.push(peer);
  })();
  over.catch(() => undefined);
  return { peers, over };
}

/** What arrives at a port. */
function hear(port) {
  const heard = { messages: [], isOver: false };
  port.listen({ message: (bytes) => heard.messages.push(bytes), closed: () => (heard.isOver = true) });
  return heard;
}

const crowd = (count) => Promise.all(Array.from({ length: count }, newPerson));

/** The devices in the lobby. */
function look(signal) {
  const seen = { devices: [], times: 0 };
  watch(board, (devices) => (seen.times++, (seen.devices = devices)), { signal });
  return seen;
}

/** A device that has announced itself. */
async function announced(person = me, options = {}) {
  const callers = receive(announce(board, person, () => offer, options));
  const seen = look();
  const isIt = ({ key }) => hex(key) === hex(person.key);
  const device = await clock.until(() => seen.devices.find(isIt));
  return { ...callers, device };
}

async function assertConnected(near, far) {
  const [a, b] = [hear(near), hear(far)];
  near.send(Uint8Array.of(1, 2));
  far.send(Uint8Array.of(3));
  await clock.until(() => a.messages.length > 0 && b.messages.length > 0);
  assert.deepEqual([[...a.messages[0]], [...b.messages[0]]], [[3], [1, 2]]);
}

test("a room connects two devices with two posts, and each learns who the other one is", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const { value, error } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  assert.equal(error, undefined);
  await clock.until(() => peers.length > 0);
  assert.deepEqual([value.key, peers[0].key], [me.key, you.key]);
  await assertConnected(value.port, peers[0].port);
  assert.deepEqual(board.posts.map(({ data }) => data[0]), [CALL, ANSWER]);
  const [call, answer] = board.posts;
  assert.equal(hex(call.to), hex(room.id));
  assert.equal(hex(answer.to), hex(call.data.slice(1, 33)), "the answer goes to the key that the caller made for this");
});

test("the lobby connects a caller with the device that it picked", async () => {
  const { peers, device } = await announced();
  assert.deepEqual(device.offer, offer);
  const { value: port } = await clock.outcome(connect(board, you, device));
  await clock.until(() => peers.length > 0);
  assert.deepEqual(peers[0].key, you.key);
  await assertConnected(port, peers[0].port);
  assert.deepEqual(board.posts.map(({ data }) => data[0]), [HERE, CALL, ANSWER]);
});

test("posts are small, and do not say who calls, where anybody is, or what the invitation was", async () => {
  const room = await createRoom();
  receive(hostRoom(board, me, room));
  await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  await announced();
  const address = "cb007107"; // 203.0.113.7
  for (const { to, data } of board.posts) {
    assert(data.length < 300);
    const post = hex(join(to, data));
    for (const secret of [address, hex(room.door.key), hex(you.key)]) assert(!post.includes(secret));
    assert(data[0] === HERE || !post.includes(hex(me.key)));
  }
});

test("several phones can join at once", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const phones = await crowd(6);
  const joined = Promise.all(phones.map((phone) => joinRoom(board, phone, { id: room.id, door: room.door.key })));
  const { value } = await clock.outcome(joined);
  assert(value.every(({ key }) => hex(key) === hex(me.key)));
  await clock.until(() => peers.length === 6);
  const names = (people) => people.map(({ key }) => hex(key)).sort();
  assert.deepEqual(names(peers), names(phones));
  for (const [i, phone] of phones.entries()) {
    await assertConnected(value[i].port, peers.find(({ key }) => hex(key) === hex(phone.key)).port);
  }
});

/** A room whose code shows how to reach its host. */
async function roomWithCode() {
  const room = await createRoom();
  const shown = [];
  const show = async () => {
    const attempt = new Attempt();
    shown.push({ attempt, description: await attempt.describe() });
    return readInvite(inviteLink(room, "https://example.org/", { gift: new Uint8Array(16), shown: shown.at(-1).description }));
  };
  const takeShown = (name) => {
    const place = shown.findIndex(({ description }) => description.name === name);
    return place < 0 ? null : shown.splice(place, 1)[0];
  };
  const invite = await show();
  return { invite, show, shown, ...receive(hostRoom(board, me, room, { takeShown })) };
}
const kinds = () => board.posts.map(({ data }) => data[0]);

test("a code that shows how to reach its host saves a post, and each learns who the other one is", async () => {
  const { invite, peers } = await roomWithCode();
  const { value, error } = await clock.outcome(joinRoom(board, you, invite));
  assert.equal(error, undefined);
  await clock.until(() => peers.length > 0);
  assert.deepEqual([value.key, peers[0].key], [me.key, you.key]);
  await assertConnected(value.port, peers[0].port);
  assert.deepEqual(kinds(), [CALL]);
  assert(board.posts[0].data.length < 500);
  value.port.close();
  await clock.pass(10_000);
  assert.equal(FakeConnection.all.size, 0, "nothing is left of either way");
});

test("a code only shows addresses that mean nothing elsewhere", async () => {
  const { invite } = await roomWithCode();
  assert.deepEqual(invite.ticket.shown.addresses.map(({ from, host }) => [from, host.endsWith(".local")]), [["inside", true]]);
});

test("two phones that see the same code both get in, one of them by an answer on the board", async () => {
  const { invite, peers } = await roomWithCode();
  const phones = await crowd(2);
  const { value } = await clock.outcome(Promise.all(phones.map((phone) => joinRoom(board, phone, invite))));
  await clock.until(() => peers.length === 2);
  for (const [i, phone] of phones.entries()) {
    await assertConnected(value[i].port, peers.find(({ key }) => hex(key) === hex(phone.key)).port);
  }
  assert.deepEqual(kinds(), [CALL, CALL, ANSWER]);
});

test("whoever sees the code in another network gets an answer without any delay", async () => {
  const { invite, peers, shown } = await roomWithCode();
  FakeConnection.home = "198.51.100.20";
  const start = performance.now();
  const { value } = await clock.outcome(joinRoom(board, you, invite));
  await clock.until(() => peers.length > 0);
  await assertConnected(value.port, peers[0].port);
  assert.deepEqual([kinds(), shown.length], [[CALL, ANSWER], 0]);
  assert(performance.now() - start < 1_000);
});

test("if the network does not let its devices find each other, the answer comes a moment later", async () => {
  const { invite, peers } = await roomWithCode();
  FakeConnection.isLocal = false;
  const start = performance.now();
  const { value } = await clock.outcome(joinRoom(board, you, invite));
  await clock.until(() => peers.length > 0);
  await assertConnected(value.port, peers[0].port);
  assert.deepEqual(kinds(), [CALL, ANSWER]);
  assert(performance.now() - start < 4_000);
});

test("a code from yesterday still lets a phone in", async () => {
  const { invite, peers, shown } = await roomWithCode();
  for (const { attempt } of shown.splice(0)) attempt.close();
  const { value } = await clock.outcome(joinRoom(board, you, invite));
  await clock.until(() => peers.length > 0);
  await assertConnected(value.port, peers[0].port);
  assert.deepEqual(kinds(), [CALL, ANSWER]);
});

test("nobody can show the connection of somebody else in a code of their own, and pass on what is said", async () => {
  const { invite, peers } = await roomWithCode();
  const [mallory, own, pair] = [await newPerson(), await createRoom(), await newKeyPair()];
  const joining = clock.outcome(joinRoom(board, you, { id: own.id, door: own.door.key, ticket: invite.ticket }));
  const [{ data }] = await clock.until(() => board.of(CALL).length > 0 && board.of(CALL));
  // The call is for Mallory, who can read it.
  const caller = data.slice(1, 33);
  const back = await secretsOf(own.door, caller, own.door.key, caller);
  const said = (await unseal(back.call, data.slice(33))).slice(96);
  const length = 256 * said[0] + said[1];
  const front = await secretsOf(pair, invite.door, invite.door, pair.key);
  const [description, reply] = [unpack(said.slice(2, 2 + length)), said.slice(2 + length)];
  const note = await writeNote(mallory, "starcast-swarm-c", [invite.door, pair.key], description, front.call, reply);
  board.inject(invite.id, join(Uint8Array.of(CALL), pair.key, note));
  // The two are connected directly now, but their proofs differ.
  const { error } = await joining;
  assert.equal(error.reason, "silent");
  assert.equal(peers.length, 0);
});

test("it works when a post is visible long before the board says so", async () => {
  board.slowness = 8_000;
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const { value } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  await clock.until(() => peers.length > 0, 20_000);
  await assertConnected(value.port, peers[0].port);
});

test("a copy of a call gets no second answer, whenever it comes", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const joining = joinRoom(board, you, { id: room.id, door: room.door.key });
  const [{ to, data }] = await clock.until(() => board.of(CALL).length > 0 && board.of(CALL));
  for (let i = 0; i < 5; i++) board.inject(to, data);
  await clock.outcome(joining);
  await clock.until(() => peers.length > 0);
  await clock.pass(3_000);
  board.inject(to, data);
  await clock.pass(3_000);
  assert.equal(board.of(ANSWER).length, 1);
  assert.equal(peers.length, 1);
});

test("what a host remembers does not grow without end", () => {
  const known = new Set();
  const isNew = (id) => remember(known, id, 3);
  assert.deepEqual(["a", "b", "a", "c", "b", "d", "b", "a"].map(isNew), [true, true, false, true, false, true, false, true]);
  assert.equal(known.size, 3);
});

test("a device whose clock is wrong because it slept gets in all the same", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const behind = { now: () => board.now() - 3_600, say: board.say.bind(board), listen: board.listen.bind(board) };
  assert((await clock.outcome(joinRoom(behind, you, { id: room.id, door: room.door.key }))).value);
  await clock.until(() => peers.length === 1);
});

test("a spoiled copy that comes first does not keep the real call out", async () => {
  const room = await createRoom();
  const invite = { id: room.id, door: room.door.key };
  const other = new HostileBoard();
  void joinRoom(other, you, invite).catch(() => undefined);
  const [{ to, data }] = await clock.until(() => other.of(CALL).length > 0 && other.of(CALL));
  receive(hostRoom(board, me, room));
  for (const at of [5, 40, 60, data.length - 1]) {
    const spoiled = data.slice();
    spoiled[at] ^= 1;
    board.inject(to, spoiled);
  }
  await clock.pass(1_000);
  assert.equal(board.of(ANSWER).length, 0);
  board.inject(to, data);
  await clock.until(() => board.of(ANSWER).length === 1);
});

test("a call from a while ago gets no answer", async () => {
  const room = await createRoom();
  const other = new HostileBoard();
  void joinRoom(other, you, { id: room.id, door: room.door.key }).catch(() => undefined);
  const [{ to, data }] = await clock.until(() => other.of(CALL).length > 0 && other.of(CALL));
  board.inject(to, data, Math.floor(board.now()) - 45);
  receive(hostRoom(board, me, room));
  await clock.pass(3_000);
  assert.equal(board.of(ANSWER).length, 0);
});

test("posts without sense are ignored on both sides", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const joining = joinRoom(board, you, { id: room.id, door: room.door.key });
  await clock.until(() => board.of(CALL).length > 0);
  const caller = board.of(CALL)[0].data.slice(1, 33);
  const noise = (length) => crypto.getRandomValues(new Uint8Array(length));
  for (const kind of [0, HERE, CALL, ANSWER, 4, 255]) {
    for (const length of [0, 1, 8, 9, 10, 32, 33, 45, 200, 5_000]) {
      for (const to of [room.id, caller, noise(32)]) board.inject(to, join(Uint8Array.of(kind), noise(length)));
    }
    for (const to of [room.id, caller]) board.inject(to, new Uint8Array());
  }
  assert((await clock.outcome(joining)).value);
  await clock.until(() => peers.length > 0);
  assert.equal(peers.length, 1);
});

/** What a caller or a host tells the other side, sealed for it. */
async function writeNote(person, tag, signed, description, secret, more = new Uint8Array()) {
  const signature = await person.sign(join(text.encode(tag), ...signed));
  const packed = pack(description);
  return seal(secret, join(person.key, signature, Uint8Array.of(0, packed.length), packed, more));
}

const somewhere = {
  name: "abcd",
  password: "abcdefghijklmnopqrstuvwx",
  fingerprint: new Uint8Array(32),
  network: "open",
  addresses: [{ from: "outside", host: "203.0.113.7", port: 4001 }],
};

test("nobody without the room's secret can answer in it, not even others who were invited", async () => {
  const room = await createRoom();
  const joining = joinRoom(board, you, { id: room.id, door: room.door.key });
  const [{ data }] = await clock.until(() => board.of(CALL).length > 0 && board.of(CALL));
  const caller = data.slice(1, 33);
  const own = await newKeyPair();
  for (const secrets of [
    await secretsOf(own, caller, room.door.key, caller),
    await secretsOf(own, room.door.key, room.door.key, caller),
  ]) {
    assert.equal(await unseal(secrets.call, data.slice(33)), null, "nor read the call");
    const answer = await writeNote(await newPerson(), "starcast-swarm-d", [room.door.key], somewhere, secrets.answer);
    board.inject(caller, join(Uint8Array.of(ANSWER), answer));
  }
  await clock.pass(5_000);
  const { peers } = receive(hostRoom(board, me, room));
  assert.deepEqual((await clock.outcome(joining)).value.key, me.key);
  await clock.until(() => peers.length > 0);
});

test("a device that shows somebody else's door as its own is found out", async () => {
  const { device } = await announced();
  const thief = await newPerson();
  const said = await writeAnnouncement(thief, device);
  board.inject(EVERYONE, said);
  const seen = look();
  const copy = await clock.until(() => seen.devices.find(({ key }) => hex(key) === hex(thief.key)));
  const { error } = await clock.outcome(connect(board, you, copy));
  assert.equal(error.reason, "stranger");
});

test("a device cannot sit between two others by passing on what they say", async () => {
  // Mallory waits in the lobby, and calls another device with the description of whoever calls Mallory.
  const [mallory, victim] = [await newPerson(), await announced()];
  const [door, own] = [await newKeyPair(), await newKeyPair()];
  const until = Math.floor(board.now()) + 300;
  board.inject(EVERYONE, await writeAnnouncement(mallory, { offer, until, door: door.key }));
  const seen = look();
  const device = await clock.until(() => seen.devices.find(({ key }) => hex(key) === hex(mallory.key)));
  const connecting = clock.outcome(connect(board, you, device));

  const callTo = async (key) => {
    const address = hex(await addressOf(key));
    return clock.until(() => board.of(CALL).find(({ to }) => hex(to) === address));
  };
  const { data } = await callTo(door.key);
  const caller = data.slice(1, 33);
  const front = await secretsOf(door, caller, door.key, caller);
  const theirs = unpack((await unseal(front.call, data.slice(33))).slice(98));

  const { door: other } = victim.device;
  const back = await secretsOf(own, other, other, own.key);
  const call = await writeNote(mallory, "starcast-swarm-c", [other, own.key], theirs, back.call);
  board.inject(await addressOf(other), join(Uint8Array.of(CALL), own.key, call));
  const [answered] = await clock.until(() => board.of(ANSWER).length > 0 && board.of(ANSWER));
  const answer = unpack((await unseal(back.answer, answered.data.slice(1))).slice(98));

  const passedOn = await writeNote(mallory, "starcast-swarm-d", [door.key], answer, front.answer);
  board.inject(caller, join(Uint8Array.of(ANSWER), passedOn));

  // Now the two are connected directly, and both believe that they are talking to Mallory. But their proofs differ.
  const { error } = await connecting;
  assert.equal(error.reason, "stranger");
  assert.equal(victim.peers.length, 0);
});

test("a caller has to sign with the key that it shows", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  const liar = { key: you.key, sign: (await newPerson()).sign };
  const { error } = await clock.outcome(joinRoom(board, liar, { id: room.id, door: room.door.key }));
  assert.equal(error.reason, "silent");
  assert.deepEqual([peers.length, board.of(ANSWER).length], [0, 0]);
});

test("a host that signs with another key than it shows is not believed", async () => {
  const room = await createRoom();
  receive(hostRoom(board, { key: me.key, sign: (await newPerson()).sign }, room));
  const { error } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  assert.equal(error.reason, "silent");
});

test("whoever is not accepted learns nothing and costs nothing", async () => {
  const room = await createRoom();
  const asked = [];
  const accept = async (key) => (asked.push(hex(key)), false);
  const { peers } = receive(hostRoom(board, me, room, { accept }));
  const { error } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  assert.equal(error.reason, "silent");
  assert.equal(whyNot(error), "The other device did not answer. It has probably left, or it is busy.");
  assert.deepEqual([asked, peers.length, board.of(ANSWER).length], [[hex(you.key)], 0, 0]);
  assert.equal(FakeConnection.all.size, 0);
});

/** Calls that make sense, from people who then never come to the door. */
function ghosts(room, people) {
  return Promise.all(
    people.map(async (person) => {
      const own = await newKeyPair();
      const { call } = await secretsOf(own, room.door.key, room.door.key, own.key);
      const note = await writeNote(person, "starcast-swarm-c", [room.door.key, own.key], somewhere, call);
      return join(Uint8Array.of(CALL), own.key, note);
    }),
  );
}

test("callers who never come to the door take up little, and not for long", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  await clock.pass(100);
  for (const call of await ghosts(room, await crowd(150))) board.inject(room.id, call);
  await clock.until(() => FakeConnection.all.size === 100);
  await clock.pass(3_000);
  assert.equal(FakeConnection.all.size, 100);
  await clock.pass(25_000);
  assert.equal(FakeConnection.all.size, 0, "they are forgotten");
  assert((await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }))).value);
  await clock.until(() => peers.length === 1);
});

test("one caller has one place, however often it calls, and its last call counts", async () => {
  const room = await createRoom();
  const failures = [];
  const { peers } = receive(hostRoom(board, me, room, { onfail: (error) => failures.push(error) }));
  await clock.pass(100);
  const people = [...(await crowd(99)), ...new Array(50).fill(you)];
  for (const call of await ghosts(room, people)) board.inject(room.id, call);
  await clock.pass(2_000);
  assert.equal(FakeConnection.all.size, 100, "now every place is taken");
  const { value } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  await clock.until(() => peers.length === 1);
  await assertConnected(value.port, peers[0].port);
  assert.equal(FakeConnection.all.size, 99 + 2, "its calls before are over");
  assert.deepEqual(failures, [], "a call that was replaced is no failure");
});

test("calls that nobody could have made for this door do not take up a place", async () => {
  const room = await createRoom();
  const { peers } = receive(hostRoom(board, me, room));
  await clock.pass(100);
  const other = await createRoom();
  for (const call of await ghosts(other, await crowd(150))) board.inject(room.id, call);
  assert((await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }))).value);
  await clock.until(() => peers.length === 1);
});

test("no more than a hundred callers are looked up at the same time", async () => {
  const room = await createRoom();
  const asked = [];
  const accept = () => new Promise((resolve) => asked.push(resolve));
  receive(hostRoom(board, me, room, { accept }));
  await clock.pass(100);
  for (const call of await ghosts(room, await crowd(150))) board.inject(room.id, call);
  await clock.until(() => asked.length === 100);
  await clock.pass(1_000);
  assert.equal(asked.length, 100);
  for (const answer of asked) answer(false);
  await clock.pass(100);
  joinRoom(board, you, { id: room.id, door: room.door.key }).catch(() => undefined);
  await clock.until(() => asked.length === 101);
});

test("a caller is only looked up once at a time, however often it calls", async () => {
  const room = await createRoom();
  const asked = [];
  const accept = () => new Promise((resolve) => asked.push(resolve));
  const { peers } = receive(hostRoom(board, me, room, { accept }));
  await clock.pass(100);
  for (const call of await ghosts(room, new Array(50).fill(you))) board.inject(room.id, call);
  const joining = joinRoom(board, you, { id: room.id, door: room.door.key });
  await clock.until(() => board.of(CALL).length === 51);
  await clock.pass(1_000);
  assert.equal(asked.length, 1);
  asked[0](true);
  assert((await clock.outcome(joining)).value, "and the answer counts for its last call");
  await clock.until(() => peers.length === 1);
  assert.equal(board.of(ANSWER).length, 1);
});

test("callers whom nobody takes are not collected without end", async () => {
  const room = await createRoom();
  const callers = hostRoom(board, me, room);
  const first = callers.next();
  for (const wave of [await crowd(70), await crowd(60)]) {
    const joined = wave.map((person) => joinRoom(board, person, { id: room.id, door: room.door.key }));
    for (const joining of joined) joining.catch(() => undefined);
    await clock.pass(10_000);
  }
  assert((await clock.outcome(first)).value);
  await clock.pass(80_000);
  assert.equal(FakeConnection.all.size, 2 * 101, "the first one was taken, and a hundred wait");
  await callers.return();
  await clock.until(() => FakeConnection.all.size === 2);
});

test("the host hears of it when a caller cannot be looked up", async () => {
  const room = await createRoom();
  const failures = [];
  const accept = async () => {
    throw new Error("the ledger does not answer");
  };
  const { peers } = receive(hostRoom(board, me, room, { accept, onfail: (error) => failures.push(error.message) }));
  assert.equal((await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }))).error.reason, "silent");
  assert.deepEqual([failures, peers.length, board.of(ANSWER).length], [["the ledger does not answer"], 0, 0]);
});

test("a caller can give up at any time, and then nothing is left", async () => {
  const room = await createRoom();
  receive(hostRoom(board, me, room, { accept: () => false }));
  await clock.pass(100);
  const listeners = board.listeners;
  for (const wait of [0, 5, 50, 400, 5_000]) {
    const over = new AbortController();
    const joining = joinRoom(board, you, { id: room.id, door: room.door.key }, { signal: over.signal });
    joining.catch(() => undefined);
    await clock.pass(wait);
    over.abort();
    const { error } = await clock.outcome(joining);
    assert.equal(error.name, "AbortError");
    assert.equal(whyNot(error), "The connection was cancelled.");
    assert.equal(FakeConnection.all.size, 0);
    assert.equal(board.listeners, listeners);
  }
  const over = AbortSignal.abort();
  assert.equal((await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }, { signal: over }))).error.name, "AbortError");
});

test("a host can stop at any time. Connections that were handed out stay", async () => {
  const room = await createRoom();
  const over = new AbortController();
  const { peers, over: end } = receive(hostRoom(board, me, room, { signal: over.signal }));
  const { value } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  await clock.until(() => peers.length > 0);
  over.abort();
  assert.deepEqual(await clock.outcome(end), { value: undefined });
  assert.equal(board.listeners, 0);
  await assertConnected(value.port, peers[0].port);
});

test("a host that has stopped pays for no more posts", async () => {
  const stops = {
    "while it reads the call": (over) => board.listen(({ data }) => data[0] === CALL && over.abort()),
    "while it makes the answer"(over) {
      globalThis.RTCPeerConnection = class extends FakeConnection {
        async setRemoteDescription(description) {
          await super.setRemoteDescription(description);
          over.abort();
        }
      };
    },
  };
  for (const [when, stop] of Object.entries(stops)) {
    const room = await createRoom();
    const over = new AbortController();
    receive(hostRoom(board, me, room, { signal: over.signal }));
    await clock.pass(100);
    stop(over);
    const { error } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
    assert.equal(error.reason, "silent");
    assert(over.signal.aborted);
    assert.deepEqual([board.of(ANSWER).length, FakeConnection.all.size], [0, 0], when);
  }
});

test("a host that stops while a connection opens leaves nothing behind", async () => {
  const taken = [];
  for (let steps = 0; steps < 12; steps++) {
    const room = await createRoom();
    const over = new AbortController();
    const { peers } = receive(hostRoom(board, me, room, { signal: over.signal }));
    const joining = joinRoom(board, you, { id: room.id, door: room.door.key });
    joining.catch(() => undefined);
    const ends = await clock.until(() => FakeConnection.all.size === 2 && [...FakeConnection.all]);
    // The caller's proof is the last thing that the host waits for. It stops some steps after that.
    const { channel } = ends[1];
    const { onmessage } = channel;
    channel.onmessage = async (event) => {
      onmessage(event);
      for (let i = 0; i < steps; i++) await undefined;
      over.abort();
    };
    await clock.until(() => over.signal.aborted);
    await clock.outcome(joining);
    await clock.pass(1_000);
    assert.equal(FakeConnection.all.size, 2 * peers.length, `after ${steps} steps`);
    taken.push(peers.length);
    for (const { port } of peers) port.close();
    await clock.until(() => FakeConnection.all.size === 0);
  }
  assert.deepEqual([taken[0], taken.at(-1)], [0, 1], "these steps lead from before the end of the meeting to after it");
});

test("leaving the loop is enough to stop", async () => {
  const room = await createRoom();
  const one = (async () => {
    for await (const { port } of hostRoom(board, me, room)) return port;
  })();
  const { value } = await clock.outcome(joinRoom(board, you, { id: room.id, door: room.door.key }));
  const { value: port } = await clock.outcome(one);
  assert.equal(board.listeners, 0);
  await assertConnected(value.port, port);
});

test("it is said plainly why there is no connection", async () => {
  const room = await createRoom();
  const invite = { id: room.id, door: room.door.key };
  const failures = [];
  const failure = async () => (await clock.outcome(joinRoom(board, await newPerson(), invite))).error;
  assert.equal((await failure()).reason, "silent");

  board.problem = new Error("no money");
  const error = await failure();
  assert.equal(error.reason, "post");
  assert.equal(error.cause.message, "no money");
  board.problem = null;

  // Knocking leads nowhere from now on.
  class Unlucky extends FakeConnection {
    addIceCandidate = async () => undefined;
  }
  globalThis.RTCPeerConnection = Unlucky;
  receive(hostRoom(board, me, room, { onfail: (error) => failures.push(error.reason) }));
  await clock.pass(100);
  for (const [own, other, reason] of [
    ["open", "open", "apart"],
    ["hidden", "open", "hidden"],
    ["open", "hidden", "other hidden"],
    ["closed", "hidden", "closed"],
    ["open", "closed", "other closed"],
  ]) {
    [FakeConnection.network, FakeConnection.hostNetwork] = [own, other];
    assert.equal((await failure()).reason, reason);
  }
  await clock.pass(30_000);
  assert.deepEqual(failures, ["apart", "other hidden", "hidden", "hidden", "closed"]);

  delete globalThis.RTCPeerConnection;
  assert.equal((await failure()).reason, "browser");
  assert.equal((await clock.outcome(hostRoom(board, me, room).next())).error.reason, "browser");
  assert.equal(whyNot(new Error("?")), "Something went wrong while connecting. Please try again.");
});

test("an announcement is renewed before it runs out, with what is true by then", async () => {
  let memory = 1_000;
  const over = new AbortController();
  const { over: end } = receive(announce(board, me, () => ({ ...offer, memory: memory++ }), { signal: over.signal }));
  const seen = look();
  await clock.until(() => seen.devices.length === 1);
  for (let minute = 0; minute < 15; minute++) {
    await clock.pass(60_000);
    assert.equal(seen.devices.length, 1);
  }
  assert(seen.devices[0].offer.memory >= 1_010);
  assert(board.of(HERE).length <= 5, "and that takes few posts");
  over.abort();
  assert.deepEqual(await clock.outcome(end), { value: undefined });
  await clock.until(() => seen.devices.length === 0);
});

test("a device that vanishes without a word is forgotten soon", async () => {
  await announced();
  const seen = look();
  await clock.until(() => seen.devices.length === 1);
  // Nothing on its page runs any more.
  board.problem = new Error("the page is closed");
  await clock.pass(140_000);
  assert.equal(seen.devices.length, 1);
  await clock.pass(15_000);
  assert.deepEqual(seen.devices, []);
});

test("a device that gets busy leaves the lobby at once, and comes back when it has room again", async () => {
  let memory = 0;
  const callers = announce(board, me, () => ({ ...offer, memory }));
  receive(callers);
  const seen = look();
  await clock.pass(5_000);
  assert.equal(board.of(HERE).length, 0, "it says nothing as long as it has nothing to offer");
  for (const [now, posts, listed] of [
    [900, 1, [900]],
    [0, 2, []],
    [0, 2, []],
    [300, 3, [300]],
    [310, 3, [300]],
    [900, 4, [900]],
    [90, 5, [90]],
  ]) {
    memory = now;
    callers.renew();
    await clock.pass(2_000);
    assert.equal(board.of(HERE).length, posts, `${now} MB`);
    assert.deepEqual(seen.devices.map(({ offer }) => offer.memory), listed);
  }
});

test("a device that is closed says goodbye with a note that it signed before", async () => {
  const prepared = [];
  board.prepare = async (to, data, until) => {
    prepared.push(until);
    return () => board.inject(to, data);
  };
  await announced();
  const seen = look();
  await clock.until(() => seen.devices.length === 1 && prepared.length === 1);
  assert.equal(prepared[0], seen.devices[0].until, "it is worth nothing after the announcement");
  const [first] = board.of(HERE);

  page.dispatchEvent(new Event("pagehide"));
  await clock.until(() => seen.devices.length === 0);
  board.inject(EVERYONE, first.data);
  await clock.pass(1_000);
  assert.deepEqual(seen.devices, [], "a copy of what it said before does not bring it back");

  // The browser kept the page, and somebody goes back to it.
  page.dispatchEvent(new Event("pageshow"));
  await clock.until(() => seen.devices.length === 1);
});

test("a page that is closed while its announcement is on the way is not in the lobby after that", async () => {
  const seen = look();
  const late = board.say.bind(board);
  board.say = async (...post) => {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return late(...post);
  };
  board.prepare = async (to, data) => () => board.inject(to, data);
  receive(announce(board, me, () => offer));
  await clock.pass(2_000);
  assert.equal(board.of(HERE).length, 0);
  page.dispatchEvent(new Event("pagehide"));
  await clock.until(() => board.of(HERE).length === 2);
  await clock.pass(3_000);
  assert.deepEqual([seen.devices, seen.times > 0], [[], true]);

  // Somebody goes back to the page at once, and everybody believes that it is there again.
  page.dispatchEvent(new Event("pageshow"));
  await clock.until(() => seen.devices.length === 1, 7_000);
});

test("a goodbye that is older than the last announcement is not said", async () => {
  let [memory, goodbyes] = [900, 0];
  board.prepare = async (to, data) => () => (goodbyes++, board.inject(to, data));
  const callers = announce(board, me, () => ({ ...offer, memory }));
  receive(callers);
  const seen = look();
  await clock.until(() => seen.devices.length === 1);
  memory = 0;
  callers.renew();
  await clock.until(() => seen.devices.length === 0);
  page.dispatchEvent(new Event("pagehide"));
  assert.equal(goodbyes, 0, "everybody knows already that it has no room");
  memory = 900;
  page.dispatchEvent(new Event("pageshow"));
  await clock.until(() => seen.devices.length === 1);
});

test("a phone is only in the lobby while its page can be seen", async () => {
  board.prepare = async (to, data) => () => board.inject(to, data);
  globalThis.document = Object.assign(new EventTarget(), { hidden: false });
  const turn = (hidden) => {
    document.hidden = hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  };
  try {
    await announced(me, { sleepsWhenHidden: true });
    await announced(you);
    const seen = look();
    await clock.until(() => seen.devices.length === 2);
    turn(true);
    await clock.until(() => seen.devices.length === 1);
    await clock.pass(200_000);
    assert.deepEqual(seen.devices.map(({ key }) => hex(key)), [hex(you.key)]);
    turn(false);
    await clock.until(() => seen.devices.length === 2);
  } finally {
    delete globalThis.document;
  }
});

test("only devices that were found to be real get into the list, and nobody asks twice", async () => {
  const people = await crowd(450);
  const real = new Set(people.filter((_, i) => i % 3 === 0).map(({ key }) => hex(key)));
  const asked = [];
  let problem = new Error("the ledger does not answer");
  const admit = async (keys) => {
    if (problem) throw problem;
    asked.push(keys.map(hex));
    await new Promise((resolve) => setTimeout(resolve, 300));
    return keys.map((key) => real.has(hex(key)));
  };
  let devices = [];
  watch(board, (list) => (devices = list), { admit });
  const door = (await newKeyPair()).key;
  const announceAll = (until) =>
    Promise.all(people.map(async (person) => board.inject(EVERYONE, await writeAnnouncement(person, { offer, until, door }))));
  const now = Math.floor(board.now());
  await announceAll(now + 100);
  await clock.pass(2_000);
  assert.deepEqual(devices, []);
  problem = null;
  await clock.until(() => devices.length === real.size, 20_000);
  assert(devices.every(({ key }) => real.has(hex(key))));
  assert(asked.every((keys) => keys.length <= 200));
  assert.equal(asked.flat().length, 450);

  // Whoever is in the list already is not asked about again.
  asked.length = 0;
  await announceAll(now + 140);
  await clock.pass(3_000);
  assert.equal(asked.flat().length, 450 - real.size);
  assert(devices.every(({ until }) => until === now + 140));
});

test("devices that do not exist cannot push real ones out of the list", async () => {
  const { device } = await announced();
  const admit = async (keys) => keys.map((key) => hex(key) === hex(device.key));
  let devices = [];
  watch(board, (list) => (devices = list), { admit });
  await clock.until(() => devices.length === 1);
  const door = (await newKeyPair()).key;
  const until = Math.floor(board.now()) + 140;
  for (const fake of await crowd(2_500)) board.inject(EVERYONE, await writeAnnouncement(fake, { offer, until, door }));
  await clock.pass(5_000);
  assert.deepEqual(devices.map(({ key }) => hex(key)), [hex(device.key)]);
});

test("a device is told when it cannot announce itself", async () => {
  board.problem = new Error("no money");
  assert.equal((await clock.outcome(receive(announce(board, me, () => offer)).over)).error.reason, "post");
  board.problem = null;
  FakeConnection.network = "closed";
  assert.equal((await clock.outcome(receive(announce(board, me, () => offer)).over)).error.reason, "closed");
  FakeConnection.network = "hidden";
  assert.equal((await clock.outcome(receive(announce(board, me, () => offer)).over)).error.reason, "hidden");
  assert.equal(board.of(HERE).length, 0);
});

test("a device tries again when a renewal fails, as long as it still counts", async () => {
  const { over } = await announced();
  board.problem = new Error("busy");
  await clock.pass(120_000);
  board.problem = null;
  await clock.pass(20_000);
  assert.equal(board.of(HERE).length, 2);
  board.problem = new Error("no money");
  assert.equal((await clock.outcome(over, 400_000)).error.reason, "post");
  assert.equal(board.listeners, 1, "only the one who watches still listens");
});

test("no post is ever longer than a board has to take", async () => {
  const model = new Uint8Array(32);
  const holds = Array.from({ length: 9 }, () => ({ model, sections: [0, 2_039] }));
  const device = { offer: { ...offer, holds }, until: 1, door: model };
  assert((await writeAnnouncement(me, device)).length <= LONGEST_POST);
  const address = { from: "inside", host: "2001:db8::7", port: 65_535 };
  const [name, password] = ["n".repeat(255), "p".repeat(255)];
  const longest = pack({ ...somewhere, name, password, addresses: new Array(10).fill(address) });
  assert(unpack(longest));
  assert(1 + 32 + 12 + 32 + 64 + 2 + longest.length + 1 + name.length + longest.length + 16 <= LONGEST_POST);
});
