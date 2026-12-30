import assert from "node:assert/strict";
import { test } from "node:test";
import { guideLink, marketLink, pointsLink, publicLink, readRoute } from "../src/lib/navigation.js";
import { SHORT_CHAT } from "../src/lib/market.js";

test("the home API shortcut accepts one supported client and keeps it out of Market links", () => {
  const link = marketLink({ client: "codex" }, "developers");
  assert.equal(link, "#developers?client=codex");
  const route = readRoute(link);
  assert.equal(route.client, "codex");
  assert.equal(readRoute(guideLink("diagnose", route)).client, "codex");
  assert.equal(marketLink(route), "#market");
  assert.equal(readRoute("#market?client=codex").client, undefined);
  for (const query of ["client=", "client=other", "client=codex&client=curl"]) {
    assert.equal(readRoute("#developers?" + query).invalid, true);
  }
});

test("market links preserve the exact case and a single model segment", () => {
  const model = "ACME/Model+v2:rev/@A";
  const seller = "a".repeat(64);
  const link = marketLink({ model, seller, plan: SHORT_CHAT, outputLimit: 750, filters: ["Tools", "Encrypted"] });
  assert.match(link, /^#market\/ACME%2FModel%2Bv2%3Arev%2F%40A\?/);
  assert.deepEqual(readRoute(link), { view: "market", activity: "requests", front: false, invalid: false,
    model, seller, plan: SHORT_CHAT, outputLimit: 750, filters: ["Encrypted", "Tools"] });
  const tools = readRoute(link.replace("#market", "#developers"));
  assert.equal(tools.view, "developers");
  assert.deepEqual(readRoute(guideLink("diagnose", tools)), { ...tools, guide: "diagnose" });
  const secretFields = { model, wallet: "private", label: "private", signature: "private", search: "private" };
  const full = publicLink(secretFields, new URL("https://example.org/app/?private#private"));
  assert.equal(full, "https://example.org/app/#market/ACME%2FModel%2Bv2%3Arev%2F%40A");
  assert.deepEqual(readRoute(link + "&network=other&directory=elsewhere&private=true"), readRoute(link));
});

test("rejects ambiguous or impossible comparisons before showing a price", () => {
  for (const hash of ["#market/%", "#market/a/b", "#market/a%23b", "#market?out=0", "#market/x?read=300000",
    "#market/x?in=800&read=600&write=201", "#market/a?limit=5", "#market/a?require=unknown", "#market?seller=s",
    "#market//foo", "#market/x?in=800&in=500", "#market/x?limit=500&limit=501", "#developers/x?read=0?out=0",
    "#developers/x?seller=" + "a".repeat(64) + "&seller=" + "b".repeat(64)]) {
    assert.equal(readRoute(hash).invalid, true, hash);
  }
  assert.throws(() => marketLink({ model: "a b" }));
  assert.throws(() => marketLink({ model: "x", seller: "y" }));
});

test("the previous destinations and the public front door stay addressable", () => {
  assert.equal(readRoute("#models").view, "market");
  assert.equal(readRoute("#home").front, true);
  assert.equal(readRoute("", "/buy").front, true);
  assert.equal(readRoute("", "/buy/").view, "market");
  assert.equal(readRoute("#chat", "/buy").view, "chat");
  assert.equal(readRoute("#buy/x").front, false);
  assert.equal(readRoute("#buy").view, "market");
  assert.equal(readRoute("#sell").view, "sell");
  assert.equal(readRoute("#connect").view, "developers");
  assert.equal(readRoute("#points").view, "points");
  assert.equal(readRoute("#activity/channels").activity, "channels");
  assert.equal(readRoute("#toString").view, "chat");
  assert.equal(readRoute("").view, "chat");
});

test("Points has its own sections and carries only a public week and role from old links", () => {
  const old = readRoute("#activity/points?epoch=2026-W51&role=seller&wallet=private");
  assert.deepEqual(old, readRoute("#points?epoch=2026-W51&role=seller"));
  assert.equal(pointsLink("overview"), "#points");
  for (const section of ["rankings", "rules", "audit", "wallet"] as const) {
    const link = pointsLink(section, old.role, old.epoch);
    assert.equal(link, `#points?section=${section}&role=seller&epoch=2026-W51`);
    assert.deepEqual(readRoute(link), { ...old, pointsSection: section });
  }
  assert.deepEqual(readRoute("#points?section=free&role=seller&role=buyer&epoch=2026-W00"), readRoute("#points"));
  assert.deepEqual(readRoute("#activity/points?epoch=2026-W51&epoch=2026-W52"), readRoute("#points"));
});

test("shortcuts only set a valid, unambiguous section in the intended view", () => {
  for (const id of ["free", "paid", "saved", "all"]) assert.equal(readRoute("#market?section=" + id).source, id);
  for (const id of ["check", "manage"]) assert.equal(readRoute("#sell?section=" + id).workspace, id);
  for (const id of ["setup", "diagnose", "keys", "gateway"]) assert.equal(readRoute("#developers?section=" + id).guide, id);
  assert.deepEqual(readRoute("#market?section=free&section=saved"), readRoute("#market"));
  assert.deepEqual(readRoute("#market/sample?section=free"), readRoute("#market/sample"));
  assert.deepEqual(readRoute("#developers?section=manage"), readRoute("#developers"));
  assert.deepEqual(readRoute("#chat?section=start"), { ...readRoute("#chat"), start: true });
  assert.deepEqual(readRoute("#chat?section=start&section=start"), readRoute("#chat"));
  assert.deepEqual(readRoute("#chat?section=keys"), readRoute("#chat"));
});
