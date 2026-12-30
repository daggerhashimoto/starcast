#!/usr/bin/env node
/** Offline product review only. No network, wallet, approval code or customer names. */

import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { canonicalHashHex } from "../packages/starcast-protocol/dist/index.js";

const reference = (value) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value);
const integer = (n) => Number.isSafeInteger(n) && n > 0;
const amount = (s) => typeof s === "string" && /^(?:0|[1-9][0-9]{0,37})$/.test(s);
const exact = (item, fields) => {
  const names = fields.split(" ");
  return !!item && typeof item === "object" && !Array.isArray(item) &&
    Object.keys(item).length === names.length && names.every((name) => Object.hasOwn(item, name));
};
const blocked = (reason) => ({
  status: "blocked", hosted_allowed: false, funding_allowed: false, blockers: [reason],
  customers_with_current_consent: 0, processors: 0, plaintext_processors: 0,
});

/** Consent binds the ordered chain, funding authority, exact project, model set and written terms. */
export function consentDigest(row) {
  const { project_ref, model_set_ref, processor_revision, processors, terms_ref, funding } = row;
  const { kind, account_ref, cap_stroops, personal_delegation, refunds_to_original_source } = funding;
  return canonicalHashHex({
    project_ref, model_set_ref, processor_revision, processors, terms_ref,
    kind, account_ref, cap_stroops, personal_delegation, refunds_to_original_source,
  });
}

function findings(row, now) {
  if (!exact(row, "version project_ref model_set_ref terms_ref processor_revision processors customers funding owners controls") ||
      row.version !== 1 || !integer(now) || !reference(row.project_ref) || !reference(row.model_set_ref) ||
      !reference(row.terms_ref)) return blocked("invalid_scope");
  const reasons = new Set();
  const { processors, customers, funding, owners, controls } = row;
  if (!integer(row.processor_revision) || !Array.isArray(processors) || processors.length < 2 ||
      !processors.every((p, i) => exact(p, "ref role reads_plaintext retention_days") && reference(p.ref) &&
        p.role === (i === 0 ? "gateway" : i === 1 ? "seller" : "upstream") && typeof p.reads_plaintext === "boolean" &&
        Number.isSafeInteger(p.retention_days) && p.retention_days >= 0) ||
      !processors[0].reads_plaintext || !processors[1].reads_plaintext ||
      new Set(processors.map((p) => p.ref)).size !== processors.length) return blocked("invalid_processor_chain");
  if (!exact(funding, "kind account_ref personal_delegation cap_stroops committed_stroops held_stroops unreconciled_stroops accounting_ref refund_drill_ref refunds_to_original_source")) {
    return blocked("invalid_funding");
  }
  if (funding.kind !== "separate_managed_balance" || funding.personal_delegation !== false ||
      !reference(funding.account_ref)) reasons.add("separate_funding_required");
  const values = [funding.cap_stroops, funding.committed_stroops, funding.held_stroops];
  if (!values.every(amount) || BigInt(values[0]) <= 0n || BigInt(values[1]) + BigInt(values[2]) > BigInt(values[0])) {
    reasons.add("invalid_exposure");
  }
  if (funding.unreconciled_stroops !== "0" || !reference(funding.accounting_ref)) reasons.add("accounting_unresolved");
  if (!reference(funding.refund_drill_ref) || funding.refunds_to_original_source !== true) reasons.add("refund_path_unproven");
  if (!exact(owners, "operations custody losses compliance refunds") || !Object.values(owners).every(reference)) {
    reasons.add("ownership_unresolved");
  }
  if (!exact(controls, "provider_terms_ref compliance_review_ref kill_switch_ref stops_new_spend preserves_exits reviewed_at_unix expires_at_unix") ||
      !reference(controls.provider_terms_ref) || !reference(controls.compliance_review_ref) ||
      !reference(controls.kill_switch_ref) || controls.stops_new_spend !== true || controls.preserves_exits !== true ||
      !integer(controls.reviewed_at_unix) || controls.reviewed_at_unix > now ||
      !integer(controls.expires_at_unix) || controls.expires_at_unix <= now) reasons.add("controls_unproven");
  const digest = consentDigest(row);
  const current = new Set();
  const consents = new Set();
  if (!Array.isArray(customers) || !customers.length) return blocked("no_customer_evidence");
  for (const c of customers) {
    if (!exact(c, "customer_ref purchase_intent_ref consent_ref requires_hosted accepts_plaintext terms_digest revoked accepted_at_unix expires_at_unix") ||
        !reference(c.customer_ref) || !reference(c.purchase_intent_ref) || !reference(c.consent_ref) ||
        c.requires_hosted !== true || c.accepts_plaintext !== true || c.terms_digest !== digest || c.revoked !== false ||
        !integer(c.accepted_at_unix) || c.accepted_at_unix > now || !integer(c.expires_at_unix) || c.expires_at_unix <= now) {
      reasons.add("demand_or_consent_unproven");
    } else if (current.has(c.customer_ref) || consents.has(c.consent_ref)) {
      reasons.add("duplicate_customer_evidence");
    } else {
      current.add(c.customer_ref);
      consents.add(c.consent_ref);
    }
  }
  return {
    status: reasons.size ? "blocked" : "manual_review_required", hosted_allowed: false, funding_allowed: false,
    blockers: [...reasons].sort(), customers_with_current_consent: current.size,
    processors: processors.length, plaintext_processors: processors.filter((p) => p.reads_plaintext).length,
  };
}

export function evaluate(input, now = Math.floor(Date.now() / 1000)) {
  try { return findings(input, now); } catch { return blocked("invalid_evidence"); }
}

export function reviewFile(file) {
  try {
    const info = lstatSync(file);
    if (!info.isFile() || info.size > 256 * 1024 || (info.mode & 0o077) !== 0) return blocked("private_file_required");
    return evaluate(JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return blocked("unreadable_evidence");
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const result = process.argv.length === 4 && process.argv[2] === "--evidence"
    ? reviewFile(process.argv[3]) : blocked("explicit_evidence_file_required");
  console.log(JSON.stringify(result));
  if (result.status === "blocked") process.exitCode = 1;
}
