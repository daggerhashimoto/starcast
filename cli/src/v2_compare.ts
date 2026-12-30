/** Experimental, sequential Testnet comparison. Run each side on its own approved listener.
 * This command cannot edit a running profile or forward a conversation to a new model. */
import { type Flags, isOn, text } from "./v2_cli.js";
import { effectiveWallet, previewLock, requestedPort, scopedRuntime, selectedClient } from "./v2_diagnose.js";
import { BudgetJournal } from "./v2_journal.js";
import { type Selection, checkClient, evaluate, loadSelection, quote } from "./v2_market.js";
import { MarketError, MarketStore, readPrivateFile } from "./v2_market_store.js";
import { DirectoryDiscoveryAdapter } from "./v2_router.js";
import { paidSample, samplePreview } from "./v2_sample.js";
import { canonicalHashHex } from "./v2_wire.js";

const TRIALS = 3;
const task = "starcast-ready-v1";
const blocked = () => new MarketError("comparison_blocked",
  "Use two different approved models with the same pinned seller, known processor path, task, transport and capabilities.");

export function comparable(baseline: Selection, alternative: Selection): void {
  const a = baseline.sellers[0], b = alternative.sellers[0];
  if (baseline.sellers.length !== 1 || alternative.sellers.length !== 1 || a.seller_id !== b.seller_id ||
      a.endpoint_mode !== b.endpoint_mode || a.endpoint_url !== b.endpoint_url ||
      a.processors[1] === "unknown" || canonicalHashHex(a.processors) !== canonicalHashHex(b.processors) ||
      baseline.service_id === alternative.service_id || baseline.selection_id === alternative.selection_id ||
      baseline.protocol !== alternative.protocol || baseline.max_output_tokens !== alternative.max_output_tokens ||
      canonicalHashHex(baseline.required) !== canonicalHashHex(alternative.required) ||
      canonicalHashHex(baseline.workload) !== canonicalHashHex(alternative.workload) ||
      [a, b].some(({ offering }) => !offering.protocols.includes(baseline.protocol) ||
        baseline.required.tools && !offering.supports_tools || baseline.required.reasoning && !offering.supports_reasoning)) {
    throw blocked();
  }
}

// The append-only audit ID identifies one approval even when the process exits before its first
// receipt. A second approved run supersedes the former writer for this side only.
function latestRun(db: MarketStore, campaign: string, profile: Selection) {
  return db.one<{ id: number }>(`SELECT id FROM audit WHERE project='personal' AND kind='comparison_started'
    AND ref=? ORDER BY id DESC LIMIT 1`, campaign + "/" + profile.selection_id)?.id ?? null;
}

function history(db: MarketStore, campaign: string, profile: Selection, client: string) {
  const journal = new BudgetJournal(db, profile);
  const run = latestRun(db, campaign, profile);
  const rows = db.rows<{ trial: number; turn: number; request_id: string }>(`SELECT trial,turn,request_id FROM benchmarks
    WHERE campaign=? AND selection=? ORDER BY trial,turn`, campaign, profile.selection_id);
  let truncated = false;
  const trials = Array.from({ length: TRIALS }, (_, i) => {
    const trial = rows.filter((row) => row.trial === i);
    if (trial.length !== (profile.required.tools ? 2 : 1) || trial.some((row, j) => row.turn !== j)) return null;
    const turns = trial.flatMap(({ request_id }) => journal.measurement(request_id, profile, client) ?? []);
    if (turns.length !== trial.length) return null;
    const [first, last] = turns.map((turn) => turn.receipt);
    if ((last ?? first).finish_reason === "length") truncated = true;
    if ((last ?? first).finish_reason !== "stop") return null;
    if (last && (first.finish_reason !== "tool_calls" || first.channel_id !== last.channel_id ||
        BigInt(first.seq) + 1n !== BigInt(last.seq))) return null;
    return {
      elapsed_ms: turns.reduce((sum, r) => sum + r.elapsed_ms, 0),
      turn_nusd: turns.reduce((sum, r) => sum + BigInt(r.receipt.turn_nusd), 0n).toString(),
      cache_read_tokens: turns.reduce((sum, r) => sum + r.receipt.usage.cache_read_tokens, 0),
      requests: turns.map((t) => t.receipt.request_id),
    };
  });
  const rates = quote(profile.workload, profile.sellers[0].offering.pricing_nusd);
  const completed = trials.filter((trial) => trial !== null);
  return {
    run_id: run, completed_trials: completed.length,
    status: completed.length === TRIALS ? "complete" : truncated ? "truncated" :
      run === null && !rows.length ? "not_run" : "incomplete",
    model: profile.service_id, trials, expected_nusd: rates.expected.toString(), cold_nusd: rates.cold.toString(),
    measured_nusd: completed.length === TRIALS
      ? completed.reduce((sum, r) => sum + BigInt(r.turn_nusd), 0n).toString() : null,
  };
}

export function comparisonReport(db: MarketStore, baseline: Selection, alternative: Selection, client: string) {
  comparable(baseline, alternative);
  const campaign = canonicalHashHex({ task, client, baseline, alternative });
  const [left, right] = db.transaction(() =>
    [history(db, campaign, baseline, client), history(db, campaign, alternative, client)]);
  const complete = left.measured_nusd !== null && right.measured_nusd !== null;
  const cheaper = complete && left.trials.every((l, i) => BigInt(l!.turn_nusd) > BigInt(right.trials[i]!.turn_nusd));
  const coldFits = BigInt(left.expected_nusd) > BigInt(right.cold_nusd);
  return {
    schema: "starcast-comparison-v1", campaign, task, client, changed_active_model: false, complete,
    baseline: left, alternative: right, lower_in_all_trials: complete ? cheaper : null,
    lower_after_estimated_cache_loss: complete ? coldFits : null,
    outcome: !complete ? "insufficient_measurements" : cheaper && coldFits ? "lower_on_this_task" : "no_consistent_advantage",
  };
}

export async function compare(db: MarketStore, flags: Flags) {
  if (db.gateway || ["approve", "dry-run", "report"].filter((flag) => isOn(flags, flag)).length > 1) throw blocked();
  const baseline = loadSelection(text(flags, "profile") ?? "");
  const alternative = loadSelection(text(flags, "alternative") ?? "");
  const client = selectedClient(flags);
  for (const profile of [baseline, alternative]) checkClient(profile, client);
  const report = comparisonReport(db, baseline, alternative, client);
  if (isOn(flags, "report")) return report;
  const listener = await scopedRuntime(requestedPort(flags));
  const side = canonicalHashHex(baseline) === listener.profileHash ? "baseline" :
    canonicalHashHex(alternative) === listener.profileHash ? "alternative" : null;
  if (!side) throw blocked();
  const { profile } = listener;
  const journal = new BudgetJournal(db, profile);
  const keyFile = text(flags, "key-file") ?? "";
  const principal = journal.workspace.authenticate(readPrivateFile(keyFile), profile);
  if (principal.tool.client !== client) throw blocked();
  // Compare both exact signed listings on every review. An unavailable side cannot be replaced.
  const catalog = await new DirectoryDiscoveryAdapter(listener.directory, {
    allowLocalEndpoints: listener.allowLocal,
  }).catalog({});
  for (const approved of [baseline, alternative]) {
    if (!catalog.candidates.some((c) => !evaluate(c, approved).excluded.length)) throw blocked();
  }
  const preview = await samplePreview(flags, listener, journal, principal);
  if (journal.remainingCalls(principal.tool) < preview.requests.length * TRIALS) {
    throw new MarketError("rate_limited", "The key needs enough requests remaining this minute for all three trials.", 429);
  }
  const maximum = BigInt(preview.maximum_stroops) * BigInt(TRIALS);
  if (Object.values(journal.balances(principal.tool)).some((s) => s.remaining < maximum)) {
    throw new MarketError("daily_budget", "The full comparison exceeds a remaining UTC allowance.");
  }
  const buyer = effectiveWallet(flags, listener);
  const account = await buyer.getBuyerAccount();
  if (!account) throw blocked();
  const channel = previewLock(buyer, account, preview.seller_id, maximum, listener);
  if (!channel.sufficient) throw new MarketError("funding_required", "The available deposit cannot cover all trials.");
  const plan = {
    schema: "starcast-comparison-preview-v1", campaign: report.campaign, active: side, repetitions: TRIALS,
    replaces_run_id: report[side].run_id, maximum_stroops: maximum.toString(), channel, per_trial: preview, sent: false,
    next: "Repeat with --approve within five minutes. Approval replaces this side's measurements even if interrupted.",
  };
  const { id } = principal.tool;
  const digest = db.digest("compare", JSON.stringify([listener.probeKey, principal.verifier, plan]));
  if (!isOn(flags, "approve")) {
    db.transaction(() => db.run("INSERT OR REPLACE INTO previews VALUES (?,?,?)", id, digest, Date.now() + 300_000));
    return plan;
  }
  const run = db.transaction(() => {
    if (latestRun(db, report.campaign, profile) !== plan.replaces_run_id ||
        !db.run("DELETE FROM previews WHERE tool=? AND digest=? AND expires>?", id, digest, Date.now())) {
      throw new MarketError("preview_required", "Review the three fixed trials and their maximum before approving this side.");
    }
    db.run("DELETE FROM benchmarks WHERE campaign=? AND selection=?", report.campaign, profile.selection_id);
    db.audit(principal.tool.project, id, "comparison_started", report.campaign + "/" + profile.selection_id);
    return latestRun(db, report.campaign, profile);
  });
  const checkRun = () => {
    if (run === null || latestRun(db, report.campaign, profile) !== run) {
      throw new MarketError("comparison_superseded", "A new comparison replaced this run. Check Activity for charges.");
    }
  };
  let remainingLock = BigInt(channel.estimated_increment_stroops);
  for (let trial = 0; trial < TRIALS; trial++) {
    journal.workspace.recheck(principal);
    const live = await scopedRuntime(listener.port, profile);
    if (live.probeKey !== listener.probeKey) throw blocked();
    const context = { probeKey: listener.probeKey, verifier: principal.verifier };
    checkRun();
    const before = await paidSample(flags, false, keyFile, context);
    if (before.sent || !before.maximum_stroops || before.maximum_stroops !== preview.maximum_stroops ||
        before.seller_id !== preview.seller_id || BigInt(before.channel.estimated_increment_stroops) > remainingLock ||
        BigInt(before.channel.estimated_total_stroops) > BigInt(channel.estimated_total_stroops)) throw blocked();
    checkRun();
    const measured = await paidSample(flags, true, keyFile, context);
    if (!measured.sent || measured.turns?.length !== preview.requests.length) throw blocked();
    for (const { request_id } of measured.turns) {
      const row = db.one<{ increment: string }>("SELECT increment FROM attempts WHERE id=?", request_id);
      if (!row?.increment) throw blocked();
      remainingLock -= BigInt(row.increment);
    }
    const finished = db.transaction(() => {
      checkRun();
      measured.turns.forEach((row, turn) => db.run("INSERT INTO benchmarks VALUES (?,?,?,?,?)",
        report.campaign, profile.selection_id, trial, turn, row.request_id));
      const last = journal.measurement(measured.turns.at(-1)!.request_id, profile, client);
      return last?.receipt.finish_reason === "stop";
    });
    if (!finished) break;
  }
  return comparisonReport(db, baseline, alternative, client);
}
