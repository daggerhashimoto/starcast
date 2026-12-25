import assert from "node:assert/strict";
import { test } from "node:test";
import { Ed25519Signer, MAX_OFFERINGS } from "@starcast/protocol";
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
  assert.deepEqual(saved.map(({ key }: { key: string }) => key), ["seller/model", "seller/bad"]);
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

test("a skipped probe counts as the seller's turn, but does not end its rest", () => {
  const { clock, tracker } = setup();
  tracker.record("seller", "model", { ...UNREACHABLE, timedOut: true });
  const { retryMs } = DEFAULT_QUALITY_POLICY;
  for (const step of [tracker.skip, tracker.postpone]) {
    clock.now += 1;
    step.call(tracker, "seller", "other");
    assert.equal(tracker.sellerProbedAt("seller"), clock.now);
    assert.equal(tracker.isResting("seller"), true);
  }
  clock.now += retryMs;
  tracker.record("seller", "model", { ...UNREACHABLE, timedOut: true });
  clock.now += 2 * retryMs - 1;
  assert.equal(tracker.isResting("seller"), true, "nor does the next rest start over");
});

test("a listed offering is expiring once three quarters of its last pass are used up", () => {
  const { clock, tracker, record } = setup();
  const isExpiring = () => tracker.isExpiring("seller", "model");
  const { maxScoreAgeMs } = DEFAULT_QUALITY_POLICY;
  assert.equal(isExpiring(), false, "nothing to lose yet");
  record(PASS);
  clock.now += (maxScoreAgeMs * 3) / 4 - 1;
  assert.equal(isExpiring(), false);
  clock.now += 1;
  assert.equal(isExpiring(), true);
  clock.now += maxScoreAgeMs / 4 + 1;
  assert.equal(isExpiring(), false, "too late");
  record(PASS);
  for (let i = 0; i < 3; i++) record(FAIL);
  clock.now += (maxScoreAgeMs * 3) / 4;
  assert.equal(isExpiring(), false, "suspended ones are not on the list");
});

// --- How much is remembered --------------------------------------------------

/** What a seller does who makes up new names all the time. */
const offerNew = (tracker: QualityTracker, count: number, from = 0, seller = "seller") => {
  for (let i = from; i < from + count; i++) tracker.dueAt(seller, `org/new-${i}`);
};

test("an offering that was never probed is forgotten soon after nobody offers it", () => {
  const { clock, tracker } = setup();
  const firstDueAt = tracker.dueAt("seller", "org/model");
  offerNew(tracker, 10);
  tracker.record("seller", "probed", FAIL);
  for (let minutes = 0; minutes < 60; minutes += 10) {
    clock.now += 10 * 60_000;
    tracker.seen("seller", "org/model");
    tracker.prune();
  }
  assert.equal(tracker.size, 2);
  assert.equal(tracker.dueAt("seller", "org/model"), firstDueAt, "it keeps its place in the queue");
  assert.equal(tracker.get("seller", "probed").lastFailure, "wrong_answer");
});

test("one seller fills no more than its own share, and cannot push out what counts against it", () => {
  const { clock, tracker } = setup();
  const { maxTracksPerSeller } = DEFAULT_QUALITY_POLICY;
  assert.ok(maxTracksPerSeller >= MAX_OFFERINGS, "a full manifest has to fit");
  offerNew(tracker, 5, 0, "another seller");
  for (let i = 0; i < 3; i++) tracker.record("seller", "org/bad", FAIL);
  clock.now += 1;
  tracker.record("seller", "org/good", PASS);
  for (let tick = 0; tick < 20; tick++) {
    clock.now += 5_000;
    offerNew(tracker, MAX_OFFERINGS, tick * MAX_OFFERINGS);
    tracker.prune();
  }
  assert.equal(tracker.size, maxTracksPerSeller + 5);
  assert.deepEqual(["org/bad", "org/good"].map((id) => tracker.get("seller", id).status), ["suspended", "listed"]);

  // Names that it did have probed go in the order of their age, and a suspension goes last.
  for (let i = 0; i < maxTracksPerSeller; i++) {
    clock.now += 1;
    tracker.record("seller", `org/probed-${i}`, PASS);
  }
  assert.equal(tracker.size, maxTracksPerSeller + 5);
  assert.deepEqual(["org/bad", "org/good"].map((id) => tracker.get("seller", id).status), ["suspended", "pending"]);
  assert.equal(tracker.get("seller", `org/probed-${maxTracksPerSeller - 1}`).status, "listed");
});

test("a state with too many entries is cut down to the latest instead of being refused", () => {
  const { clock, tracker } = setup(AGELESS);
  for (let i = 0; i < 3; i++) tracker.record("seller-0", "org/bad", FAIL);
  for (let i = 1; i <= 5; i++) {
    clock.now += 1_000;
    tracker.record(`seller-${i}`, "org/model", PASS);
  }
  const saved = JSON.parse(JSON.stringify(tracker.state()));
  // As an earlier version wrote it, with offerings that were never probed.
  const unprobed = { ...saved[1], status: "pending", scores: [], lastProbeAt: null, freshUntil: null };
  const bloated = [...saved, ...Array.from({ length: 50 }, (_, i) => ({ ...unprobed, key: `seller-9/${i}` }))];
  const again = setup({ ...AGELESS, maxTracks: 3 });
  again.clock.now = clock.now;
  again.tracker.restore(bloated.reverse());
  assert.equal(again.tracker.size, 3);
  const statuses = [1, 2, 3, 4, 5].map((i) => again.tracker.get(`seller-${i}`, "org/model").status);
  assert.deepEqual(statuses, ["pending", "pending", "pending", "listed", "listed"]);
  assert.equal(again.tracker.get("seller-0", "org/bad").status, "suspended", "a restart clears nobody");
  assert.throws(() => again.tracker.restore([...saved, { key: "a" }]), /quality\[6\]/, "damage is still noticed");

  const crowded = Array.from({ length: 300 }, (_, i) => ({ ...saved[1], key: `seller/${i}`, lastSeenAt: i }));
  const one = setup(AGELESS);
  one.tracker.restore(crowded);
  assert.equal(one.tracker.size, DEFAULT_QUALITY_POLICY.maxTracksPerSeller);
  assert.deepEqual([0, 299].map((i) => one.tracker.get("seller", String(i)).status), ["pending", "listed"]);
});

// --- Telemetry ---------------------------------------------------------------

const SELLER = Ed25519Signer.random();
const ID = SELLER.publicKeyHex;

test("telemetry counts the last 20 probes and remembers a wrong answer among them", () => {
  const { tracker } = setup();
  const row = () => tracker.telemetrySnapshot()[0]!;
  const slow: ProbeResult = { score: 0.8, failure: "too_slow", ttftMs: 9_000, tokensPerSec: 1 };
  for (const result of [PASS, FAIL, UNREACHABLE, slow]) tracker.record(ID, "org/model", result);
  assert.deepEqual(row(), {
    seller_id: ID,
    seller_address: SELLER.stellarAddress,
    service_id: "org/model",
    verification_tier: "community",
    status: "suspended",
    quality_score: 0.45,
    probes_total: 4,
    probes_passed: 1,
    pass_rate: 0.25,
    uptime_ratio: 0.75,
    fingerprint_failed: true,
    last_failure: "too_slow",
    last_probe_at_unix: 1_000_000,
  });
  for (let i = 0; i < 17; i++) tracker.record(ID, "org/model", PASS);
  const { status, probes_total, probes_passed, pass_rate, fingerprint_failed, last_failure } = row();
  assert.deepEqual(
    { status, probes_total, probes_passed, pass_rate, fingerprint_failed, last_failure },
    {
      status: "listed",
      probes_total: 20,
      probes_passed: 17,
      pass_rate: 0.85,
      fingerprint_failed: true,
      last_failure: null,
    },
    "passes do not clear it",
  );
  tracker.record(ID, "org/model", PASS);
  assert.equal(row().fingerprint_failed, false, "until it is no longer among them");
  assert.equal(row().uptime_ratio, 0.95);
  tracker.record(ID, "org/model", { ...UNREACHABLE, failure: "bad_receipt" });
  assert.equal(row().fingerprint_failed, true);
});

test("telemetry outlives a listing that gets too old or too dear", () => {
  const { clock, tracker } = setup();
  for (const name of ["old", "dear"]) {
    for (const result of [PASS, FAIL, PASS]) tracker.record(ID, name, result);
  }
  tracker.unlist(ID, "dear");
  assert.equal(tracker.get(ID, "dear").score, null);
  clock.now += DEFAULT_QUALITY_POLICY.maxScoreAgeMs + 1;
  const rows = tracker.telemetrySnapshot();
  assert.deepEqual(rows.map(({ service_id }) => service_id), ["dear", "old"]);
  for (const row of rows) {
    assert.equal(row.status, "pending");
    assert.equal(row.probes_total, 3);
    assert.equal(row.pass_rate, 2 / 3);
    assert.equal(row.quality_score, 0.667);
    assert.equal(row.fingerprint_failed, true, "or a seller could clear its record that way");
  }
});

test("telemetry has a fixed order and a limit, and leaves out what was never probed", () => {
  const { tracker } = setup({ maxTracks: 3 });
  const [low, high] = ["0a".repeat(32), "f0".repeat(32)] as const;
  for (const [seller, name] of [[high, "b"], [low, "b"], [high, "a"], [low, "B"]] as const) {
    tracker.record(seller, name, PASS);
  }
  tracker.dueAt(low, "A");
  tracker.record("not a key", "a", PASS);
  const rows = tracker.telemetrySnapshot().map(({ seller_id, service_id }) => [seller_id, service_id]);
  assert.deepEqual(rows, [[low, "B"], [low, "b"], [high, "a"]]);
});

test("telemetry shows the tier last offered, also after a restart", () => {
  const { tracker } = setup();
  const tier = (from = tracker) => from.telemetrySnapshot()[0]!.verification_tier;
  tracker.record(ID, "model", PASS);
  assert.equal(tier(), "community");
  tracker.record(ID, "model", PASS, "tee_e2ee");
  tracker.record(ID, "model", PASS);
  tracker.seen(ID, "model");
  assert.equal(tier(), "tee_e2ee", "no news is no change");
  const again = setup().tracker;
  again.restore(JSON.parse(JSON.stringify(tracker.state())));
  assert.equal(tier(again), "tee_e2ee");
  again.seen(ID, "model", "community");
  assert.equal(tier(again), "community");
  assert.deepEqual(again.telemetrySnapshot(), [{ ...tracker.telemetrySnapshot()[0]!, verification_tier: "community" }]);
});

test("a state from before outcomes were kept is taken over, without guessing why probes failed", () => {
  const { tracker } = setup();
  const saved = {
    status: "listed",
    scores: [1, 0, 0.8, 1],
    failuresInRow: 0,
    passesInRow: 1,
    ttftMs: 120,
    tokensPerSec: 80,
    lastFailure: null as string | null,
    lastProbeAt: 999_999_000,
    busySince: null,
    freshUntil: 1_000_100_000,
    lastSeenAt: 999_999_000,
    nextProbeAt: 1_000_100_000,
  };
  const failing = { ...saved, failuresInRow: 3, passesInRow: 0, status: "suspended", scores: [1, 0, 0, 0] };
  const old = [
    { key: `${ID}/a`, ...saved },
    { key: `${ID}/b`, ...failing, lastFailure: "wrong_answer" },
    { key: `${ID}/c`, ...failing, lastFailure: "unreachable" },
    // Its listing got too old, which wiped the scores.
    { key: `${ID}/d`, ...saved, status: "pending", scores: [], freshUntil: null },
  ];
  tracker.restore(old);
  assert.equal(tracker.size, 4);
  assert.equal(tracker.get(ID, "a").score, 0.7);
  assert.deepEqual(
    tracker.telemetrySnapshot().map((row) => [
      row.service_id,
      row.status,
      row.probes_total,
      row.pass_rate,
      row.uptime_ratio,
      row.fingerprint_failed,
      row.last_failure,
    ]),
    [
      ["a", "listed", 4, 0.5, 1, false, null],
      ["b", "suspended", 4, 0.25, 1, true, "wrong_answer"],
      ["c", "suspended", 4, 0.25, 0.75, false, "unreachable"],
    ],
  );
  tracker.record(ID, "d", PASS);
  assert.equal(tracker.telemetrySnapshot().at(-1)!.probes_total, 1);

  const [entry] = JSON.parse(JSON.stringify(tracker.state()));
  for (const damage of [{ outcomes: [{ score: 1 }] }, { outcomes: "none" }, { verificationTier: "best" }]) {
    assert.throws(() => setup().tracker.restore([{ ...entry, ...damage }]), /outcomes|verificationTier/);
  }
});

test("similarity counts words that are right and in place", () => {
  assert.equal(similarity("1 2 3 4", "1 2 3 4\n"), 1);
  assert.equal(similarity("1 2 3 4", "1 2 3 5"), 0.75);
  assert.equal(similarity("1 2 3 4", ""), 0);
  assert.equal(similarity("1 2", "1 2 and a lot of other text"), 0.25);
});
