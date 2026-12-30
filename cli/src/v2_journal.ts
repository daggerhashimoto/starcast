/** Commit the difference of cumulative channel ceilings exactly once. A transport failure,
 * client cancellation or process restart cannot prove that the seller incurred no cost. */
import { StrKey } from "@stellar/stellar-sdk";
import { channelStoreKey } from "./v2_channel.js";
import type { SettlementAdapter } from "./v2_settlement.js";
import {
  type Decision, type Selection, decisionTrace, evaluate,
} from "./v2_market.js";
import { MarketError, MarketStore, dayOf, randomHex } from "./v2_market_store.js";
import { type CanonicalInferRequest, type SignedReceipt, readReceipt, verifyReceipt } from "./v2_protocol.js";
import { type Actor, type Principal, type Tool, Workspace } from "./v2_workspace.js";
import { MAX_I128, canonicalHashHex, nanodollarsToStroopsCeil, readDecimal, turnNanodollars } from "./v2_wire.js";

export interface StrictRequest {
  principal: Principal;
  logicalId: string;
  fingerprint: string;
  test: boolean;
  pinnedSeller?: string;
  lockLimit?: { increment: bigint; total: bigint };
}

interface LedgerRow {
  tool: string;
  project: string;
  day: string;
  billing: "held" | "unresolved" | "checked" | "released";
  maximum: string;
  actual: string | null;
}

interface Attempt extends LedgerRow {
  id: string; seller: string; channel: string | null; service: string; client: Tool["client"];
  profile_id: string; started: number; sent: number | null; finished: number | null;
  first_delta: number | null; test: number; delivery: string; verified: number | null;
  seq: string | null; turn_nusd: string | null; cumulative: string | null; proof: string | null;
  input_bound: number; output_bound: number; estimate_nusd: string; trace: string; reason: string | null;
  rates: string | null; usage: string | null; reserved: string | null; increment: string | null;
  retain_proof: number; bill_digest: string | null;
}

type Scope = "authority" | "project" | "tool";
interface Totals {
  limit: bigint;
  checked: bigint;
  held: bigint;
  remaining: bigint;
}

function denied(code: string, status = 429): never {
  throw new MarketError(code, ({
    rate_limited: "This key reached its calls-per-minute limit.",
    concurrency: "This key has too many active requests. Check pending requests.",
    daily_budget: "The maximum charge exceeds the remaining UTC allowance, including unresolved holds.",
    turn_cap: "This request exceeds the approved maximum. Review the workload and limits.",
    repeated_request: "This request was already admitted. Check Activity before starting a new one.",
    parameters_changed: "This idempotency key belongs to different request parameters.",
    clock_regressed: "The UTC clock moved backwards. Check the time before buying.",
    interrupted: "Delivery stopped. The charge may still arrive. Check Activity before retrying.",
    stale_policy: "Refresh the signed terms and review your profile before buying.",
  } as Record<string, string>)[code] ?? "Check the request in Activity.", status);
}

export function testPrefix(profile: Selection, client: Tool["client"]): string {
  return "sct_" + profile.selection_id + "_" + client + "_";
}

export function requestId({ principal: { tool }, test }: StrictRequest): string {
  return test ? testPrefix(tool.profile, tool.client) + randomHex(7) : randomHex(12);
}

export class BudgetJournal {
  readonly workspace: Workspace;

  constructor(
    readonly db: MarketStore, readonly profile: Selection | null,
    private readonly now: () => number = Date.now, private readonly keepProof = true,
  ) {
    this.workspace = new Workspace(db, now);
  }

  /** Called only after authentication, with the exact local request. Store keyed digests only. */
  identity(principal: Principal, body: unknown, idempotency?: string, test = false): StrictRequest {
    if (idempotency !== undefined && !/^[A-Za-z0-9._:-]{1,128}$/.test(idempotency)) {
      throw new MarketError("invalid_idempotency", "Use a short opaque Idempotency-Key.", 400);
    }
    return {
      principal, test,
      logicalId: this.db.digest("logical", idempotency ?? randomHex()),
      fingerprint: this.db.digest("request", JSON.stringify(body)),
    };
  }

  balances(tool: Tool, now = this.now()): Record<Scope, Totals> {
    const day = dayOf(now);
    const project = this.workspace.project(tool.project, true);
    const limit = BigInt(tool.profile.daily_budget_stroops);
    const total = (limit: bigint): Totals => ({ limit, held: 0n, checked: 0n, remaining: limit });
    const balances = {
      authority: total(limit),
      project: total(project.daily === "profile" ? limit : BigInt(project.daily)),
      tool: total(BigInt(tool.daily)),
    };
    const rows = this.db.rows<LedgerRow>(`SELECT tool,project,day,billing,maximum,actual FROM attempts
      WHERE day=? OR billing IN ('held','unresolved')`, day);
    for (const row of rows) {
      if (row.billing === "released") continue;
      const bound = readDecimal(row.maximum, "hold", MAX_I128);
      const actual = row.billing === "checked" ? readDecimal(row.actual, "charge", bound) : 0n;
      const charge = (scope: Totals) => {
        if (row.billing === "checked") scope.checked += actual;
        else scope.held += bound;
        scope.remaining = scope.limit - scope.held - scope.checked;
      };
      charge(balances.authority);
      if (row.project === tool.project) charge(balances.project);
      if (row.tool === tool.id) charge(balances.tool);
    }
    return balances;
  }

  /** Preview and admission count the same attempts, including those made before a key rotation. */
  remainingCalls(tool: Tool, now = this.now()): number {
    const used = this.db.one<{ n: number }>(
      "SELECT COUNT(*) AS n FROM attempts WHERE tool=? AND started>=?", tool.id, now - 60_000)!.n;
    return Math.max(0, tool.rpm - used);
  }

  /** The clock cannot be wound back to obtain a second daily allowance. */
  #window(now: number): string {
    const day = dayOf(now);
    const state = this.db.one<{ latest_day: string }>("SELECT latest_day FROM authority");
    if (!state || day < state.latest_day) denied("clock_regressed", 503);
    if (day > state.latest_day) this.db.run("UPDATE authority SET latest_day=?", day);
    return day;
  }

  reserve(
    request: StrictRequest, canonical: CanonicalInferRequest, chosen: Decision, trace: ReturnType<typeof decisionTrace>,
  ): void {
    const { principal, logicalId, fingerprint } = request;
    const { tool } = principal;
    const { profile } = tool;
    const admitted = this.db.transaction(() => {
      const now = this.now();
      const day = this.#window(now);
      this.workspace.recheck(principal);
      if (!this.profile || canonicalHashHex(profile) !== canonicalHashHex(this.profile)) denied("stale_policy", 403);
      const decision = evaluate(chosen.candidate, profile, canonical, now / 1000);
      if (decision.excluded.length || decision.maximum !== chosen.maximum) denied("stale_policy", 403);
      const { maximum, inputBound, candidate } = decision;
      const previous = this.db.one<{ fingerprint: string; billing: string }>(
        "SELECT fingerprint,billing FROM attempts WHERE tool=? AND logical_id=? ORDER BY rowid DESC LIMIT 1", tool.id, logicalId);
      if (previous && previous.fingerprint !== fingerprint) denied("parameters_changed", 422);
      if (previous && previous.billing !== "released") denied("repeated_request", 422);
      // SDKs may retry a failed transport without an idempotency key. Never redispatch an
      // identical ambiguous request on this key while we are waiting for its bill.
      if (this.db.one(`SELECT 1 FROM attempts WHERE tool=? AND fingerprint=? AND billing='unresolved'
        AND delivery IN ('interrupted','stopped')`, tool.id, fingerprint)) denied("interrupted", 422);
      if (!this.remainingCalls(tool, now)) denied("rate_limited");
      const active = this.db.one<{ n: number }>(
        "SELECT COUNT(*) AS n FROM attempts WHERE tool=? AND delivery IN ('pending','sent','streaming')", tool.id)!.n;
      if (active >= tool.concurrent) denied("concurrency");
      if (maximum > BigInt(profile.max_turn_stroops)) denied("turn_cap", 403);
      const blocked = Object.values(this.balances(tool, now)).some((scope) => maximum > scope.remaining);
      this.db.alert(tool.project, tool.id, "budget_blocked", blocked, now, maximum);
      if (blocked) return false;
      this.db.alert(tool.project, tool.id, "no_coverage", false, now);
      this.db.run(`INSERT INTO attempts (id,tool,project,logical_id,fingerprint,day,started,seller,service,
        client,profile_id,maximum,estimate_nusd,input_bound,output_bound,trace,billing,delivery,test,retain_proof,generation)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'held','pending',?,?,?)`,
        canonical.request_id, tool.id, tool.project, logicalId, fingerprint, day, now, candidate.seller_id,
        profile.service_id, tool.client, profile.selection_id, maximum.toString(), decision.expected.toString(),
        inputBound, canonical.max_output_tokens, JSON.stringify(trace), Number(request.test), Number(this.keepProof), tool.generation);
      this.db.run("UPDATE tools SET used=? WHERE id=?", now, tool.id);
      this.db.audit(tool.project, tool.id, "hold", canonical.request_id, undefined, now);
      return true;
    });
    if (!admitted) denied("daily_budget");
  }

  /** Durable before calling fetch. From here on a missing answer must stay reserved. */
  dispatch(principal: Principal, id: string, channel: string, increment: bigint, reserved: bigint): void {
    this.db.transaction(() => {
      const now = this.now();
      this.#window(now);
      this.workspace.recheck(principal);
      if (Object.values(this.balances(principal.tool, now)).some((s) => s.remaining < 0n)) denied("daily_budget");
      const changed = this.db.run(`UPDATE attempts SET sent=?,channel=?,increment=?,reserved=?,
        delivery='sent',billing='unresolved' WHERE id=? AND tool=? AND billing='held'`,
        now, channel, increment.toString(), reserved.toString(), id, principal.tool.id);
      if (changed !== 1) denied("repeated_request", 422);
      this.db.audit(principal.tool.project, principal.tool.id, "dispatched", id, undefined, now);
    });
  }

  delta(id: string): void {
    this.db.run("UPDATE attempts SET delivery='streaming',first_delta=? WHERE id=? AND first_delta IS NULL", this.now(), id);
  }

  /** Only an authenticated refusal before execution may release a request after dispatch. */
  stop(id: string, reason: "refused" | "interrupted" | "cancelled" | "before_dispatch"): void {
    this.db.transaction(() => {
      const row = this.db.one<Attempt>("SELECT * FROM attempts WHERE id=?", id);
      if (!row || row.finished !== null) return;
      const now = this.now();
      const release = row.billing === "held" || (reason === "refused" && row.billing === "unresolved" && !row.first_delta);
      const delivery = row.first_delta === null ? "stopped" : "interrupted";
      this.db.run("UPDATE attempts SET finished=?,delivery=?,billing=?,reason=? WHERE id=?",
        now, delivery, release ? "released" : row.billing, reason, id);
      this.db.audit(row.project, row.tool, release ? "released" : delivery, id, reason, now);
      if (!release && row.billing === "unresolved") this.db.alert(row.project, row.tool, "unknown_charge", true, now);
    });
  }

  /** Call only from the exclusive channel owner after restart. No inferred release on a crash. */
  recover(): void {
    this.db.transaction(() => {
      this.db.run(`UPDATE attempts SET delivery=CASE WHEN first_delta IS NULL THEN 'stopped' ELSE 'interrupted' END,
        reason='restart',finished=? WHERE finished IS NULL`, this.now());
      for (const row of this.db.rows<LedgerRow>("SELECT DISTINCT project,tool FROM attempts WHERE billing IN ('held','unresolved')")) {
        this.db.alert(row.project, row.tool, "unknown_charge", true, this.now());
      }
    });
  }

  /** Called from BuyerChannel once a receipt passed all local checks, including sequence and total.
   * This is equally important for a later voucher_required/close response and an out-of-order bill. */
  checked(receipt: SignedReceipt): void {
    const now = this.now();
    this.db.transaction(() => {
      const row = this.db.one<Attempt>("SELECT * FROM attempts WHERE id=?", receipt.request_id);
      if (!row) return;
      const prior = BigInt(receipt.cumulative_nusd) - BigInt(receipt.turn_nusd);
      if (prior < 0n || row.seller !== receipt.seller_ed25519_pk || row.channel !== receipt.channel_id ||
          row.service !== receipt.service_id || !verifyReceipt(receipt) ||
          turnNanodollars(receipt.usage, receipt.pricing_nusd) !== BigInt(receipt.turn_nusd) ||
          nanodollarsToStroopsCeil(BigInt(receipt.cumulative_nusd)) !== BigInt(receipt.cumulative_amount_stroops)) {
        throw new Error("The receipt does not match the held request.");
      }
      const actual = BigInt(receipt.cumulative_amount_stroops) - nanodollarsToStroopsCeil(prior);
      const digest = this.db.digest("bill", canonicalHashHex(receipt));
      if (actual > BigInt(row.maximum) || row.billing === "released" || row.billing === "held") {
        throw new Error("The checked charge exceeds its hold.");
      }
      if (row.billing === "checked") {
        if (receipt.seq !== row.seq || actual.toString() !== row.actual || row.bill_digest !== digest) {
          throw new Error("Conflicting receipt.");
        }
        return;
      }
      let proof: string | null = null;
      if (this.keepProof && row.retain_proof) {
        try { proof = this.db.seal("receipt/" + row.id, JSON.stringify(receipt)); }
        catch { /* Only the metadata below survives an encryption failure. */ }
      }
      this.db.run(`UPDATE attempts SET billing='checked',seq=?,actual=?,turn_nusd=?,cumulative=?,usage=?,rates=?,proof=?,bill_digest=?
        WHERE id=?`, receipt.seq, actual.toString(), receipt.turn_nusd, receipt.cumulative_amount_stroops,
        JSON.stringify(receipt.usage), JSON.stringify(receipt.pricing_nusd), proof, digest, row.id);
      this.db.audit(row.project, row.tool, "checked", row.id, undefined, now);
      if (!this.db.one("SELECT 1 FROM attempts WHERE tool=? AND billing IN ('held','unresolved') AND finished IS NOT NULL", row.tool)) {
        this.db.alert(row.project, row.tool, "unknown_charge", false, now);
      }
    });
  }

  delivered(id: string): void {
    this.db.run("UPDATE attempts SET delivery='complete',finished=? WHERE id=? AND finished IS NULL", this.now(), id);
  }

  /** No guesses based on a timeout, missing RPC history, or the account-wide lock count. A closed
   * channel can no longer settle another receipt, and its known last voucher must match our journal. */
  async reconcile(actor: Actor, buyer: SettlementAdapter, apply: boolean) {
    this.workspace.assert(actor, [], true);
    if (channelStoreKey(buyer) !== this.db.id) throw new MarketError("wrong_authority", "Use this store's original CLI wallet.");
    const rows = this.db.rows<Attempt>(`SELECT * FROM attempts WHERE project=? AND finished IS NOT NULL
      AND billing IN ('held','unresolved') ORDER BY started`, actor.project);
    const records = new Map<string, Awaited<ReturnType<SettlementAdapter["getChannel"]>>>();
    const resolved: { request_id: string; reason: string; maximum_stroops: string }[] = [];
    for (const row of rows) {
      let reason: string;
      if (row.billing === "held" && row.reason === "restart" && row.sent === null && row.channel === null) {
        // dispatch() must commit before the seller sees any request. recover() ran under the
        // exclusive buyer lease, so no old process can still dispatch this abandoned hold.
        reason = "never_dispatched";
      } else if (row.billing === "unresolved" && row.channel) {
        if (!records.has(row.channel)) records.set(row.channel, await buyer.getChannel(row.channel).catch(() => null));
        const record = records.get(row.channel);
        if (!record || record.status !== "closed" || record.channelIdHex !== row.channel ||
            record.buyer !== buyer.address || record.buyerPkHex !== buyer.signerPkHex ||
            record.seller !== StrKey.encodeEd25519PublicKey(Buffer.from(row.seller, "hex"))) continue;
        if (record.highestSeq !== 0n && !this.db.one(
          "SELECT 1 FROM attempts WHERE channel=? AND seq=? AND billing='checked'", row.channel, record.highestSeq.toString())) continue;
        reason = "closed_on_ledger";
      } else continue;
      if (apply) {
        const released = this.db.transaction(() => {
          const now = this.now();
          const changed = this.db.run("UPDATE attempts SET billing='released',reason=? WHERE id=? AND billing=?",
            reason, row.id, row.billing);
          if (!changed) return false;
          this.db.audit(row.project, actor.name, "released", row.id, reason, now);
          if (!this.db.one("SELECT 1 FROM attempts WHERE tool=? AND billing IN ('held','unresolved') AND finished IS NOT NULL", row.tool)) {
            this.db.alert(row.project, row.tool, "unknown_charge", false, now);
          }
          return true;
        });
        if (!released) continue;
      }
      resolved.push({ request_id: row.id, reason, maximum_stroops: row.maximum });
    }
    return { applied: apply, still_pending: rows.length - resolved.length, releasable: resolved };
  }

  /** A completion signal from an HTTP client alone cannot verify setup. */
  verifyTest(principal: Principal, id: string): SignedReceipt {
    this.workspace.recheck(principal);
    const row = this.db.one<Attempt>(`SELECT * FROM attempts WHERE id=? AND tool=? AND test=1 AND generation=?
      AND delivery='complete' AND billing='checked'`, id, principal.tool.id, principal.tool.generation);
    if (!row || !row.proof) throw new MarketError("proof_unavailable", "The test has no complete, checked receipt.");
    const receipt = this.#receipt(row);
    if (!id.startsWith(testPrefix(principal.tool.profile, principal.tool.client)) ||
        !["stop", "length", "tool_calls"].includes(receipt.finish_reason)) {
      throw new MarketError("test_failed", "The test did not finish successfully.");
    }
    this.db.run("UPDATE attempts SET verified=? WHERE id=?", this.now(), id);
    return receipt;
  }

  lastVerified(tool: Tool) {
    const row = this.db.one<Attempt>(`SELECT * FROM attempts WHERE tool=? AND generation=? AND test=1 AND delivery='complete'
      AND billing='checked' AND verified IS NOT NULL AND proof IS NOT NULL ORDER BY verified DESC,started DESC,rowid DESC LIMIT 1`,
      tool.id, tool.generation);
    if (!row?.verified || !row.id.startsWith(testPrefix(tool.profile, tool.client))) return null;
    const receipt = this.#receipt(row);
    if (!["stop", "length"].includes(receipt.finish_reason)) return null;
    return { request_id: row.id, at_ms: row.verified, client: tool.client };
  }

  #receipt(row: Attempt): SignedReceipt {
    const receipt = readReceipt(JSON.parse(this.db.unseal("receipt/" + row.id, row.proof!)));
    if (!verifyReceipt(receipt) || receipt.request_id !== row.id || receipt.channel_id !== row.channel ||
        receipt.seller_ed25519_pk !== row.seller || receipt.service_id !== row.service || receipt.seq !== row.seq ||
        this.db.digest("bill", canonicalHashHex(receipt)) !== row.bill_digest ||
        turnNanodollars(receipt.usage, receipt.pricing_nusd) !== BigInt(receipt.turn_nusd)) {
      throw new Error("This receipt no longer matches the journal.");
    }
    return receipt;
  }

  /** An offline comparison must still be backed by the original private, checked test bill. */
  measurement(id: string, profile: Selection, client: string) {
    if (this.db.gateway || profile.sellers.length !== 1) return null;
    const seller = profile.sellers[0];
    const row = this.db.one<Attempt>(`SELECT * FROM attempts WHERE id=? AND test=1 AND profile_id=?
      AND client=? AND service=? AND seller=? AND verified IS NOT NULL AND delivery='complete' AND billing='checked'`,
      id, profile.selection_id, client, profile.service_id, seller.seller_id);
    if (!row?.proof || !row.finished || !row.id.startsWith(testPrefix(profile, row.client))) return null;
    const receipt = this.#receipt(row);
    if (canonicalHashHex(receipt.pricing_nusd) !== canonicalHashHex(seller.offering.pricing_nusd)) return null;
    return { elapsed_ms: row.finished - row.started, receipt };
  }

  #visible(actor: Actor, from: number, until: number): Attempt[] {
    this.workspace.assert(actor, ["owner", "finance", "developer", "analyst", "support"], true);
    return this.db.rows<Attempt>(`SELECT attempts.* FROM attempts JOIN tools ON attempts.tool=tools.id
      WHERE attempts.project=? AND attempts.started>=? AND attempts.started<?
      AND (?<>'developer' OR tools.owner=?) ORDER BY started DESC`, actor.project, from, until, actor.role, actor.name);
  }

  activity(actor: Actor, from = 0, until = Number.MAX_SAFE_INTEGER, view: "project" | "operator" = "project") {
    // A gateway shares channels. Keep cross-project totals out of exports, even for a host operator.
    const shared = this.db.gateway && (actor.role !== "operator" || view !== "operator");
    return this.#visible(actor, from, until).map((row) => ({
      request_id: row.id, tool_id: row.tool, client: row.client, project: row.project, service_id: row.service,
      seller_id: row.seller, channel_id: shared ? null : row.channel, seq: shared ? null : row.seq,
      utc_day: row.day, test: Boolean(row.test),
      delivery: row.delivery, billing: row.billing, reason: row.reason,
      started_at_ms: row.started, sent_at_ms: row.sent, first_delta_at_ms: row.first_delta,
      finished_at_ms: row.finished, test_verified_at_ms: row.verified,
      estimate_nusd: row.estimate_nusd, maximum_stroops: row.maximum, actual_stroops: row.actual,
      incremental_lock_stroops: shared ? null : row.increment, channel_reserve_stroops: shared ? null : row.reserved,
      turn_nusd: row.turn_nusd, cumulative_stroops: shared ? null : row.cumulative,
      signed_proof_available: !shared && Boolean(row.proof),
      usage: row.usage ? JSON.parse(row.usage) : null, pricing_nusd: row.rates ? JSON.parse(row.rates) : null,
      decision: JSON.parse(row.trace), input_bound: row.input_bound, output_bound: row.output_bound,
    }));
  }

  proofs(actor: Actor, from = 0, until = Number.MAX_SAFE_INTEGER) {
    this.workspace.assert(actor, this.db.gateway ? [] : ["owner", "developer"], true);
    const receipts = this.#visible(actor, from, until).flatMap((row) => {
      if (!row.proof || row.billing !== "checked" || (row.test && !row.verified)) return [];
      const tool = this.db.one<{ profile: string }>("SELECT profile FROM tools WHERE id=?", row.tool)!;
      const protocol = (JSON.parse(tool.profile) as Selection).protocol;
      return [{ client: row.client, protocol, selection_id: row.profile_id, receipt: this.#receipt(row) }];
    });
    return { schema: "starcast-cli-receipts-v1", network: "stellar-testnet", receipts };
  }

  audit(actor: Actor, from = 0) {
    this.workspace.assert(actor, ["owner", "finance", "analyst", "support"], true);
    return this.db.rows<{ id: number; at: number; actor: string; kind: string; ref: string | null; reason: string | null }>(
      `SELECT * FROM (SELECT ROW_NUMBER() OVER (ORDER BY id) AS id,at,actor,kind,ref,reason FROM audit
        WHERE project=?) WHERE at>=? ORDER BY id DESC`, actor.project, from);
  }

  /** Keep accounting and unresolved requests even when the operator deletes optional evidence. */
  forgetEvidence(actor: Actor, before: number): number {
    return this.db.transaction(() => {
      this.workspace.assert(actor, ["owner"], true);
      const count = this.db.run(`UPDATE attempts SET proof=NULL,verified=NULL,usage=NULL,rates=NULL,retain_proof=0
        WHERE project=? AND finished<? AND billing='checked'
        AND (proof IS NOT NULL OR usage IS NOT NULL OR rates IS NOT NULL)`, actor.project, before);
      this.db.audit(actor.project, actor.name, "evidence_removed", String(count));
      return count;
    });
  }
}
