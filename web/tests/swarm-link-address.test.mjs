// What the address bar says, and what it no longer says.
import assert from "node:assert/strict";
import { test } from "node:test";

const door = "A".repeat(43);

/** Opens the page with an address, as a browser would. `state` is what an earlier visit has left in the history. */
let visits = 0;
async function visit(hash, state = null) {
  const seen = [];
  globalThis.location = { hash, pathname: "/swarm/", search: "?x=1" };
  globalThis.history = {
    state,
    replaceState(state, _title, address) {
      seen.push(JSON.stringify([state, address]));
      history.state = state;
      location.hash = /#.*/.exec(address)?.[0] ?? "";
    },
  };
  const address = await import(`../src/swarm/address.ts?visit=${++visits}`);
  return { ...address, seen };
}

test("the secret of a code leaves the address bar at once, and only this visit knows it", async () => {
  const { purpose, wholePurpose, opensToHelp, hideInvitation, seen } = await visit(`#${door}.secret`);
  assert.equal(location.hash, `#${door}`, "before anything else");
  assert.deepEqual([purpose(), wholePurpose(), opensToHelp()], [`#${door}`, `#${door}.secret`, true]);
  hideInvitation();
  assert.equal(location.hash, "");
  assert.deepEqual([purpose(), wholePurpose(), opensToHelp()], [`#${door}`, `#${door}.secret`, true]);
  assert(!seen.join().includes("secret"), "the browser never keeps it");

  const again = await visit("", history.state);
  assert.deepEqual([again.purpose(), again.wholePurpose(), again.opensToHelp()], [`#${door}`, `#${door}`, true]);
});

test("everything else stays as it was", async () => {
  for (const [hash, helps] of [["", false], ["#earn", true], [`#${door}`, true], [`#${door}x`, false], ["#about", false]]) {
    const { purpose, wholePurpose, opensToHelp, seen } = await visit(hash);
    assert.deepEqual([purpose(), wholePurpose(), opensToHelp(), location.hash, seen], [hash, hash, helps, hash, []]);
  }
});

test("a page that goes to another address forgets the code", async () => {
  const { purpose, wholePurpose } = await visit(`#${door}.secret`);
  location.hash = "#earn";
  assert.deepEqual([purpose(), wholePurpose()], ["#earn", "#earn"]);
});
