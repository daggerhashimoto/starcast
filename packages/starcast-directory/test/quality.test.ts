import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_QUALITY_POLICY, type ProbeResult, QualityTracker, similarity } from "../src/index.js";

const PASS: ProbeResult = { score: 1, failure: null, ttftMs: 120, tokensPerSec: 80 };
const FAIL: ProbeResult = { score: 0, failure: "wrong_answer", ttftMs: null, tokensPerSec: null };

function setup() {
  const clock = { now: 1_000_000_000 };
  const tracker = new QualityTracker({ initialStatus: "pending", now: () => clock.now, random: () => 0.5 });
  const status = () => tracker.get("seller", "model").status;
  return { clock, tracker, status, record: (result: ProbeResult) => tracker.record("seller", "model", result) };
}

test("an offering is listed after its first pass", () => {
  const { tracker, status, record } = setup();
  assert.equal(status(), "pending");
  assert.equal(tracker.get("seller", "model").score, null);
  record(PASS);
  assert.deepEqual(tracker.get("seller", "model"), {
    status: "listed",
    score: 1,
    ttftMs: 120,
    tokensPerSec: 80,
    lastProbeAtUnix: 1_000_000,
    lastFailure: null,
  });
});

test("the circuit breaker opens on the third failure in a row, not before", () => {
  const { status, record } = setup();
  record(PASS);
  record(FAIL);
  record(FAIL);
  assert.equal(status(), "listed");
  record(PASS);
  record(FAIL);
  record(FAIL);
  assert.equal(status(), "listed", "a pass in between starts the count again");
  record(FAIL);
  assert.equal(status(), "suspended");
});

test("a suspended offering needs two passes in a row to come back", () => {
  const { status, record } = setup();
  for (let i = 0; i < 3; i++) record(FAIL);
  record(PASS);
  assert.equal(status(), "suspended");
  record(FAIL);
  record(PASS);
  assert.equal(status(), "suspended");
  record(PASS);
  assert.equal(status(), "listed");
});

test("an offering that never passed is suspended too", () => {
  const { status, record } = setup();
  for (let i = 0; i < 3; i++) record(FAIL);
  assert.equal(status(), "suspended");
});

test("the score is the mean of the last 20 probes", () => {
  const { tracker, record } = setup();
  for (let i = 0; i < 30; i++) record(FAIL);
  for (let i = 0; i < 15; i++) record(PASS);
  assert.equal(tracker.get("seller", "model").score, 0.75);
});

test("the next probe comes at a random time, sooner after a failure", () => {
  const { clock, tracker, record } = setup();
  const { minIntervalMs, maxIntervalMs, retryMs, cooldownMs } = DEFAULT_QUALITY_POLICY;
  const dueAfter = (ms: number) => {
    clock.now += ms - 1;
    assert.equal(tracker.isDue("seller", "model"), false);
    clock.now += 1;
    assert.equal(tracker.isDue("seller", "model"), true);
  };
  assert.equal(tracker.isDue("seller", "model"), true, "a new offering is due at once");
  record(PASS);
  dueAfter((minIntervalMs + maxIntervalMs) / 2);
  record(FAIL);
  dueAfter(retryMs);
  record(FAIL);
  record(FAIL);
  dueAfter(cooldownMs);
});

test("being busy is no failure, unless it never ends", () => {
  const { clock, tracker, status, record } = setup();
  const lastFailure = () => tracker.get("seller", "model").lastFailure;
  record(PASS);
  tracker.recordBusy("seller", "model");
  clock.now += DEFAULT_QUALITY_POLICY.maxBusyMs + 1;
  tracker.postpone("seller", "model");
  tracker.recordBusy("seller", "model");
  assert.equal(lastFailure(), null, "a time without probes does not count as busy");
  clock.now += DEFAULT_QUALITY_POLICY.maxBusyMs + 1;
  tracker.recordBusy("seller", "model");
  assert.equal(lastFailure(), "unreachable");
  assert.equal(status(), "listed");
});

test("offerings are forgotten a day after they were last offered", () => {
  const { clock, tracker, status, record } = setup();
  const day = 24 * 60 * 60_000;
  record(PASS);
  clock.now += day;
  tracker.seen("seller", "model");
  clock.now += day;
  tracker.prune();
  assert.equal(status(), "listed");
  clock.now += 1;
  tracker.prune();
  assert.equal(status(), "pending");
});

test("similarity counts words that are right and in place", () => {
  assert.equal(similarity("1 2 3 4", "1 2 3 4\n"), 1);
  assert.equal(similarity("1 2 3 4", "1 2 3 5"), 0.75);
  assert.equal(similarity("1 2 3 4", ""), 0);
  assert.equal(similarity("1 2", "1 2 and a lot of other text"), 0.25);
});
