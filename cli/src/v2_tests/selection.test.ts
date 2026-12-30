import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import {
  type MarketRequirements, type MarketRow, type Workload,
  exclusions, maximumStroops, pilotExclusions, processorsFor, quote, readSelection,
} from "../v2_market.js";
import { type PricingNusd, Ed25519Signer, maxBillableInputTokens, turnNanodollars } from "../v2_wire.js";
import { readReceipt, signManifest, tunnelIdFor, verifyReceipt } from "../v2_protocol.js";
import { DirectoryDiscoveryAdapter } from "../v2_router.js";

const fixture = JSON.parse(fs.readFileSync(new URL("../../../../testdata/market/acceptance.json", import.meta.url), "utf8")) as {
  offers: MarketRow[];
  workloads: Array<Omit<Workload, "cache_write"> & {
    id: string;
    fresh_channel_estimates: Record<string, { nanodollars?: number; all_exclusions?: string[] }>;
  }>;
  routing: Array<{
    id: string; workload: string; requirements: MarketRequirements;
    synthetic_overrides: Record<string, Partial<MarketRow>> & { clock_offset_seconds?: number };
    expected_eligible_service_ids: string[];
  }>;
  meter: Array<{ id: string; rates: PricingNusd; usage: number[]; turn_nusd: number }>;
  pilot_holds: Array<{
    id: string; serialized_body_bytes: number; input_bound: number; requested_max_output: number;
    kind: string; expected: Record<string, { exclusion?: string }>;
  }>;
};
const handoff = JSON.parse(fs.readFileSync(new URL("../../../testdata/selection-proof-v1.json", import.meta.url), "utf8"));
const profile = readSelection(handoff.selection);

for (const item of fixture.pilot_holds.filter((row) => /^H0[3-6]$/.test(row.id))) {
  test(item.id + " extra pilot eligibility applies to the exact input bound", () => {
    assert.equal(maxBillableInputTokens(item.serialized_body_bytes), item.input_bound);
    for (const [model, expectation] of Object.entries(item.expected)) {
      const provider = model.startsWith("claude-") ? "anthropic" : "openai";
      assert.deepEqual(pilotExclusions(provider, 32768, item.input_bound, item.requested_max_output, item.kind),
        expectation.exclusion ? [expectation.exclusion] : []);
    }
  });
}

for (const item of fixture.routing) {
  test(item.id + " strict CLI eligibility uses the shared workload", () => {
    const workload = { ...fixture.workloads.find((w) => w.id === item.workload)!, cache_write: 0 };
    const ids = fixture.offers.filter((offer) => !exclusions({
      ...offer, reachable: true, expires_at_unix: 300, ...item.synthetic_overrides[offer.service_id],
    }, item.requirements, workload, item.synthetic_overrides.clock_offset_seconds ?? 0).length).map((r) => r.service_id);
    assert.deepEqual(ids, item.expected_eligible_service_ids);
  });
}

test("workload pricing, cold cache and integer charge vectors", () => {
  for (const example of fixture.workloads) {
    const workload = { ...example, cache_write: 0 };
    for (const offer of fixture.offers) {
      const expected = example.fresh_channel_estimates[offer.service_id];
      if (expected.nanodollars === undefined) {
        assert.deepEqual(exclusions({ ...offer, expires_at_unix: 300, reachable: true }, {}, workload, 0),
          expected.all_exclusions);
      } else assert.equal(quote(workload, offer.pricing_nusd).expected, BigInt(expected.nanodollars));
    }
  }
  const warm = quote({ ...fixture.workloads[2], cache_write: 0 }, fixture.offers[1].pricing_nusd);
  assert.deepEqual(warm, { expected: 9_500_000n, cold: 14_750_000n });
  for (const item of fixture.meter) {
    const [input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens] = item.usage;
    assert.equal(turnNanodollars({ input_tokens, cache_read_tokens, cache_write_tokens, output_tokens, reasoning_tokens },
      item.rates), BigInt(item.turn_nusd));
  }
  const pricing = fixture.meter.at(-1)!.rates;
  assert.equal(maximumStroops(pricing, 1000, 50), 1400n);
  assert.equal(maximumStroops(pricing, 1001, 50), 1927n);
  assert.equal(maximumStroops({ ...pricing, cache_read: 200 }, 1001, 50), 2227n);
});

test("strict profile and offline handoff bind exact terms, readers and public seller signature", () => {
  const receipt = readReceipt(handoff.proof.receipts[0].receipt);
  assert.ok(verifyReceipt(receipt));
  assert.equal(receipt.seller_ed25519_pk, profile.sellers[0].seller_id);
  assert.equal(receipt.service_id, profile.service_id);
  assert.ok(receipt.request_id.startsWith("sct_" + profile.selection_id + "_curl_"));
  assert.ok(!verifyReceipt({ ...receipt, turn_nusd: "1" }));
  const hosted = { ...profile.sellers[0], seller_id: "e".repeat(64), processors: ["seller", "hosted", "example"],
    offering: { ...profile.sellers[0].offering, aliases: ["starcast/hosted/example/" + profile.service_id] } };
  assert.equal(readSelection({ ...profile, sellers: [hosted] }).sellers.length, 1);
  for (const change of [
    { sellers: [] }, { sellers: [...profile.sellers, ...profile.sellers] },
    { sellers: [...profile.sellers, hosted] }, { max_turn_stroops: "0" }, { daily_budget_stroops: "0" },
    { sellers: [{ ...profile.sellers[0], processors: ["seller"] }] },
    { network: "stellar-mainnet" }, { extra: true }, { required: { ...profile.required, encrypted: false } },
    { max_output_tokens: 1 }, { workload: { ...profile.workload, cache_write: 500, cached_included: 501 } },
    { required: { ...profile.required, retention: "none" } }, { max_turn_stroops: 20000 },
  ]) assert.throws(() => readSelection({ ...profile, ...change }));
  const readers = (...aliases: string[]) => processorsFor({ service_id: "foo", aliases });
  assert.deepEqual(readers("starcast/hosted/acme/foo"), ["seller", "hosted", "acme"]);
  assert.deepEqual(readers("starcast/local/foo"), ["seller", "local"]);
  assert.deepEqual(readers(), ["seller", "unknown"]);
  assert.throws(() => readers("starcast/hosted/acme/foo", "starcast/local/foo"));
  assert.throws(() => readers("starcast/hosted/Unknown/foo"));
  assert.throws(() => readers("starcast/hosted/acme/model"));
  assert.throws(() => readers("starcast/local/bar"));
});

for (const total of [101, 1_001]) {
  test("stable full catalog across " + total + " rows, invalidation, renewal and a last-page price", async (t) => {
    const signer = Ed25519Signer.random();
    const now = Math.floor(Date.now() / 1000);
    const row = (i: number, age = 5) => {
      const base = profile.sellers[0].offering;
      const offering = { ...base, service_id: "service-" + i,
        pricing_nusd: { ...base.pricing_nusd, input: i === total - 1 ? 1 : 80 } };
      const manifest = signManifest(signer, {
        manifest_version: 2, seller_address: signer.stellarAddress, seller_ed25519_pk: signer.publicKeyHex,
        settlement_chains: ["stellar-testnet"], endpoint_mode: "tunnel", tunnel_id: tunnelIdFor(signer.publicKeyHex),
        endpoint_url: null, offerings: [offering], issued_at_unix: now - age, ttl_sec: 300,
      });
      return { seller_id: signer.publicKeyHex, offering, manifest };
    };
    const rows = Array.from({ length: total }, (_, i) => row(i));
    rows[total - 2] = row(0, 1);
    let resets = 0;
    const server = http.createServer((req, res) => {
      const params = new URL(req.url!, "http://localhost").searchParams;
      const offset = Number(params.get("cursor") ?? 0);
      if (offset && !resets++) { res.writeHead(409).end(); return; }
      const end = Math.min(total, offset + 100);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        snapshot_id: "stable", generated_at_unix: now, expires_at_unix: now + 120,
        total, offset, next_cursor: end < total ? String(end) : null, complete: end === total,
        settlement_chain: "stellar-testnet", offerings: rows.slice(offset, end),
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => { server.close(); });
    const discovery = new DirectoryDiscoveryAdapter("http://127.0.0.1:" + (server.address() as AddressInfo).port);
    const { candidates, coverage } = await discovery.catalog({});
    assert.equal(coverage.status, "complete");
    assert.equal(coverage.received, total);
    assert.equal(candidates.length, total - 1);
    assert.equal(candidates[0].manifest.issued_at_unix, now - 1);
    assert.equal(Math.min(...candidates.map((c) => c.offering.pricing_nusd.input)), 1);
    assert.ok(resets >= 2);
  });
}
