// Notes on the contract, on a local Stellar network: `node scripts/swarm_network.mjs local`.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, describe, test } from "node:test";
import { LedgerBoard } from "../src/swarm/chain/board.ts";
import { Chain } from "../src/swarm/chain/chain.ts";
import { EVERYONE } from "../src/swarm/link/board.ts";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function settings() {
  const network = JSON.parse(readFileSync(new URL("../../target/swarm-local.json", import.meta.url), "utf8"));
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" });
  await fetch(network.rpc, { method: "POST", body, headers: { "content-type": "application/json" } });
  return network;
}
const network = await settings().catch(() => null);
const skip = network === null && "there is no local network";

const chains = [];
after(() => chains.forEach((chain) => chain.close()));
/** The board as one page sees it. The same page has the same `seeds` after a reload. */
async function open(seeds = { owner: randomBytes(32), courier: randomBytes(32) }) {
  const chain = await Chain.open(network, { ...seeds, sleep });
  chains.push(chain);
  return { chain, board: new LedgerBoard(chain), seeds };
}
/** All notes to somebody, as text. */
function listen({ board }, to) {
  const heard = [];
  board.listen((post) => Buffer.compare(post.to, to) === 0 && heard.push(Buffer.from(post.data).toString()));
  return heard;
}
const until = async (what, isTrue) => {
  for (let i = 0; !isTrue(); i++) {
    assert(i < 300, `Never happened: ${what}`);
    await sleep(100);
  }
};
const note = (text) => new TextEncoder().encode(text);

describe("notes on the ledger", { concurrency: true, skip }, () => {
  test("many notes share a transaction, and everybody hears each of them once", async () => {
    const [writer, reader] = await Promise.all([open(), open()]);
    const heard = listen(reader, EVERYONE);
    const id = randomBytes(4).toString("hex");
    const notes = Array.from({ length: 40 }, (_, i) => `${id} ${i}`);
    await writer.chain.openCourier();
    await Promise.all(notes.map((text) => writer.board.say(EVERYONE, note(text))));
    const mine = () => heard.filter((text) => text.startsWith(id));
    await until("all notes", () => mine().length >= notes.length);
    assert.deepEqual(mine().sort(), notes.sort());

    // Somebody who comes later hears them, too.
    const late = listen(await open(), EVERYONE);
    await until("the old notes", () => late.filter((text) => text.startsWith(id)).length === notes.length);
  });

  test("a goodbye that was signed long before goes out when the page closes, and the page can come back at once", async () => {
    const [page, reader] = await Promise.all([open(), open()]);
    const to = randomBytes(32);
    const heard = listen(reader, to);
    await page.chain.openCourier();
    const say = await page.board.prepare(to, note("goodbye"), Math.floor(page.chain.now()) + 150);
    // The account goes on in the meantime.
    await page.board.say(to, note("first"));
    await page.board.say(to, note("second"));
    say();
    page.chain.close();

    const back = await open(page.seeds);
    await back.board.say(to, note("back"));
    await until("all notes", () => heard.length === 4);
    assert.deepEqual(heard, ["first", "second", "goodbye", "back"]);
  });

  test("a goodbye gets through while the page has another note on its way", async () => {
    const reader = await open();
    const say = async () => {
      const page = await open();
      const to = randomBytes(32);
      const heard = listen(reader, to);
      await Promise.all([page.chain.openCourier(), page.chain.stock(1n)]);
      const goodbye = await page.board.prepare(to, note("goodbye"), Math.floor(page.chain.now()) + 150);
      const sent = page.board.say(to, note("here"));
      // By then the note has left the page, and a ledger takes a second.
      await sleep(200);
      goodbye();
      await sent;
      await until("both notes", () => heard.length === 2);
      assert.deepEqual(heard.sort(), ["goodbye", "here"]);
    };
    await Promise.all(Array.from({ length: 5 }, say));
  });

  test("a goodbye does not count any more when its time is over", async () => {
    const [page, reader] = await Promise.all([open(), open()]);
    const to = randomBytes(32);
    const heard = listen(reader, to);
    await page.chain.openCourier();
    const last = Math.floor(page.chain.now()) + 2;
    const say = await page.board.prepare(to, note("goodbye"), last);
    await until("later", () => page.chain.now() > last + 2);
    say();
    await page.board.say(to, note("still here"));
    await until("a note", () => heard.length > 0);
    assert.deepEqual(heard, ["still here"]);
  });
});
