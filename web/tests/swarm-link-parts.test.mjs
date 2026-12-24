// The parts that need no other device: descriptions, private notes, the list of the lobby, links and QR codes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { join } from "../src/swarm/engine.ts";
import { readAnnouncement, writeAnnouncement } from "../src/swarm/link/announcement.ts";
import { EVERYONE, LONGEST_POST, MemoryBoard, TabBoard } from "../src/swarm/link/board.ts";
import { bridge } from "../src/swarm/link/bridge.ts";
import { areNear, pack, read, unpack, write, writeAddresses } from "../src/swarm/link/describe.ts";
import { watch } from "../src/swarm/link/lobby.ts";
import { qrCode, squareOf } from "../src/swarm/link/qr.ts";
import { createRoom, inviteLink, readInvite } from "../src/swarm/link/room.ts";
import { addressOf, isSigned, newKeyPair, seal, secretsOf, unseal } from "../src/swarm/link/secrets.ts";
import { whyNot } from "../src/swarm/link/why.ts";
import { LocalPort } from "../src/swarm/port.ts";
import { hex } from "../src/swarm/protocol.ts";
import { Clock, HostileBoard, newPerson } from "./swarm-link-fakes.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const noise = (length) => crypto.getRandomValues(new Uint8Array(length));

const PRINT = "50:38:B0:42:33:E4:D3:F2:E6:90:CE:7C:F9:43:36:4C:8B:02:32:AB:B4:48:E2:B8:E1:57:EE:5E:A0:3A:2E:AE";
const NAME = "1f4712db-ea17-4bcf-a596-105139dfd869.local";
/** What Chromium 160, Firefox 162 and WebKit 27.2 said about themselves, with other addresses. */
const chromium = `v=0
o=- 7455681398870676235 2 IN IP4 127.0.0.1
s=-
t=0 0
a=group:BUNDLE 0
a=extmap-allow-mixed
a=msid-semantic: WMS
m=application 62519 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 203.0.113.7
a=candidate:3711115324 1 udp 2113937151 ${NAME} 62519 typ host generation 0 network-cost 999
a=candidate:512479869 1 udp 1677729535 203.0.113.7 62519 typ srflx raddr 0.0.0.0 rport 0 generation 0 network-cost 999
a=ice-ufrag:RZ7o
a=ice-pwd:E32D3iPO+nwltJN5bMPcUMo9
a=ice-options:trickle
a=fingerprint:sha-256 ${PRINT}
a=setup:actpass
a=mid:0
a=sctp-port:5000
a=max-message-size:262144
`;
const firefox = `v=0
o=mozilla...THIS_IS_SDPARTA-99.0 2802050093369760904 0 IN IP4 0.0.0.0
s=-
t=0 0
a=sendrecv
a=fingerprint:sha-256 ${PRINT}
a=group:BUNDLE 0
a=ice-options:trickle
a=msid-semantic:WMS *
m=application 58176 UDP/DTLS/SCTP webrtc-datachannel
c=IN IP4 203.0.113.7
a=candidate:0 1 UDP 2122252543 ${NAME} 58176 typ host
a=candidate:2 1 TCP 2105524479 ${NAME} 9 typ host tcptype active
a=candidate:1 1 UDP 1686052863 203.0.113.7 58176 typ srflx raddr 0.0.0.0 rport 0
a=sendrecv
a=end-of-candidates
a=ice-pwd:0dcd0f4e5d817e77253a26e00750f800
a=ice-ufrag:fa34939a
a=mid:0
a=setup:actpass
a=sctp-port:5000
a=max-message-size:1073741823
`;
const webkit = chromium.replace("RZ7o", "IRW6").replace("E32D3iPO+nwltJN5bMPcUMo9", "AOTue7KK4x6RWUBZbOKtglhL");
const windows = (sdp) => sdp.replaceAll("\n", "\r\n");
/** Chromium's description with other addresses. */
const withPlaces = (...places) =>
  windows(chromium.replace(/(a=candidate.*\n)+/, places.map((place) => `a=candidate:1 1 udp ${place}\n`).join("")));

test("the descriptions of all browsers survive in about a hundred bytes", () => {
  const passwords = { chromium: "E32D3iPO+nwltJN5bMPcUMo9", firefox: "0dcd0f4e5d817e77253a26e00750f800", webkit: "AOTue7KK4x6RWUBZbOKtglhL" };
  for (const [browser, sdp] of Object.entries({ chromium, firefox, webkit }).map(([name, sdp]) => [name, windows(sdp)])) {
    const description = read(sdp);
    const port = browser === "firefox" ? 58176 : 62519;
    assert.deepEqual(description.addresses, [
      { from: "inside", host: NAME, port },
      { from: "outside", host: "203.0.113.7", port },
    ]);
    assert.equal(description.password, passwords[browser]);
    assert.equal(description.network, "open");
    const packed = pack(description);
    assert.equal(packed.length, browser === "firefox" ? 101 : 89);
    assert.deepEqual(unpack(packed), description);

    const text = write(unpack(packed), true);
    assert.match(text, new RegExp(`^a=fingerprint:sha-256 ${PRINT}\r$`, "m"));
    assert.match(text, /^a=setup:active\r$/m);
    assert.match(write(description, false), /^a=setup:passive\r$/m);
    assert.deepEqual(read(text), { ...description, addresses: [], network: "closed" });
    const lines = writeAddresses(description).map(({ candidate }) => `a=${candidate}\r\n`);
    assert.deepEqual(read(text + lines.join("")), description);
  }
});

test("addresses of every kind survive", () => {
  const hosts = ["192.168.1.20", "2001:db8::1", "2001:db8:0:0:1:0:0:1", "::1", "fe80::1", "1:2:3:4:5:6:7:8", NAME];
  const places = hosts.map((host, i) => `${100 - i} ${host} ${i + 1} typ host`);
  const { addresses } = unpack(pack(read(withPlaces(...places))));
  const long = (host) => new URL(`http://[${host}]`).hostname;
  assert.deepEqual(addresses.map(({ port }) => port), [1, 2, 3, 4, 5, 6, 7]);
  addresses.forEach(({ host }, i) => {
    if (hosts[i].includes(":")) assert.equal(long(host), long(hosts[i]));
    else assert.equal(host, hosts[i]);
  });
  // What nobody can pack is left out, and so is what does not fit.
  const odd = ["9 example.org 5 typ host", "9 1.2.3 5 typ host", "9 fe80::1%en0 5 typ host", "9 203.0.113.1 5 typ relay"];
  assert.deepEqual(read(withPlaces(...odd)).addresses, []);
  const many = Array.from({ length: 30 }, (_, i) => `${i} 10.0.0.${i} 5 typ host`);
  assert.deepEqual(read(withPlaces(...many)).addresses.map(({ host }) => host), Array.from({ length: 10 }, (_, i) => `10.0.0.${29 - i}`));
});

test("networks are told apart by how others see the device", () => {
  const outside = (host, port, from = "0.0.0.0 rport 0") => `9 ${host} ${port} typ srflx raddr ${from}`;
  const inside = (host) => `9 ${host} 5000 typ host`;
  const networkOf = (...places) => read(withPlaces(...places)).network;
  assert.equal(networkOf(inside(NAME), outside("203.0.113.7", 5000)), "open");
  assert.equal(networkOf(inside(NAME), outside("203.0.113.7", 5000), outside("203.0.113.7", 5001)), "hidden");
  assert.equal(networkOf(inside(NAME), outside("203.0.113.7", 5000), outside("203.0.113.8", 5000)), "hidden");
  assert.equal(networkOf(outside("203.0.113.7", 1, "10.0.0.1 rport 1"), outside("203.0.113.7", 2, "10.0.0.2 rport 1")), "open");
  assert.equal(networkOf(outside("203.0.113.7", 1), outside("203.0.113.7", 2), outside("2001:db8::7", 3)), "open");
  assert.equal(networkOf(), "closed");
  for (const host of [NAME, "10.1.2.3", "192.168.1.2", "172.16.0.1", "172.31.0.1", "100.64.0.1", "169.254.1.1", "fd00::1", "fe80::1"]) {
    assert.equal(networkOf(inside(host)), "closed", host);
  }
  for (const host of ["203.0.113.7", "172.32.0.1", "100.128.0.1", "2001:db8::7", "11.0.0.1"]) {
    assert.equal(networkOf(inside(host)), "open", host);
  }
});

test("devices are near each other if the outside sees them at the same place", () => {
  const at = (...hosts) => ({ addresses: hosts.map((host) => ({ from: "outside", host, port: 1 })) });
  const inside = (...hosts) => ({ addresses: hosts.map((host) => ({ from: "inside", host, port: 1 })) });
  const near = [
    [at("203.0.113.7"), at("198.51.100.1", "203.0.113.7")],
    [at("2001:db8:0:7::1"), at("2001:db8:0:7:abcd:ef01:2345:6789")],
    // Some browsers know their address outside without asking anybody.
    [at("2001:db8:0:7::1"), inside("2001:db8:0:7:abcd:ef01:2345:6789")],
  ];
  const apart = [
    [at("203.0.113.7"), at("203.0.113.8")],
    [at("2001:db8:0:7::1"), at("2001:db8:0:8::1")],
    // Many homes have the same addresses inside.
    [inside("192.168.1.2"), inside("192.168.1.2")],
    [inside("1f4712db-ea17-4bcf-a596-105139dfd8bf.local"), inside()],
  ];
  for (const pair of near) assert(areNear(...pair) && areNear(...pair.reverse()));
  for (const pair of apart) assert(!areNear(...pair));
});

test("nobody can smuggle lines into a description, or break it", () => {
  const good = read(windows(chromium));
  for (const wrong of [
    { name: "abcd\r\na=candidate:1 1 udp 1 203.0.113.9 9 typ host" },
    { name: "abc" },
    { name: "abcd " },
    { password: "0123456789012345678901\r" },
    { password: "tooshort" },
    { fingerprint: new Uint8Array(31) },
    { addresses: Array(11).fill(good.addresses[1]) },
    { addresses: [{ from: "outside", host: "203.0.113.7", port: 0 }] },
  ]) {
    assert.equal(unpack(pack({ ...good, ...wrong })), null, JSON.stringify(wrong));
  }
  const packed = pack(good);
  for (let length = 0; length < packed.length; length++) {
    const short = unpack(packed.slice(0, length));
    assert(short === null || short.addresses.length < 2);
  }
  assert.equal(unpack(join(packed, Uint8Array.of(0))), null);
  for (let i = 0; i < 20_000; i++) {
    const spoiled = i % 2 ? noise(i % 300) : packed.slice();
    if (!(i % 2)) spoiled[i % packed.length] ^= 1 << (i % 8);
    const description = unpack(spoiled);
    if (!description) continue;
    const text = write(description, true);
    assert.equal(text.split("\r\n").length, 16);
    assert.deepEqual(pack(description), spoiled);
  }
});

test("a browser that describes itself in another way is refused with a clear word", () => {
  for (const [part, other] of [["sha-256", "sha-1"], ["a=mid:0", "a=mid:data"], ["a=sctp-port:5000\n", ""], ["RZ7o", "R!7o"]]) {
    assert.throws(() => read(windows(chromium.replace(part, other))), { reason: "browser" });
  }
});

test("only the two sides of a meeting can read its notes", async () => {
  const [door, caller, other] = [await newKeyPair(), await newKeyPair(), await newKeyPair()];
  const inside = await secretsOf(door, caller.key, door.key, caller.key);
  const outside = await secretsOf(caller, door.key, door.key, caller.key);
  const note = Uint8Array.of(1, 2, 3);
  assert.deepEqual(await unseal(inside.call, await seal(outside.call, note)), note);
  assert.deepEqual(await unseal(outside.answer, await seal(inside.answer, note)), note);
  assert.deepEqual([inside.callerProof, inside.hostProof], [outside.callerProof, outside.hostProof]);
  assert.notDeepEqual(inside.callerProof, inside.hostProof);

  const sealed = await seal(outside.call, note);
  assert.notDeepEqual(await seal(outside.call, note), sealed, "the same note looks different every time");
  assert.equal(await unseal(inside.answer, sealed), null);
  for (const strange of [
    await secretsOf(other, door.key, door.key, caller.key),
    await secretsOf(other, caller.key, door.key, caller.key),
    await secretsOf(door, caller.key, other.key, caller.key),
    await secretsOf(door, caller.key, door.key, other.key),
  ]) {
    assert.equal(await unseal(strange.call, sealed), null);
    assert.notDeepEqual(strange.callerProof, inside.callerProof);
  }
  for (let i = 0; i < sealed.length; i++) {
    const spoiled = sealed.slice();
    spoiled[i] ^= 1;
    assert.equal(await unseal(inside.call, spoiled), null);
    assert.equal(await unseal(inside.call, sealed.slice(0, i)), null);
  }
  assert.notDeepEqual(await addressOf(door.key), door.key);
});

test("signatures of devices are checked", async () => {
  const [me, other] = [await newPerson(), await newPerson()];
  const signature = await me.sign(Uint8Array.of(1));
  assert.equal(await isSigned(me.key, Uint8Array.of(1), signature), true);
  assert.equal(await isSigned(me.key, Uint8Array.of(2), signature), false);
  assert.equal(await isSigned(other.key, Uint8Array.of(1), signature), false);
  assert.equal(await isSigned(new Uint8Array(3), Uint8Array.of(1), signature), false);
  assert.equal(await isSigned(me.key, Uint8Array.of(1), new Uint8Array()), false);
});

const model = noise(32);
const device = {
  offer: { kind: "laptop", memory: 6_000, speed: 12_345, wants: 7, gpu: true, holds: [{ model, sections: [0, 4, 5, 33] }] },
  until: 1_800_000_000,
  door: noise(32),
};

test("an announcement keeps what a device offers, in few bytes", async () => {
  const me = await newPerson();
  for (const change of [
    {},
    { offer: { kind: "phone", memory: 0, speed: 0, wants: 0, gpu: false, holds: [] } },
    { offer: { kind: "tablet", memory: 4_294_967_295, speed: 1, wants: 4_294_967_295, gpu: false, holds: [{ model, sections: [] }] } },
    { offer: { kind: "computer", memory: 1, speed: 1, wants: 1, gpu: true, holds: [{ model, sections: [2_039] }, { model, sections: [7, 8] }] } },
  ]) {
    const said = await writeAnnouncement(me, { ...device, ...change });
    const { device: heard, isGenuine } = readAnnouncement(said);
    assert.deepEqual(heard, { ...device, ...change, key: me.key });
    assert.equal(await isGenuine(), true);
  }
  assert.equal((await writeAnnouncement(me, device)).length, 184);
  const holding = (holds) => writeAnnouncement(me, { ...device, offer: { ...device.offer, holds } });
  await assert.rejects(holding([{ model, sections: [2_040] }]), RangeError);
  const nine = Array.from({ length: 9 }, (_, i) => ({ model, sections: [i] }));
  assert.deepEqual(readAnnouncement(await holding(nine)).device.offer.holds, nine.slice(0, 8));
});

test("an announcement that was changed is not genuine, and nonsense is no announcement", async () => {
  const said = await writeAnnouncement(await newPerson(), device);
  for (let i = 1; i < said.length; i++) {
    const spoiled = said.slice();
    spoiled[i] ^= 1;
    const found = readAnnouncement(spoiled);
    assert(found === null || !(await found.isGenuine()), `byte ${i}`);
    readAnnouncement(said.slice(0, i));
  }
  for (let i = 0; i < 20_000; i++) readAnnouncement(noise(i % 400));
});

/** The list of the lobby on a board. */
function look(board, t) {
  const over = new AbortController();
  t.after(() => over.abort());
  const seen = { devices: [], times: 0 };
  watch(board, (devices) => (seen.times++, (seen.devices = devices)), { signal: over.signal });
  return { seen, over };
}

/** A lobby with a clock that only moves when the test says so. */
function openLobby(t) {
  const clock = new Clock();
  t.after(() => clock.stop());
  const board = new HostileBoard();
  const now = Math.floor(board.now());
  const say = async (person, until, change = {}, to = EVERYONE) => {
    const said = await writeAnnouncement(person, { ...device, until: now + until, ...change });
    board.inject(to, said);
    return said;
  };
  return { clock, board, say, ...look(board, t) };
}

test("the list keeps the newest announcement of every device that still counts", async (t) => {
  const { clock, board, say, seen, over } = openLobby(t);
  const [me, you] = [await newPerson(), await newPerson()];
  const [old, newest, late] = [1, 2, 3].map((speed) => ({ offer: { ...device.offer, speed } }));
  await say(me, 200, old);
  await say(me, 250, newest);
  await say(me, 220, late);
  await say(you, -1);
  await say(you, 2_000);
  await say(you, 200, {}, noise(32));
  await clock.pass(500);
  assert.deepEqual(seen.devices.map(({ key, offer }) => [hex(key), offer]), [[hex(me.key), newest.offer]]);

  await say(you, 100);
  await clock.pass(500);
  assert.equal(seen.devices.length, 2);
  await clock.pass(100_000);
  assert.deepEqual(seen.devices.map(({ key }) => hex(key)), [hex(me.key)], "it disappears when its time is over");

  const { times } = seen;
  for (const { to, data } of [...board.posts]) board.inject(to, data);
  await clock.pass(500);
  assert.equal(seen.times, times, "old copies change nothing");
  over.abort();
  assert.equal(board.listeners, 0);
  await say(me, 280);
  await clock.pass(500);
  assert.equal(seen.times, times);
});

test("nobody gets into the list with another device's name", async (t) => {
  const { clock, board, say, seen } = openLobby(t);
  const [me, thief] = [await newPerson(), await newPerson()];
  await say({ key: me.key, sign: thief.sign }, 200);
  const said = await say(thief, 200);
  const stolen = said.slice();
  stolen.set(me.key, 1);
  board.inject(EVERYONE, stolen);
  await clock.pass(500);
  assert.deepEqual(seen.devices.map(({ key }) => hex(key)), [hex(thief.key)]);
});

test("a device that starts anew within the same second is found behind its new door", async (t) => {
  const { clock, say, seen } = openLobby(t);
  const me = await newPerson();
  for (const door of [noise(32), device.door]) {
    await say(me, 300, { door });
    await clock.pass(500);
  }
  assert.deepEqual(seen.devices[0].door, device.door);
});

test("thousands of devices that do not exist cannot fill the memory or hide the real ones for good", async (t) => {
  const board = new HostileBoard();
  const until = Math.floor(board.now()) + 300;
  const crowd = await Promise.all(Array.from({ length: 2_500 }, async () => writeAnnouncement(await newPerson(), { ...device, until })));
  for (const said of crowd) board.inject(EVERYONE, said);
  for (let i = 0; i < 5_000; i++) board.inject(EVERYONE, join(Uint8Array.of(1), noise(150)));
  const me = await newPerson();
  board.inject(EVERYONE, await writeAnnouncement(me, { ...device, until }));

  const { seen } = look(board, t);
  const isHere = () => seen.devices.some(({ key }) => hex(key) === hex(me.key));
  const start = performance.now();
  while (!isHere() && performance.now() - start < 5_000) await pause(20);
  assert(isHere(), "whoever comes last is in the list");
  assert.equal(seen.devices.length, 2_000);
});

test("a link carries the invitation behind the #, and nothing else counts as one", async () => {
  const room = await createRoom();
  for (const base of ["https://example.org/swarm", "http://localhost:5173/?a=1#old", "https://example.org"]) {
    const link = inviteLink(room, base);
    assert.equal(link.split("#")[0], base.split("#")[0]);
    assert.equal(new URL(link).hash.length, 44);
    assert.deepEqual(await readInvite(link), { id: room.id, door: room.door.key });
  }
  const link = inviteLink(room, "https://example.org/");
  for (const wrong of ["", "https://example.org/", "https://example.org/#", link.slice(0, -1), `${link}a`, link.replace("#", "?"), "WIFI:S:home;;"]) {
    assert.equal(await readInvite(wrong), null, wrong);
  }
  for (let i = 0; i < 50; i++) {
    const { id, door } = await createRoom();
    assert.deepEqual(await readInvite(inviteLink({ id, door }, "https://example.org/")), { id, door: door.key });
  }
});

test("a code also carries a ticket, without the address at home, and whoever cannot read it has the invitation", async () => {
  const room = await createRoom();
  const gift = crypto.getRandomValues(new Uint8Array(16));
  const local = { from: "inside", host: "1f4712db-ea17-4bcf-a596-105139dfd8bf.local", port: 50_000 };
  const addresses = [
    { from: "inside", host: "2001:db8::7", port: 9 },
    local,
    { from: "outside", host: "203.0.113.7", port: 4_001 },
    { from: "outside", host: "10.0.0.7", port: 4_001 },
  ];
  const shown = { name: "abcd", password: "p".repeat(24), fingerprint: noise(32), network: "open", addresses };
  const code = inviteLink(room, "https://example.org/swarm/", { gift, shown });
  const plain = { id: room.id, door: room.door.key };
  assert.deepEqual(await readInvite(code), { ...plain, ticket: { gift, shown: { ...shown, addresses: [local] } } });
  assert(code.length < 230, `${code.length} letters make a code that a phone reads from a screen`);
  for (const spoiled of [code.slice(0, -1), `${code}A`, code.slice(0, -40), `${code.split(".").slice(0, 2).join(".")}.A`]) {
    assert.deepEqual(await readInvite(spoiled), plain, spoiled);
  }
  assert.equal(await readInvite(`${code}!`), null);
});

/** Codes made by another encoder, python-qrcode 8.3.1. */
const hello = `
  111111100110001111111 100000101100001000001 101110100101101011101 101110100011001011101 101110101100101011101
  100000100000101000001 111111101010101111111 000000000011100000000 101010100101000010010 001011000010001000011
  010100101110100011111 110010000000001000010 011010110010101010000 000000001111010100111 111111100011011100111
  100000100011110110000 101110101011011100011 101110100100001100110 101110101110100010101 100000100100001010010
  111111101110101100011`;
const others = [
  [`https://example.org/#${"a".repeat(43)}`, 5, "be4926e1e2d5550619ff8d92dbbbb030f7900e4f41b58af3bac08da56d834019"],
  ["7".repeat(110), 7, "71b4c29b03d7bbf3ad6f5a61e0533799056994d7b1a7021d51239c8f785316cc"],
  ["ä".repeat(120), 11, "226b367e37fac0de4afb11291321d1b2340c6e2b086f52ef376ae02a36c45f0d"],
  ["~".repeat(2_331), 40, "31de541e424558dcbddaa267fdea73bbc6c96721ba92beb43c727fd46d2edebd"],
];

test("QR codes are the same as those of another encoder", () => {
  const draw = (text) => squareOf(text).map((row) => row.map(Number).join(""));
  assert.deepEqual(draw("hello"), hello.trim().split(/\s+/));
  for (const [text, version, hash] of others) {
    const rows = draw(text);
    assert.equal(rows.length, 17 + 4 * version);
    assert.equal(createHash("sha256").update(rows.join("")).digest("hex"), hash);
  }
  assert.throws(() => qrCode("~".repeat(2_332)), RangeError);
});

test("the path of a QR code draws exactly its dark modules, with a border around them", () => {
  const { path, size } = qrCode("hello");
  const square = squareOf("hello");
  assert.equal(size, square.length + 8);
  const drawn = Array.from({ length: size }, () => new Array(size).fill(false));
  const rest = path.replace(/M(\d+) (\d+)h(\d+)v1h-(\d+)z/g, (_, x, y, width, back) => {
    assert.equal(width, back);
    for (let i = 0; i < width; i++) drawn[y][+x + i] = true;
    return "";
  });
  assert.equal(rest, "");
  drawn.forEach((row, y) => row.forEach((isDark, x) => assert.equal(isDark, square[y - 4]?.[x - 4] ?? false)));
});

test("a board hands out what was missed first, then what is new", async () => {
  const board = new MemoryBoard(20);
  const [a, b] = [noise(5), noise(6)];
  await board.say(EVERYONE, a);
  const seen = [];
  const stop = board.listen((post) => seen.push(post));
  const saying = board.say(EVERYONE, b);
  b.fill(0);
  await saying;
  assert.deepEqual(seen.map(({ data }) => data.length), [5, 6]);
  assert.notDeepEqual(seen[1].data, b, "what is changed afterwards does not count");
  assert(Math.abs(seen[0].at - board.now()) < 2);
  stop();
  await board.say(EVERYONE, a);
  assert.equal(seen.length, 2);
  await assert.rejects(board.say(EVERYONE, new Uint8Array(LONGEST_POST + 1)), RangeError);
  await assert.rejects(board.say(new Uint8Array(31), a), RangeError);
});

test("the tabs of a browser share a board, and a new one learns what it missed once", async (t) => {
  const name = `board ${hex(noise(8))}`;
  const open = () => {
    const board = new TabBoard(name);
    t.after(() => board.close());
    const seen = [];
    board.listen(({ data }) => seen.push(data[0]));
    return { board, seen };
  };
  const [first, second] = [open(), open()];
  await first.board.say(EVERYONE, Uint8Array.of(1));
  await second.board.say(EVERYONE, Uint8Array.of(2));
  const channel = new BroadcastChannel(name);
  t.after(() => channel.close());
  channel.postMessage({ id: "old", post: { to: EVERYONE, data: Uint8Array.of(3), at: Date.now() / 1000 - 301 } });
  await pause(50);
  const third = open();
  await pause(50);
  for (const { seen } of [first, second, third]) assert.deepEqual(seen.sort(), [1, 2]);
});

test("a bridge carries messages both ways, and the end too", async () => {
  for (const isWorkerFirst of [true, false]) {
    // Another port stands in for the connection to the other device.
    const [line, wire] = [new MessageChannel(), new MessageChannel()];
    let isOver = false;
    bridge(new LocalPort(line.port1), wire.port1).then(() => (isOver = true));
    const ends = [new LocalPort(wire.port2), new LocalPort(line.port2)];
    const heard = ends.map((port) => {
      const seen = { messages: [], isOver: false };
      port.listen({ message: (bytes) => seen.messages.push([...bytes]), closed: () => (seen.isOver = true) });
      return seen;
    });
    const [worker, device] = ends;
    worker.send(Uint8Array.of(1, 2));
    worker.send(Uint8Array.of(3));
    device.send(Uint8Array.of(4));
    await pause(20);
    assert.deepEqual(heard.map(({ messages }) => messages), [[[4]], [[1, 2], [3]]]);
    assert(!isOver);
    (isWorkerFirst ? worker : device).close();
    await pause(20);
    assert(heard.every(({ isOver }) => isOver));
    assert(isOver);
  }
});

test("whatever was thrown, there is a sentence for people", () => {
  assert.match(whyNot(undefined), /went wrong/);
  assert.match(whyNot(new DOMException("x", "AbortError")), /cancelled/);
  assert.match(whyNot(new DOMException("x", "TimeoutError")), /too long/);
});
