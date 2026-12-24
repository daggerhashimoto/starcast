// Real connections between real browsers, under the production CSP, through simulated home routers.
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { Internet, engines, findLan, launch, open, servePage } from "./swarm-link-browsers.mjs";

let server, lan, internet, slow, home, strict;
const browsers = {};
before(async () => {
  lan = await findLan();
  if (!lan) return;
  server = await servePage();
  for (const name of engines) browsers[name] = await launch(name);
  internet = new Internet(lan);
  slow = new Internet(lan, { delay: 30, rate: 100 });
  home = await internet.network();
  strict = await internet.network({ isStrict: true });
});
after(async () => {
  await Promise.all(Object.values(browsers).map((browser) => browser.close()));
  internet?.close();
  slow?.close();
  server?.close();
});

/** A test with pages of its own. They are closed afterwards. */
function meet(name, run) {
  test(name, { timeout: 60_000 }, async (t) => {
    if (!lan) return t.skip("This machine has no network.");
    const pages = [];
    const visit = async (engine, network = { stun: home }) => {
      const page = await open(browsers[engine], server.origin, network);
      pages.push(page);
      return page;
    };
    try {
      await run(visit, t);
    } finally {
      await Promise.all(pages.map((page) => page.context().close().catch(() => undefined)));
    }
  });
}

/** Makes a room. Everybody who comes gets a mailbox in `boxes`: "mailbox" on the page, or "farMailbox" in a worker. */
const makeRoom = (page, kind = "mailbox") =>
  page.evaluate(async (kind) => {
    const { board, createRoom, hex, hostRoom, inviteLink, newPerson, [kind]: mailbox } = swarm;
    const [room, me] = [await createRoom(), await newPerson()];
    globalThis.boxes = [];
    globalThis.failures = [];
    void (async () => {
      const onfail = (error) => failures.push(error.reason);
      for await (const { key, port } of hostRoom(board, me, room, { onfail })) boxes.push({ key: hex(key), ...mailbox(port) });
    })();
    return { link: inviteLink(room, location.href), key: hex(me.key) };
  }, kind);

/** Joins a room, and says how that went. */
const enter = (page, link, kind = "mailbox") =>
  page.evaluate(async ({ link, kind }) => {
    const { board, hex, joinRoom, newPerson, readInvite, [kind]: mailbox } = swarm;
    const me = await newPerson();
    try {
      const { key, port } = await joinRoom(board, me, await readInvite(link));
      globalThis.box = mailbox(port);
      return { key: hex(key), me: hex(me.key) };
    } catch (error) {
      return { reason: error.reason ?? String(error) };
    }
  }, { link, kind });

const arrival = (page) => page.waitForFunction(() => globalThis.boxes[0]).then(() => page.evaluate(() => boxes[0].key));

/** Two devices in a room. */
async function connect(host, guest, kind, kindOfGuest = kind) {
  const { link, key } = await makeRoom(host, kind);
  const result = await enter(guest, link, kindOfGuest);
  assert.equal(result.key, key, result.reason);
  assert.equal(await arrival(host), result.me);
}

/** Which browsers meet, and where their ports are. */
const pairs = engines.flatMap((first) => engines.map((second) => [first, second, "farMailbox", "farMailbox"]));
for (const one of engines) pairs.push([one, one, "mailbox", "mailbox"], [one, one, "mailbox", "farMailbox"]);
for (const [first, second, ...kinds] of pairs) {
  const [here, there] = kinds.map((kind) => (kind === "mailbox" ? "page" : "worker"));
  meet(`${second} joins a room of ${first}, and a ${there} talks to a ${here}`, async (visit) => {
    const [host, guest] = await Promise.all([visit(first), visit(second)]);
    await connect(host, guest, ...kinds);
    // Every browser says in its own way when it can take more, so each one has to send a lot once.
    const sizes = [1, 6_144, first === second ? 3_000_000 : 100_000, 7];
    const send = (sizes) => sizes.forEach((size, i) => (globalThis.box ?? boxes[0]).port.send(new Uint8Array(size).fill(i + 1)));
    const hear = async (count) => {
      const heard = [];
      for (let i = 0; i < count; i++) {
        const bytes = await (globalThis.box ?? boxes[0]).next();
        heard.push(bytes && bytes.every((byte) => byte === bytes[0]) ? [bytes.length, bytes[0]] : null);
      }
      return heard;
    };
    await Promise.all([host.evaluate(send, sizes), guest.evaluate(send, sizes)]);
    const expected = sizes.map((size, i) => [size, i + 1]);
    assert.deepEqual(await Promise.all([host, guest].map((page) => page.evaluate(hear, 4))), [expected, expected]);

    const isOver = guest.evaluate(async () => (await box.next()) === null);
    await host.evaluate(() => {
      boxes[0].port.send(new Uint8Array(100_000));
      boxes[0].port.close();
    });
    assert.equal(await isOver, false, "what was sent before the end still arrives");
    assert.equal(await guest.evaluate(async () => (await box.next()) === null), true);
  });
}

meet("a device from the lobby is found and called", async (visit) => {
  const [worker, asker] = await Promise.all([visit("chromium"), visit("chromium")]);
  const key = await worker.evaluate(async () => {
    const { announce, board, hex, mailbox, newPerson } = swarm;
    const me = await newPerson();
    globalThis.boxes = [];
    const offer = { kind: "laptop", memory: 4_000, speed: 2_000, wants: 1, gpu: true, holds: [] };
    void (async () => {
      for await (const { key, port } of announce(board, me, () => offer)) boxes.push({ key: hex(key), ...mailbox(port) });
    })();
    return hex(me.key);
  });
  const found = await asker.evaluate(async (wanted) => {
    const { board, connect, hex, newPerson, watch } = swarm;
    const me = await newPerson();
    const device = await new Promise((resolve) => {
      watch(board, (devices) => devices.map((one) => hex(one.key) === wanted && resolve(one)));
    });
    (await connect(board, me, device)).send(Uint8Array.of(42));
    return { offer: device.offer, me: hex(me.key) };
  }, key);
  assert.equal(found.offer.memory, 4_000);
  assert.equal(await arrival(worker), found.me);
  assert.deepEqual(await worker.evaluate(async () => [...(await boxes[0].next())]), [42]);
});

for (const engine of engines) {
  meet(`two workers in ${engine} do not have to wait for their pages`, async (visit, t) => {
    const [host, guest] = await Promise.all([visit(engine), visit(engine)]);
    await connect(host, guest, "farMailbox");
    await guest.evaluate(() => box.echo());
    await host.evaluate(() => boxes[0].race(3));
    const busy = (page) => page.evaluate(() => new Promise((resolve) => {
      setTimeout(() => {
        for (const end = performance.now() + 1_500; performance.now() < end; );
        resolve();
      }, 100);
    }));
    const [took] = await Promise.all([host.evaluate(() => boxes[0].race(100)), busy(host), busy(guest)]);
    const longest = Math.max(...took);
    t.diagnostic(`the longest of 100 ways there and back took ${longest.toFixed(0)} ms`);
    assert(longest < 700, `${longest} ms`);
  });
}

describe("what takes its time", { concurrency: 3 }, () => {
  for (const engine of engines) {
    meet(`${engine} gets a long message over a slow line`, async (visit, t) => {
      const network = { stun: await slow.network() };
      const [host, guest] = await Promise.all([visit(engine, network), visit(engine, network)]);
      await connect(host, guest);
      const isHere = host.evaluate(async () => (await boxes[0].next())?.length);
      const start = performance.now();
      await guest.evaluate(() => box.port.send(new Uint8Array(800_000)));
      assert.equal(await isHere, 800_000);
      t.diagnostic(`${engine}: ${((performance.now() - start) / 1_000).toFixed(1)} s`);
    });
  }

  meet("devices in the same network connect without help from outside", async (visit) => {
    const network = { stun: await internet.silence(), lan };
    const [host, guest] = await Promise.all([visit("chromium", network), visit("chromium", network)]);
    assert.equal(await host.evaluate(() => swarm.network()), "closed");
    await connect(host, guest);
  });

  meet("two devices that their networks hide cannot connect, and people are told why", async (visit) => {
    const [host, guest] = await Promise.all([visit("chromium", { stun: strict }), visit("chromium", { stun: strict })]);
    assert.equal(await host.evaluate(() => swarm.network()), "hidden");
    const { link } = await makeRoom(host);
    assert.deepEqual(await enter(guest, link), { reason: "hidden" });
  });

  /** How many ms after `leave` the host hears that the guest is gone. */
  async function timeToNotice(host, guest, leave) {
    await connect(host, guest, "mailbox", "farMailbox");
    const isOver = host.evaluate(async () => {
      while ((await boxes[0].next()) !== null);
    });
    const start = performance.now();
    leave();
    await isOver;
    return Math.round(performance.now() - start);
  }

  for (const engine of engines) {
    meet(`a page in ${engine} that is closed is gone at once`, async (visit, t) => {
      const [host, guest] = await Promise.all([visit("chromium"), visit(engine)]);
      const ms = await timeToNotice(host, guest, () => void guest.close());
      t.diagnostic(`${engine}: ${ms} ms`);
      assert(ms < 1_500, `${ms} ms`);
    });
  }

  meet("a page that crashes is gone after about five seconds", async (visit, t) => {
    const [host, guest] = await Promise.all([visit("chromium"), visit("chromium")]);
    const ms = await timeToNotice(host, guest, () => void guest.goto("chrome://crash").catch(() => undefined));
    t.diagnostic(`crashed: ${ms} ms`);
    assert(ms < 7_000, `${ms} ms`);
  });
});
