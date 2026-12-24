// The code that has everything ready for the first phone that scans it.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, test } from "node:test";
import { LedgerBoard } from "../src/swarm/chain/board.ts";
import { Codes } from "../src/swarm/codes.ts";
import { fillGift, takeGift } from "../src/swarm/gift.ts";
import { createRoom, hostRoom, inviteLink, joinRoom, readInvite } from "../src/swarm/link/room.ts";
import { hex } from "../src/swarm/protocol.ts";
import { STAKE } from "../src/swarm/stakes.ts";
import { network, open, skip, until } from "./swarm-ledger.mjs";
import { Clock, FakeConnection, HostileBoard, newPerson, page } from "./swarm-link-fakes.mjs";

const BASE = "https://example.org/swarm/";
const [CALL, ANSWER] = [2, 3];

describe("the code", () => {
  /** What everybody has, by the seeds of their accounts. */
  let purses, clock, board, problem;
  const chain = {
    network: { friendbot: "https://example.org/friendbot" },
    as: (...seeds) => {
      const [owner, courier] = seeds.map(hex);
      return {
        async openCourier() {
          if (problem) throw problem;
          purses.set(courier, 0n);
        },
        stock: async (units, more) => void purses.set(owner, more),
        isStocked: async (units) => purses.has(courier) && (purses.get(owner) ?? 0n) >= units,
      };
    },
  };
  beforeEach(() => {
    [purses, clock, board, problem] = [new Map(), new Clock(), new HostileBoard(100), null];
    globalThis.RTCPeerConnection = FakeConnection;
    Object.assign(FakeConnection, { network: "open", hostNetwork: "open", home: "203.0.113.7", isLocal: true });
  });
  afterEach(() => {
    page.dispatchEvent(new Event("pagehide"));
    for (const connection of FakeConnection.all) connection.close();
    clock.stop();
  });

  /** Somebody whose page has a code, and everybody who gets in with it. */
  async function openRoom(where = chain) {
    const [me, room] = [await newPerson(), await createRoom()];
    const [said, peers] = [[], []];
    const codes = new Codes(where, room, BASE, (code) => said.push(code));
    const callers = hostRoom(board, me, room, { takeShown: (name) => codes.take(name) });
    const listening = (async () => {
      for await (const peer of callers) peers.push(peer);
    })();
    // Without WebRTC it ends at once.
    listening.catch(() => undefined);
    return { room, link: inviteLink(room, BASE), said, codes, peers };
  }
  /** The page shows its code, and this is the text of it. */
  async function look({ codes, said }) {
    codes.show(true);
    return clock.until(() => said.at(-1));
  }
  const scan = async (code) => {
    const me = await newPerson();
    const { value, error } = await clock.outcome(joinRoom(board, me, await readInvite(code)));
    assert.equal(error, undefined);
    return { me, port: value.port };
  };
  const kinds = () => board.posts.map(({ data }) => data[0]);
  const giftIn = async (code) => (await readInvite(code)).ticket.gift;

  test("says what the link does until the page shows it, and then also has a way in and a stake", async () => {
    const own = await openRoom();
    assert.deepEqual(own.said, [own.link]);
    const code = await look(own);
    assert.deepEqual(own.said, [own.link, null, code]);
    assert(code.startsWith(`${own.link}.`));
    await clock.until(() => purses.size === 2);
    assert.deepEqual([...purses.values()].sort(), [0n, STAKE], "one stake, and nothing more");
    const gift = await takeGift(chain, await giftIn(code));
    assert(await gift.isStocked(STAKE));

    await scan(code);
    assert.deepEqual(kinds(), [CALL], "one post is enough");
    await clock.until(() => own.peers.length === 1);
  });

  test("makes place for the next one after its use, and still lets others in", async () => {
    const own = await openRoom();
    const first = await look(own);
    await scan(first);
    const second = await clock.until(() => own.said.at(-1) !== first && own.said.at(-1));
    assert.deepEqual(own.said, [own.link, null, first, second], "there is always one to see");
    assert.notDeepEqual(await giftIn(first), await giftIn(second));

    // From a photograph.
    await scan(first);
    assert.deepEqual(kinds(), [CALL, CALL, ANSWER]);
    assert.equal(own.said.at(-1), second, "that did not cost the next one anything");
    await scan(second);
    assert.deepEqual(kinds(), [CALL, CALL, ANSWER, CALL]);
    await clock.until(() => own.peers.length === 3);
  });

  test("works for a while after it was hidden, and is the same when it is back soon", async () => {
    const own = await openRoom();
    const first = await look(own);
    own.codes.show(false);
    await clock.pass(60_000);
    assert.equal(await look(own), first);
    own.codes.show(false);
    await clock.pass(60_000);
    await scan(first);
    assert.deepEqual(kinds(), [CALL], "a minute later it is as quick as before");
    assert.equal(own.said.at(-1), first, "nobody sees a new one");
    const second = await look(own);
    assert.deepEqual(own.said.slice(-3), [first, null, second]);
  });

  test("lets go of its connection when it was hidden for long, and keeps a gift that nobody took", async () => {
    const own = await openRoom();
    const first = await look(own);
    assert.equal(FakeConnection.all.size, 1);
    own.codes.show(false);
    await clock.pass(130_000);
    assert.equal(FakeConnection.all.size, 0);
    // Whoever finds it now is let in like everybody with the link.
    await scan(first);
    assert.deepEqual(kinds(), [CALL, ANSWER]);
    const second = await look(own);
    assert.notEqual(second, first);
    assert.deepEqual(await giftIn(second), await giftIn(first));
    assert.equal(purses.size, 2);
  });

  test("has nothing to give where money is real, or if this browser cannot connect", async () => {
    const expensive = { ...chain, network: { friendbot: "" } };
    const real = await openRoom(expensive);
    real.codes.show(true);
    await clock.pass(1_000);
    assert.deepEqual([real.said, purses.size], [[real.link], 0]);
    const secret = randomBytes(16);
    await fillGift(chain, secret);
    assert(await takeGift(chain, secret));
    assert.equal(await takeGift(expensive, secret), null, "whatever a link says");

    delete globalThis.RTCPeerConnection;
    const own = await openRoom();
    assert.equal(await look(own), own.link);
  });

  test("brings a new gift if there was no money for the last one", async () => {
    problem = new Error("Too many people ask for money.");
    const own = await openRoom();
    const first = await look(own);
    assert.equal(await takeGift(chain, await giftIn(first)), null);
    problem = null;
    await scan(first);
    const second = await clock.until(() => own.said.at(-1) !== first && own.said.at(-1));
    await clock.until(() => purses.size > 1);
    assert(await takeGift(chain, await giftIn(second)));
  });
});

describe("the gift, on the ledger", { skip, concurrency: true }, () => {
  const newDevice = async () => (await newPerson()).key;
  const fundsOf = async (chain, device) => (await chain.device(device)).funds;

  test("holds one stake and the price of a call, for whoever is first", async () => {
    const [{ chain: host }, { chain: phone, events }] = await Promise.all([open(), open()]);
    const [secret, other, device] = [randomBytes(16), randomBytes(16), await newDevice()];
    assert.equal(await takeGift(phone, secret), null, "it is not there yet");
    await fillGift(host, secret);
    const gift = await takeGift(phone, secret);
    assert.equal(await gift.isStocked(STAKE + 1n), false);

    // Both at once, because they are two accounts, and everything is heard as if the phone had sent it.
    const note = randomBytes(40);
    const board = new LedgerBoard(phone, gift);
    const [stake] = await Promise.all([gift.stake([{ device, amount: STAKE }]), board.say(device, note)]);
    assert.equal(await fundsOf(phone, device), STAKE);
    await until("the note", () => events.some(({ name, data }) => name === "said" && hex(data) === hex(note)));
    assert(stake.ledger > 0);
    assert.equal(await takeGift(phone, secret), null, "nobody gets it twice");
    assert.equal(await takeGift(phone, other), null);
  });

  test("goes to one of two phones that take it at the same moment, and the other one hears that soon", async () => {
    const [{ chain: host }, ...phones] = await Promise.all([open(), open(), open()]);
    const secret = randomBytes(16);
    await fillGift(host, secret);
    const ends = await Promise.all(
      phones.map(async ({ chain }) => {
        const device = await newDevice();
        const gift = await takeGift(chain, secret);
        assert(gift, "both see it");
        const start = performance.now();
        const why = await gift.stake([{ device, amount: STAKE }]).then(() => null, (error) => error);
        // What a page does then: it pays itself.
        if (why) await chain.stock(STAKE).then(() => chain.stake([{ device, amount: STAKE }]));
        return { name: why?.name, seconds: (performance.now() - start) / 1_000, funds: await fundsOf(chain, device) };
      }),
    );
    assert.deepEqual(ends.map(({ name }) => name).sort(), ["Refusal", undefined], JSON.stringify(ends.map(String)));
    assert.deepEqual(ends.map(({ funds }) => funds), [STAKE, STAKE]);
  });

  test("is made of nothing but its secret", async () => {
    const seen = [];
    const chain = { network, as: (...seeds) => (seen.push(seeds.map(hex)), { isStocked: async () => true }) };
    const secret = Uint8Array.from({ length: 16 }, (_, i) => i);
    await takeGift(chain, secret);
    await takeGift(chain, secret);
    await takeGift(chain, secret.map((byte) => byte ^ 1));
    assert.deepEqual(seen[0], seen[1]);
    assert.equal(new Set(seen.flat()).size, 4, "every account has a key of its own");
  });
});
