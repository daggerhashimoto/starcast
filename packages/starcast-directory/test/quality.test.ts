import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DEFAULT_QUALITY_POLICY,
  type ProbeResult,
  type QualityPolicy,
  QualityTracker,
  UNREACHABLE,
  similarity,
} from "../src/index.js";

const PASS: ProbeResult = { score: 1, failure: null, ttftMs: 120, tokensPerSec: 80 };
const FAIL: ProbeResult = { score: 0, failure: "wrong_answer", ttftMs: null, tokensPerSec: null };

/** For tests in which much time passes and the age of a score is not the point. */
const AGELESS: Partial<QualityPolicy> = { maxScoreAgeMs: Number.MAX_SAFE_INTEGER / 2 };

function setup(policy: Partial<QualityPolicy> = {}, initialStatus: "pending" | "listed" = "pending") {
  const clock = { now: 1_000_000_000 };
  const tracker = new QualityTracker({ policy, initialStatus, now: () => clock.now, random: () => 0.5 });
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
  const { clock, tracker, status, record } = setup(AGELESS);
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
  const { clock, tracker, status, record } = setup(AGELESS);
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

test("an offering without a recent pass is not listed until it passes again", () => {
  const { clock, tracker, status, record } = setup();
  const { maxScoreAgeMs } = DEFAULT_QUALITY_POLICY;
  record(PASS);
  clock.now += maxScoreAgeMs;
  assert.equal(status(), "listed");
  clock.now += 1;
  assert.deepEqual(tracker.get("seller", "model"), {
    status: "pending",
    score: null,
    ttftMs: null,
    tokensPerSec: null,
    lastProbeAtUnix: 1_000_000,
    lastFailure: null,
  });
  record(PASS);
  assert.equal(status(), "listed");
  // Neither failures nor a busy seller make the last pass any younger.
  clock.now += maxScoreAgeMs - 1;
  record(FAIL);
  record(FAIL);
  tracker.recordBusy("seller", "model");
  assert.equal(status(), "listed");
  clock.now += 2;
  assert.equal(status(), "pending");
  record(FAIL);
  assert.equal(status(), "suspended", "going stale does not wipe the failures before it");
});

test("no score gets too old while the shopper itself cannot buy", () => {
  const { clock, tracker } = setup();
  const statuses = () => ["model", "other"].map((name) => tracker.get("seller", name).status);
  tracker.record("seller", "model", PASS);
  tracker.record("seller", "other", PASS);
  for (let hours = 0; hours < 30; hours++) {
    clock.now += 60 * 60_000;
    tracker.postpone("seller", "model");
  }
  assert.deepEqual(statuses(), ["listed", "listed"], "also of offerings whose turn never came");
  for (let hours = 0; hours < 3; hours++) {
    clock.now += 60 * 60_000;
    tracker.skip("seller", "model");
  }
  assert.deepEqual(statuses(), ["pending", "pending"], "a seller at its own limit gets no such grace");
});

test("where untested offerings are listed, an old score is dropped but the offering stays", () => {
  const { clock, tracker, status, record } = setup({}, "listed");
  clock.now += 10 * DEFAULT_QUALITY_POLICY.maxScoreAgeMs;
  assert.equal(status(), "listed");
  record(PASS);
  clock.now += DEFAULT_QUALITY_POLICY.maxScoreAgeMs + 1;
  assert.deepEqual([status(), tracker.get("seller", "model").score], ["listed", null]);
});

test("a seller whose probes time out rests longer each time, until it answers", () => {
  const { clock, tracker } = setup();
  const { retryMs, maxSellerRestMs } = DEFAULT_QUALITY_POLICY;
  const restsFor = (ms: number) => {
    clock.now += ms - 1;
    assert.equal(tracker.isResting("seller"), true);
    clock.now += 1;
    assert.equal(tracker.isResting("seller"), false);
  };
  const timeOut = () => tracker.record("seller", "model", { ...UNREACHABLE, timedOut: true });
  for (const factor of [1, 2, 4, 8]) {
    timeOut();
    restsFor(retryMs * factor);
  }
  timeOut();
  restsFor(maxSellerRestMs);
  tracker.record("seller", "other", UNREACHABLE);
  assert.equal(tracker.isResting("seller"), false, "a quick error costs no time");
  timeOut();
  restsFor(retryMs);
  assert.equal(tracker.isResting("another seller"), false);
});

test("what is known survives as JSON, but not a listing that no probe backs", () => {
  const { clock, tracker, record } = setup({}, "listed");
  record(PASS);
  record(FAIL);
  tracker.isDue("seller", "never probed");
  for (let i = 0; i < 3; i++) tracker.record("seller", "bad", FAIL);
  const saved = JSON.parse(JSON.stringify(tracker.state()));
  const again = setup().tracker;
  again.restore(saved);
  for (const name of ["model", "bad"]) {
    assert.deepEqual(again.get("seller", name), tracker.get("seller", name));
    assert.equal(again.dueAt("seller", name), tracker.dueAt("seller", name));
  }
  assert.equal(again.get("seller", "never probed").status, "pending");
  assert.throws(() => again.restore([{ ...saved[0], status: "best" }]), /status/);
  assert.equal(clock.now, 1_000_000_000);
});

test("similarity counts words that are right and in place", () => {
  assert.equal(similarity("1 2 3 4", "1 2 3 4\n"), 1);
  assert.equal(similarity("1 2 3 4", "1 2 3 5"), 0.75);
  assert.equal(similarity("1 2 3 4", ""), 0);
  assert.equal(similarity("1 2", "1 2 and a lot of other text"), 0.25);
});
