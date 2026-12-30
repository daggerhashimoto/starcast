/** Entirely synthetic local review evidence. No customer identifier, attestation or purchase is real. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { consentDigest, evaluate, reviewFile } from "./managed-readiness.mjs";

const ref = () => randomBytes(32).toString("hex");
const now = Math.floor(Date.now() / 1000);
function synthetic() {
  const row = {
    version: 1, project_ref: ref(), model_set_ref: ref(), terms_ref: ref(), processor_revision: 1,
    processors: ["gateway", "seller", "upstream"].map((role) => ({ role, ref: ref(), reads_plaintext: true, retention_days: 2 })),
    customers: [],
    funding: {
      kind: "separate_managed_balance", account_ref: ref(), personal_delegation: false, cap_stroops: "100000",
      committed_stroops: "40000", held_stroops: "60000", unreconciled_stroops: "0",
      accounting_ref: ref(), refund_drill_ref: ref(), refunds_to_original_source: true,
    },
    owners: { custody: ref(), operations: ref(), compliance: ref(), losses: ref(), refunds: ref() },
    controls: {
      provider_terms_ref: ref(), compliance_review_ref: ref(), kill_switch_ref: ref(), stops_new_spend: true,
      preserves_exits: true, reviewed_at_unix: now - 20, expires_at_unix: now + 3600,
    },
  };
  row.customers.push({
    customer_ref: ref(), purchase_intent_ref: ref(), consent_ref: ref(), requires_hosted: true, accepts_plaintext: true,
    terms_digest: consentDigest(row), revoked: false, accepted_at_unix: now - 1, expires_at_unix: now + 600,
  });
  return row;
}

test("even a complete managed access review never grants funding or hosted access", () => {
  const row = synthetic();
  const result = evaluate(row, now);
  assert.deepEqual(result, {
    status: "manual_review_required", blockers: [], hosted_allowed: false, funding_allowed: false,
    processors: 3, plaintext_processors: 3, customers_with_current_consent: 1,
  });
  assert.doesNotMatch(JSON.stringify(result), /[a-f0-9]{64}/);
  row.customers.push({ ...row.customers[0], customer_ref: ref() });
  assert.deepEqual(evaluate(row, now).blockers, ["duplicate_customer_evidence"]);
  assert.equal(evaluate(row, now).customers_with_current_consent, 1);
});

test("a new recipient, terms, spending authority, revocation or expiration invalidates old consent", () => {
  for (const change of [
    (r) => { r.processors[2].ref = ref(); }, (r) => { r.processors[2].retention_days++; },
    (r) => { r.processor_revision++; }, (r) => { r.model_set_ref = ref(); },
    (r) => { r.funding.cap_stroops = "120000"; }, (r) => { r.funding.account_ref = ref(); },
    (r) => { r.customers[0].requires_hosted = false; }, (r) => { r.customers[0].accepts_plaintext = false; },
    (r) => { r.customers[0].revoked = true; }, (r) => { r.customers[0].expires_at_unix = now; },
  ]) {
    const row = synthetic();
    change(row);
    const result = evaluate(row, now);
    assert.equal(result.customers_with_current_consent, 0);
    assert.ok(result.blockers.includes("demand_or_consent_unproven"));
  }
});

test("missing evidence, personal delegation, budget drift and an untested exit all block review", () => {
  for (const change of [
    (r) => { r.customers = []; }, (r) => { r.funding.personal_delegation = true; },
    (r) => { r.funding.kind = "personal"; }, (r) => { r.funding.held_stroops = "60001"; },
    (r) => { r.funding.committed_stroops = "0.5"; }, (r) => { r.funding.unreconciled_stroops = "1"; },
    (r) => { delete r.owners.losses; }, (r) => { delete r.owners.compliance; }, (r) => { delete r.owners.operations; },
    (r) => { r.controls.preserves_exits = false; }, (r) => { r.controls.stops_new_spend = false; },
    (r) => { r.controls.expires_at_unix = now; }, (r) => { r.controls.provider_terms_ref = null; },
    (r) => { r.funding.refunds_to_original_source = false; }, (r) => { r.processors[0].reads_plaintext = false; },
  ]) {
    const row = synthetic();
    change(row);
    assert.equal(evaluate(row, now).status, "blocked");
  }
});

test("only a private regular file is accepted and no customer material is echoed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "starcast-review-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const file = join(dir, "local.json");
  writeFileSync(file, JSON.stringify(synthetic()), { mode: 0o600 });
  assert.equal(reviewFile(file).status, "manual_review_required");
  symlinkSync(file, join(dir, "link"));
  assert.equal(reviewFile(join(dir, "link")).status, "blocked");
  chmodSync(file, 0o644);
  assert.equal(reviewFile(file).status, "blocked");
  chmodSync(file, 0o600);
  for (const content of [JSON.stringify({ ...synthetic(), contact: "synthetic private detail" }), "synthetic private detail"]) {
    writeFileSync(file, content);
    const report = reviewFile(file);
    assert.equal(report.status, "blocked");
    assert.doesNotMatch(JSON.stringify(report), /private detail/);
  }
});
