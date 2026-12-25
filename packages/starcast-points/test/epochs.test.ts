import assert from "node:assert/strict";
import { test } from "node:test";
import { EPOCH_SEC, ValidationError, epochAt, epochById } from "../src/index.js";

const unix = (iso: string) => Date.parse(iso) / 1_000;

test("an epoch runs from Monday 00:00:00 to Sunday 23:59:59 UTC", () => {
  const epoch = epochAt(unix("2026-12-25T09:30:00Z"));
  assert.deepEqual(epoch, {
    id: "2026-W52",
    startUnix: unix("2026-12-21T00:00:00Z"),
    endUnix: unix("2026-12-27T23:59:59Z"),
  });
  assert.equal(epochAt(epoch.startUnix).id, "2026-W52");
  assert.equal(epochAt(epoch.endUnix).id, "2026-W52");
  assert.equal(epochAt(epoch.startUnix - 1).id, "2026-W51");
  assert.equal(epochAt(epoch.endUnix + 1).id, "2026-W53");
});

test("a week belongs to the year of its Thursday", () => {
  for (const [day, id] of [
    ["2027-01-01", "2026-W53"],
    ["2027-01-03", "2026-W53"],
    ["2027-01-04", "2027-W01"],
    ["2024-12-29", "2024-W52"],
    ["2024-12-30", "2025-W01"],
    ["2023-01-01", "2022-W52"],
    ["2021-01-03", "2020-W53"],
    ["1970-01-01", "1970-W01"],
  ]) {
    assert.equal(epochAt(unix(`${day}T12:00:00Z`)).id, id, day);
  }
});

test("IDs and times lead to the same epoch, week after week for 60 years", () => {
  let previous = epochAt(unix("2000-01-03T00:00:00Z"));
  for (let i = 0; i < 60 * 52; i++) {
    const next = epochAt(previous.endUnix + 1);
    assert.equal(next.startUnix, previous.startUnix + EPOCH_SEC);
    assert.ok(next.id > previous.id);
    assert.deepEqual(epochById(next.id), next);
    previous = next;
  }
});

test("only weeks that exist have an ID", () => {
  for (const id of ["2026-W54", "2025-W53", "2026-W00", "2026-W5", "2026-52", "2026-w52", "", "../2026-W52", "0026-W01"]) {
    assert.throws(() => epochById(id), ValidationError, id);
  }
});
