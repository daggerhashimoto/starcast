import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { DirectoryClient, type DirectoryOffering, offeringId } from "../src/lib/directory.js";
import type { OfferingSpec } from "../src/lib/manifest.js";
import {
  SHORT_CHAT, evaluateMarket, exactUsdc, matchedSavings, planUsage, pricePlan,
  processorLabel, processorPath, providerName, receiptProvider, restrictions, type Requirements, type TokenPlan,
} from "../src/lib/market.js";
import { filterMainnetModels, MAINNET_ONLY_MODELS } from "../src/lib/mainnet_catalog.js";
import { type PricingNusd, ZERO_USAGE, maxTurnNanodollars, turnNanodollars } from "../src/lib/metering.js";
import { offering } from "./support.js";
import { FakeTestnet, config } from "./testnet.js";
import { type Consent, quoteDraft, sameConsent } from "../src/lib/draft.js";

type Recorded = OfferingSpec & { supports_encryption: boolean; linked_evidence?: boolean };
interface Cases {
  offers: Recorded[];
  workloads: (Omit<TokenPlan, "cache_write"> & { id: string; fresh_channel_estimates: Record<string, { nanodollars: number; stroops: number; exclusion?: string }> })[];
  routing: { id: string; workload: string; requirements: Requirements;
    synthetic_overrides: Record<string, Partial<Recorded>> & { clock_offset_seconds?: number };
    expected_eligible_service_ids: string[] }[];
  meter: { rates: PricingNusd; usage: number[]; turn_nusd: number }[];
}
const cases: Cases = JSON.parse(readFileSync(new URL("../../../../../testdata/market/acceptance.json", import.meta.url), "utf8"));
const captured = 1_800_000_000;
const clock = captured * 1000;
const seller = new FakeTestnet().addSeller();
function replay(change: Record<string, Partial<Recorded>> = {}): DirectoryOffering[] {
  return cases.offers.map(offer => {
    const record = { ...offer, ...change[offer.service_id] };
    const spec: OfferingSpec = { ...offering, ...record, tee_attestation_url: record.linked_evidence ? "https://example.org" : null };
    const manifest = seller.manifest({ issued_at_unix: captured, offerings: [spec] });
    return { id: offeringId(manifest.seller_ed25519_pk, spec.service_id), sellerPk: manifest.seller_ed25519_pk,
      sellerAddress: manifest.seller_address, manifest, offering: spec, isReachable: true, supportsE2ee: record.supports_encryption,
      lastProbeAtUnix: null, tokensPerSec: null, ttftMs: null, qualityScore: null };
  });
}

describe("shared buyer acceptance cases", () => {
  test("the sample uses Market rounding and never quotes an expired, ineligible or short-context offer", () => {
    const item = replay()[0]!;
    const { issued_at_unix, ttl_sec } = item.manifest;
    const expiry = (issued_at_unix + ttl_sec) * 1_000;
    const expected = pricePlan(SHORT_CHAT, item.offering.pricing_nusd).expectedStroops;
    const sample = (offer: DirectoryOffering, rules: Requirements, now: number) =>
      evaluateMarket([offer], rules, SHORT_CHAT, now).eligible[0]?.quote.expectedStroops ?? null;
    assert.equal(sample(item, {}, expiry - 1), expected);
    assert.equal(sample(item, {}, expiry), null);
    assert.equal(sample({ ...item, isReachable: false }, {}, clock), null);
    assert.equal(sample({ ...item, supportsE2ee: false }, { encrypted: true }, clock), null);
    const small = { ...item, offering: { ...item.offering, context_length: 1_499 } };
    assert.equal(sample(small, {}, clock), null);
    assert.deepEqual(restrictions(small, {}, clock, { ...SHORT_CHAT, output: 499 }), []);
    assert.equal(sample({ ...item, offering: { ...item.offering, max_output_tokens: 499 } }, {}, clock), null);
  });

  test("automatic sends are bound to the same files, history, route, terms and output budget", () => {
    const a: Consent = { chatId: "a", text: "message", files: [], messages: [], recipient: "seller-A", terms: "v1",
      requireE2ee: true, effort: "low", output: 500, search: false, quote: null };
    assert.equal(sameConsent(a, { ...a }), true);
    for (const change of [{ chatId: "b" }, { text: "changed" }, { files: [] }, { messages: [] }, { recipient: "other" },
      { requireE2ee: false }, { terms: "v2" }, { output: 5_000 }, { search: true }, { effort: null }]) {
      assert.equal(sameConsent(a, { ...a, ...change }), false);
    }
    const base = { target: replay()[0]!, lock: null, messages: [], text: "draft", effort: null, requireE2ee: true,
      outputLimit: 500, files: [] };
    const plain = quoteDraft(base, clock);
    const withFile = quoteDraft({ ...base, files: [{ kind: "text", text: "abc".repeat(500), name: "readme" }] }, clock);
    assert.ok("bytes" in plain && "bytes" in withFile);
    assert.equal(plain.maxOutput, 500);
    const queued = { ...a, quote: plain };
    assert.equal(sameConsent(queued, { ...a, quote: quoteDraft(base, clock) }), true);
    assert.equal(sameConsent(queued, { ...a, quote: { ...plain, unconfirmed: true } }), false);
    assert.equal(sameConsent(queued, { ...a, quote: { ...plain,
      approval: { ...plain.approval, reviewedLockStroops: 50_000n } } }), false);
    const guarded = quoteDraft({ ...base, filters: ["Encrypted"] }, clock);
    assert.equal(guarded.error, null);
    assert.equal(sameConsent(queued, { ...a, quote: guarded }), false);
    assert.match(quoteDraft({ ...base, filters: ["Verified TEE"] }, clock).error!, /Hardware verification/);
    assert.equal(sameConsent(queued, { ...a, quote: withFile }), false);
    assert.equal(sameConsent(queued, { ...a, quote: quoteDraft({ ...base, lock: {
      channelId: "new", usedNusd: 0n, reservedStroops: 100_000n,
    } }, clock) }), false);
    assert.equal(sameConsent(queued, { ...a, quote: quoteDraft(base, clock + 600_000) }), false);
    assert.ok(withFile.maxTurnStroops > plain.maxTurnStroops);
    assert.match(quoteDraft({ ...base, outputLimit: 50_000 }, clock).error!, /smaller/);
    assert.match(quoteDraft(base, clock + 600_000).error!, /expired/);
  });
  for (const example of cases.routing) test(example.id, () => {
    const workload = cases.workloads.find(w => w.id === example.workload)!;
    const now = clock + (example.synthetic_overrides.clock_offset_seconds ?? 0) * 1000;
    const { eligible } = evaluateMarket(replay(example.synthetic_overrides), example.requirements, { cache_write: 0, ...workload }, now);
    assert.deepEqual(eligible.map(row => row.item.offering.service_id), example.expected_eligible_service_ids);
  });

  test("four workload totals, overlap, cache misses, writes and exact receipt meters", () => {
    for (const w of cases.workloads) {
      const { eligible, excluded } = evaluateMarket(replay(), {}, { ...w, cache_write: 0 }, clock);
      for (const row of eligible) {
        const expected = w.fresh_channel_estimates[row.item.offering.service_id]!;
        assert.equal(row.quote.expected, BigInt(expected.nanodollars));
        assert.equal(row.quote.expectedStroops, BigInt(expected.stroops));
      }
      for (const row of excluded) assert.ok(row.reasons.includes("context") || row.reasons.includes("output"));
    }
    const quote = pricePlan({ ...cases.workloads[2]!, cache_write: 0 }, cases.offers[1]!.pricing_nusd);
    assert.equal(exactUsdc(quote.expectedStroops), "0.0095000");
    assert.equal(exactUsdc(quote.coldStroops), "0.0147500");
    assert.throws(() => planUsage({ ...SHORT_CHAT, cache_write: 301, cached_included: 700 }), /exceed/);
    assert.throws(() => planUsage({ ...SHORT_CHAT, total_input: 1.5 }));
    assert.throws(() => planUsage({ ...SHORT_CHAT, output: Number.NaN }));
    for (const sample of cases.meter) {
      const [input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens] = sample.usage;
      assert.equal(turnNanodollars({ input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens }, sample.rates),
        BigInt(sample.turn_nusd));
    }
  });

  test("all reachable short and long schedules fit, even if the long tier is cheaper", () => {
    for (const threshold of [1, 4_099, 4_100, 4_101]) {
      for (const factor of [1, 100]) {
        const rates = { input: 50, output: 2_000, cache_read: 60, cache_write: 70, long_context_threshold: threshold,
          long_context: { input: 1, cache_read: factor, cache_write: factor * 2, output: 5 } };
        const bound = maxTurnNanodollars(4, 100, rates);
        let highest = 0n;
        for (let t = 0; t <= 4_100; t++) {
          for (const key of ["input_tokens", "cache_write_tokens", "cache_read_tokens"]) {
            const cost = turnNanodollars({ ...ZERO_USAGE, [key]: t, output_tokens: 40, reasoning_tokens: 60 }, rates);
            if (cost > highest) highest = cost;
          }
        }
        assert.equal(highest, bound);
      }
    }
  });

  test("processor declarations are scoped and never establish region, retention or hardware", () => {
    const [item] = replay();
    const alias = `starcast/hosted/partner/${item!.offering.service_id}`;
    assert.deepEqual(processorPath({ ...item!.offering, aliases: [alias] }), ["seller", "hosted", "partner"]);
    for (const aliases of [[alias, alias], ["starcast/hosted/partner/not-this-model"], ["starcast/hosted/Bad/model"]]) {
      assert.deepEqual(processorPath({ ...item!.offering, aliases }), ["seller", "conflict"]);
    }
    assert.deepEqual(restrictions(item!, { verified_region: "eu", verified_retention: true, verified_tee: true }, clock),
      ["tee", "region", "retention"]);
  });

  test("only named providers appear on an offer", () => {
    const offer = (aliases: string[]) => ({ service_id: "model", aliases });
    assert.equal(providerName(offer([])), null);
    assert.equal(providerName(offer(["starcast/local/model"])), null);
    assert.equal(providerName(offer(["starcast/hosted/partner/model"])), "partner");
    assert.equal(providerName(offer(["starcast/local/model", "starcast/hosted/partner/model"])), null);
    assert.equal(providerName(offer(["starcast/hosted/partner/other"])), null);
  });

  test("receipts keep their stored fields but show only provider names", () => {
    const unknown = processorLabel({ service_id: "one", aliases: [] });
    assert.equal(unknown, "Further processing undeclared");
    assert.equal(receiptProvider(unknown), null);
    assert.equal(receiptProvider("Local processing declared"), null);
    assert.equal(receiptProvider("Conflicting processor declarations"), null);
    assert.equal(receiptProvider("Starcast relay and upstream provider"), null);
    assert.equal(receiptProvider("Hosted by partner"), "partner");
  });

  test("only comparable work enters the savings denominator, including losses", () => {
    const pricing = offering.pricing_nusd;
    const ref = { version: "v1", serviceId: "one", tier: "basic", validFrom: 0, validUntil: 100, pricing };
    const turn = { serviceId: "one", tier: "basic", at: 1, usage: { ...ZERO_USAGE, input_tokens: 100 }, actualNusd: 10_000n };
    for (const r of [[], [{ ...ref, tier: "other" }], [{ ...ref, validUntil: 1 }], [ref, ref],
      [{ ...ref, pricing: { ...pricing, input: 0 } }]]) assert.equal(matchedSavings([turn], r).basisPoints, null);
    assert.deepEqual(matchedSavings([turn, { ...turn, serviceId: "different" }], [ref]),
      { matched: 1, total: 2, baseline: 8_000n, actual: 10_000n, difference: -2_000n, basisPoints: -2_500n });
  });

  test("mainnet-only catalog uses exact upstream rates and filters by search and capabilities", () => {
    assert.equal(MAINNET_ONLY_MODELS.length, 5);
    for (const model of MAINNET_ONLY_MODELS) {
      assert.ok(model.pricing_nusd.input > 0 && model.pricing_nusd.output > 0);
      assert.equal(model.pricing_nusd.cache_read, model.pricing_nusd.input);
      assert.equal(model.pricing_nusd.cache_write, model.pricing_nusd.input);
      assert.ok(pricePlan(SHORT_CHAT, model.pricing_nusd).expectedStroops > 0n);
    }
    assert.deepEqual(filterMainnetModels(MAINNET_ONLY_MODELS, "glm-5.4", []).map(m => m.service_id), ["zai-org/GLM-5.4"]);
    assert.deepEqual(filterMainnetModels(MAINNET_ONLY_MODELS, "uncensored", []).map(m => m.service_id),
      ["OBLITERATUS/Qwen3.8-27B-OBLITERATED"]);
    assert.equal(filterMainnetModels(MAINNET_ONLY_MODELS, "", ["Tools"]).length, 4);
    assert.equal(filterMainnetModels(MAINNET_ONLY_MODELS, "", ["Reasoning"]).length, 4);
    assert.equal(filterMainnetModels(MAINNET_ONLY_MODELS, "", ["Local"]).length, 0);
  });
});

describe("paged catalog", () => {
  function catalog(count: number) {
    const rows = [];
    const net = new FakeTestnet();
    for (let i = 0; i < count; i += 32) {
      const node = net.addSeller();
      const offerings = Array.from({ length: Math.min(32, count - i) }, (_, n) => ({
        ...offering, service_id: `model/${i+n}`,
        pricing_nusd: { ...offering.pricing_nusd, output: i+n === count - 1 ? 1 : 10_000 },
      }));
      const manifest = node.manifest({ offerings });
      for (const spec of offerings) rows.push({ manifest, seller_id: manifest.seller_ed25519_pk, offering: spec });
    }
    return rows;
  }

  for (const count of [101, 1_001]) test(`the lowest of ${count} offers is on the last page, even after renewal`, async () => {
    const rows = catalog(count);
    let epoch = 0;
    const directory = new DirectoryClient(config, async url => {
      const cursor = new URL(url).searchParams.get("cursor");
      if (!cursor) epoch++;
      if (cursor && epoch === 1) return Response.json({ error: { code: "snapshot_expired" } }, { status: 409 });
      const start = Number(cursor);
      const end = Math.min(count, start + 100);
      return Response.json({ generated_at_unix: captured + epoch, snapshot_id: `version${epoch}`, total: count, offset: start,
        settlement_chain: config.chain, complete: end === count, next_cursor: end === count ? null : String(end),
        offerings: rows.slice(start, end) });
    });
    const book = await directory.getOfferings();
    assert.equal(epoch, 2);
    assert.equal(book.complete, true);
    assert.equal(book.offerings.length, count);
    assert.equal(evaluateMarket(book.offerings, {}, SHORT_CHAT, Date.now()).eligible[0]!.item.offering.service_id, `model/${count-1}`);
    const last = rows.at(-1)!;
    assert.deepEqual(await directory.fetchManifest(last.seller_id, last.offering.service_id), last.manifest);
  });

  test("a failed tool check stops a strict handoff even when the manifest has not changed", async () => {
    const row = catalog(1)[0]!;
    const directory = new DirectoryClient(config, async () => Response.json({
      generated_at_unix: captured, snapshot_id: "latest", total: 1, offset: 0, settlement_chain: config.chain,
      complete: true, next_cursor: null, offerings: [{ ...row, evidence: { tools: "failed" } }],
    }));
    assert.deepEqual(await directory.fetchManifest(row.seller_id, row.offering.service_id), row.manifest);
    await assert.rejects(directory.fetchManifest(row.seller_id, row.offering.service_id, undefined, { tools: true }),
      /Tool support is no longer confirmed/);
  });

  test("legacy catalogs never claim completeness and split snapshots are rejected", async () => {
    const rows = catalog(2);
    const legacy = new DirectoryClient(config, async () => Response.json({ generated_at_unix: captured, offerings: rows }));
    assert.equal((await legacy.getOfferings()).complete, false);
    const split = new DirectoryClient(config, async url => {
      const offset = new URL(url).searchParams.has("cursor") ? 1 : 0;
      return Response.json({ settlement_chain: config.chain, generated_at_unix: captured, snapshot_id: String(offset),
        total: 2, offset, complete: !!offset, next_cursor: offset ? null : "more", offerings: [rows[offset]] });
    });
    await assert.rejects(split.getOfferings(), /changed/);
  });
});
