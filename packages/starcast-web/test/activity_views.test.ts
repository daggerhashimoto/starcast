import assert from "node:assert/strict";
import { test } from "node:test";
import type { Attempt, Bill } from "../src/lib/activity.js";
import { billed, billGroups, dateRange, exactNusd, filterEntries, sellerOf } from "../src/lib/activity_views.js";

const filters = { query: "", client: "", source: "", from: "", to: "" };
const noon = Date.UTC(2026, 0, 1, 12);
const seller = "10".repeat(32);
const other = "10".repeat(15) + "11" + "10".repeat(16);
const bill: Bill = {
  pricing: { input: 1, cache_read: 1, cache_write: 1, output: 1, long_context_threshold: 0 },
  usage: { input_tokens: 5, cache_read_tokens: 3, cache_write_tokens: 2, output_tokens: 6, reasoning_tokens: 5 },
  turnNusd: "21", cumulativeStroops: "1", seq: "1", receiptHash: "aa".repeat(32),
};
function attempt(requestId: string, more: Partial<Attempt> = {}): Attempt {
  return { requestId, client: "web", serviceId: "X/chat", source: "chat", startedAt: noon, stage: "authorized",
    sellerPk: seller, processors: "seller", encrypted: true, partial: false, responseChecked: true, bill, ...more };
}

test("spending and token mix use checked turns, including partials, without summing cumulative channel amounts", () => {
  const rows = [
    attempt("A"),
    attempt("B", { partial: true, bill: { ...bill, seq: "2", cumulativeStroops: "1" } }),
    attempt("C", { source: "tool", client: "curl", stage: "imported", sellerPk: other, serviceId: "X/Chat" }),
    attempt("D", { stage: "free", source: "relay", bill: undefined, sellerPk: undefined }),
    attempt("E", { stage: "disputed" }),
    attempt("F", { stage: "interrupted", bill: undefined }),
  ];
  const totals = billed(rows);
  assert.deepEqual(totals, { count: 3, sum: 63n, pending: 2, input: 30, read: 9, write: 6, output: 33, reasoning: 15 });
  assert.equal(exactNusd(totals.sum), "0.000000063");
  for (const by of ["model", "seller", "client", "day"] as const) {
    const groups = billGroups(rows, by);
    assert.equal(groups.reduce((total, group) => total + group.sum, 0n), totals.sum);
    assert.equal(groups.reduce((total, group) => total + group.input, 0), totals.input);
    for (const group of groups) {
      const matches = filterEntries(rows, filters, group);
      assert.equal(matches.length, group.count);
      assert.equal(billed(matches).sum, group.sum);
    }
  }
  const top = billGroups(rows, "model")[0]!;
  assert.deepEqual([top.key, top.sum, top.input, top.read, top.write, top.reasoning], ["X/chat", 42n, 20, 6, 4, 10]);
  assert.deepEqual(filterEntries(rows, { ...filters, query: "x/chat" }, top).map(r => r.requestId), ["A", "B"]);
  assert.deepEqual(filterEntries(rows, { ...filters, source: "tool" }, top), []);
  assert.equal(billGroups(rows, "seller")[0]!.key, sellerOf(rows[0]!));
  assert.equal(billGroups(rows, "seller").length, 2, "shortened keys cannot merge two sellers");
  assert.deepEqual(billGroups(rows.slice(3), "model"), []);
});

test("rolling date shortcuts cover inclusive UTC calendar days and keep matching bills in date order", () => {
  const now = Date.UTC(2026, 0, 1);
  const range = dateRange(7, now);
  assert.deepEqual(range, { from: "2025-12-26", to: "2026-01-01" });
  assert.deepEqual(dateRange(30, now), { from: "2025-12-03", to: "2026-01-01" });
  assert.deepEqual(dateRange(90, now), { from: "2025-10-04", to: "2026-01-01" });
  const first = Date.parse(range.from);
  const records = [first - 1, first, now + 86_399_999, now + 86_400_000].map((startedAt, i) => attempt(String(i), { startedAt }));
  const groups = billGroups(filterEntries(records, { ...filters, ...range }), "day");
  assert.deepEqual(groups.map(g => g.key), ["2026-01-01", "2025-12-26"]);
  assert.equal(filterEntries(records, filters, groups[0])[0]?.requestId, "2");
});

test("a zero bill has coverage and the order of two large billed amounts stays exact below a stroop", () => {
  const sample = (name: string, amount: string) => attempt(name, { serviceId: name, bill: { ...bill, turnNusd: amount } });
  const rows = billGroups([sample("free tier", "0"), sample("alpha", "9007199254740992"), sample("beta", "9007199254740993")], "model");
  assert.deepEqual(rows.map(({ key, count }) => [key, count]), [["beta", 1], ["alpha", 1], ["free tier", 1]]);
  assert.equal(exactNusd(rows[0]!.sum), "9007199.254740993");
});
