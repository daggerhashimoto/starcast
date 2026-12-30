import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalHashHex } from "@starcast/protocol";
import type { Attempt } from "../src/lib/activity.js";
import { DirectoryClient } from "../src/lib/directory.js";
import { type OfferingSpec } from "../src/lib/manifest.js";
import { serviceTier } from "../src/lib/market.js";
import { ZERO_USAGE } from "../src/lib/metering.js";
import { compareBills, exportComparison, readPriceHistory, referenceRates } from "../src/lib/price_history.js";
import { FakeTestnet, config } from "./testnet.js";
import { MODEL, offering } from "./support.js";

const time = 1_800_000_000;
const local: OfferingSpec = { ...offering, aliases: ["starcast/local/" + MODEL] };
function fixture() {
  const net = new FakeTestnet();
  const seller = net.addSeller();
  const sellerPk = seller.signer.publicKeyHex;
  const publication = (revision: number, observed: number, input = 80, spec: OfferingSpec = local) => {
    const manifest = seller.manifest({ issued_at_unix: observed - 1, ttl_sec: 300,
      offerings: [{ ...spec, pricing_nusd: { ...spec.pricing_nusd, input } }] });
    return { revision, observed_at_unix: observed, manifest, manifest_digest: canonicalHashHex(manifest),
      issued_at_unix: manifest.issued_at_unix, expires_at_unix: observed + 299, seller_id: sellerPk, service_id: MODEL };
  };
  const history = (observations: unknown[]) => ({ generated_at_unix: time, service_id: MODEL, observations,
    settlement_chain: config.chain, source: "signed_publications", truncated: false, next_before: null });
  return { publication, sellerPk, history, net };
}

test("signed changes have exclusive validity windows, no inferred renewals, no overlap or same-seller comparisons", async () => {
  const { publication, sellerPk, history } = fixture();
  const calls: URLSearchParams[] = [];
  const result = await readPriceHistory(config, async path => {
    const params = new URL(path, config.directoryUrl).searchParams;
    calls.push(params);
    return params.has("before") ? history([publication(2, time - 500), publication(1, time - 600, 120)]) :
      { ...history([publication(3, time - 60, 30)]), next_before: 3 };
  }, MODEL, sellerPk, time * 1000);
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.get("model"), MODEL);
  assert.equal(calls[1]!.get("seller_id"), sellerPk);
  assert.equal(calls[1]!.get("before"), "3");
  const rates = referenceRates(result, sellerPk);
  assert.equal(rates.length, 3);
  assert.equal(rates[2]!.validUntil, rates[1]!.validFrom);
  assert.ok(rates[1]!.validUntil < rates[0]!.validFrom);
  const entry: Attempt = { requestId: "sample", client: "web", stage: "authorized", source: "chat", serviceId: MODEL,
    sellerPk: "f".repeat(64), startedAt: (time - 500) * 1000, encrypted: true, responseChecked: true,
    processors: "Local processing declared", tier: serviceTier(local, true), partial: false,
    bill: { usage: { ...ZERO_USAGE, input_tokens: 100 }, pricing: local.pricing_nusd, turnNusd: "8000",
      cumulativeStroops: "80", seq: "1", receiptHash: "0".repeat(64) } };
  const compared = compareBills([entry, { ...entry, startedAt: time * 1000 },
    { ...entry, sellerPk }, { ...entry, startedAt: (time - 90) * 1000 }, { ...entry, tier: "different" },
    { ...entry, serviceId: "not/same" }, { ...entry, stage: "disputed" }], result, sellerPk);
  assert.equal(compared.total, 5);
  assert.equal(compared.matched, 2);
  assert.equal(compared.baseline, 11_000n);
  assert.equal(compared.difference, -5_000n);
  assert.equal(compared.basisPoints, -4545n);
  assert.deepEqual(compared.excluded, { same_seller: 1, missing_tier: 0, other_tier: 1, no_rate: 1, overlap: 0, zero: 0 });
  const report = JSON.parse(exportComparison(result, compared));
  assert.equal(report.basis_points, "-4545");
  assert.equal(report.reference_minus_actual_nusd, "-5000");
  assert.equal(report.references.length, 2);
  assert.ok(!JSON.stringify(report).includes(sellerPk));
  assert.equal(JSON.parse(exportComparison(result, compareBills([], result, sellerPk))).basis_points, null);
  assert.equal(compareBills([{ ...entry, tier: "other" }], result, sellerPk).basisPoints, null);
});

test("history will not make expired prices callable, trust an unsigned edit or infer a processing route", async () => {
  const { publication, sellerPk, history, net } = fixture();
  const record = publication(1, time - 400);
  const client = new DirectoryClient(config, async () => Response.json(history([record])), () => time * 1000);
  const saved = await client.getHistory(MODEL, sellerPk);
  assert.ok(saved.rows[0]!.expires < time);
  assert.ok(!("isReachable" in saved.rows[0]!));
  const unknown = await readPriceHistory(config, async () => history([publication(1, time, 80, offering)]), MODEL, sellerPk, time * 1000);
  assert.deepEqual(referenceRates(unknown, sellerPk), []);
  const bad = { ...record.manifest, ttl_sec: 301 };
  for (const payload of [history([{ ...record, manifest: bad, manifest_digest: canonicalHashHex(bad) }]),
    history([{ ...record, seller_id: "f".repeat(64) }]), history([{ ...record, expires_at_unix: time + 90 }]),
    history([{ ...record, observed_at_unix: time }]), history([{ ...record, manifest_digest: "e".repeat(64) }]),
    history([record, record]), { ...history([record]), settlement_chain: "stellar-mainnet" },
    { ...history([record]), generated_at_unix: time - 200 }, { ...history([]), next_before: 9 }]) {
    await assert.rejects(readPriceHistory(config, async () => payload, MODEL, sellerPk, time * 1000));
  }
  const live = await new DirectoryClient(config, net.fetch).getHistory(MODEL, sellerPk);
  assert.equal(live.rows.length, 1);
});
