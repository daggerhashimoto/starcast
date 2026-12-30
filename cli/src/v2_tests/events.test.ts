import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { Notifications, receiveEvent } from "../v2_events.js";
import { MarketStore } from "../v2_market_store.js";
import { localOperator } from "../v2_workspace.js";
import { strictMarket, tempRoot } from "./strict_market.js";

const destination = "https://events.example.org/notify/";
const owner = localOperator();

test("opt-in only, no private destinations, no retroactive audit data, no live authorization in payloads", async (t) => {
  const { journal, db, root, issued, market, post } = await strictMarket(t);
  const bodies: string[] = [];
  const events = new Notifications(db, Date.now, async (_url, body) => { bodies.push(body); return true; });
  const noop = () => {};
  assert.throws(() => events.enable(owner, destination, false, noop), /consent/);
  for (const url of ["https://127.0.0.1", "http://events.example.org", "https://name:pass@events.example.org",
    "https://metadata.google.internal", "https://[::1]/", "https://events.example.org?secret=bad"]) {
    assert.throws(() => events.enable(owner, url, true, noop));
  }
  assert.equal(await events.pump(owner), 0);
  let secret = "";
  events.enable(owner, destination, true, (key) => { secret = key; });
  assert.equal((await post()).status, 200);
  events.test(owner);
  const row = events.status(owner);
  assert.equal(row.alerts.length, 1);
  assert.equal(row.alerts[0].kind, "expiring_key");
  assert.equal(events.status(owner).alerts.length, 1);
  assert.equal(journal.audit(owner).filter((a) => a.kind === "opened_expiring_key").length, 1);
  journal.workspace.changeKey(owner, issued.id, false);
  assert.equal(events.status(owner).alerts.length, 0);
  // The alert opened during the initial no-consent pass. Only later transitions can be sent.
  assert.equal(await events.pump(owner), 3);
  assert.deepEqual(bodies.map((s) => JSON.parse(s).kind), ["hook_test", "key_revoked", "resolved_expiring_key"]);
  assert.equal(await events.pump(owner), 0);
  for (const privateValue of [secret, issued.secret, issued.id, destination, "Hello", market.sellers[0].id]) {
    assert.ok(!JSON.stringify([bodies, events.status(owner)]).includes(privateValue));
  }
  const data = fs.readFileSync(path.join(root, "market-v1", "authority.sqlite"));
  assert.ok(!data.includes(secret));
  assert.ok(!data.includes(destination));
  events.disable(owner);
  assert.equal(events.status(owner).enabled, false);
  assert.equal(events.status(owner).queue.length, 0);
  assert.equal(await events.pump(owner), 0);
});

test("delivery handles retries, failure queue, replay and a bounded dual-signature rotation window", async (t) => {
  const db = new MarketStore({ root: tempRoot(t), initializeFor: "sender" });
  const root = tempRoot(t);
  let receiver = new MarketStore({ root, initializeFor: "receiver" });
  t.after(() => { receiver.close(); db.close(); });
  let now = Date.now();
  let accepted = false;
  const wire: [string, string][] = [];
  const events = new Notifications(db, () => now, async (url, body, signature) => {
    assert.equal(url, destination);
    wire.push([body, signature]);
    return accepted;
  });
  let original = "", next = "";
  events.enable(owner, destination, true, (v) => { original = v; });
  events.test(owner);
  for (let attempt = 1; attempt <= 6; attempt++) {
    assert.equal(await events.pump(owner), 0);
    const job = events.status(owner).queue[0];
    assert.equal(job.tries, attempt);
    assert.equal(job.status, attempt < 6 ? "pending" : "failed");
    assert.equal(await events.pump(owner), 0);
    assert.equal(wire.length, attempt);
    assert.equal(wire[0][0], wire.at(-1)![0]);
    now = job.retry_at;
  }
  const id = events.status(owner).queue[0].id;
  events.replay(owner, id);
  accepted = true;
  const overlap = events.rotate(owner, (key) => { next = key; });
  assert.throws(() => events.rotate(owner, () => {}), /rotation window/);
  events.test(owner);
  assert.equal(await events.pump(owner), 2);
  const [first, second] = wire.slice(-2);
  const receive = (key: string, pair: [string, string]) => receiveEvent(receiver, key, ...pair, now);
  assert.throws(() => receive(next, [second[0] + " ", second[1]]));
  assert.throws(() => receive(original, [second[0], first[1]]));
  assert.equal(receive(original, second).advances, true);
  const delayed = receive(next, first);
  assert.equal(delayed.advances, false);
  assert.equal(delayed.duplicate, false);
  assert.equal(delayed.id, id);
  receiver.close();
  receiver = new MarketStore({ root });
  assert.equal(receive(next, first).duplicate, true);
  now = overlap + 1_000;
  assert.throws(() => receive(next, second), /signature/);
  events.replay(owner, id);
  assert.equal(await events.pump(owner), 1);
  const latest = wire.at(-1)!;
  assert.equal(latest[0], first[0]);
  assert.throws(() => receive(original, latest), /signature/);
  assert.equal(receive(next, latest).duplicate, true);
  assert.equal(events.status(owner).previous_key_until_ms, null);
});
