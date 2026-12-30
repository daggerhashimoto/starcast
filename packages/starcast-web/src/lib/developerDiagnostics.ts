/** A diagnosis is an untrusted snapshot. Keep only the fields needed to explain it.
 * Never pass a report, path, address, issue text or previous test ID to Activity or a command. */
import { ENDPOINTS, loopbackOrigin, type Selection, TOOLS, type Tool } from "./selection.js";
import { readArray, readBoolean, readDecimal, readInteger, readOneOf, readRecord, readString } from "./validate.js";

const MAX = (1n << 127n) - 1n;
const MAX_BYTES = 256 * 1024;
const remedies = {
  port_busy: "Choose an unused port above, then start the proxy and repeat client setup.",
  proxy_stopped: "Start the proxy and leave that terminal open.",
  wrong_proxy: "Restart the proxy with this profile. Check the folder and port in both terminals.",
  wrong_wallet: "Use the same CLI wallet as the running proxy.",
  wrong_network: "Check that the CLI uses Stellar Testnet and its USDC contracts.",
  no_wallet: "Choose an existing CLI wallet or review the wallet step under Local setup.",
  ledger_unavailable: "Check your connection to Stellar Testnet and try again.",
  directory_unavailable: "Check your connection and refresh the seller offers.",
  no_coverage: "Run starcast tools preview to see why each seller was ruled out.",
  profile_expired: "Review the terms and download a fresh profile. Restart with the new file.",
  client_mismatch: "Choose a client and a seller that supports its API and tools.",
  model_mismatch: "Use the exact model ID from your profile.",
  invalid_tool_key: "Check the key’s scope, expiry and rotation status under Tool keys.",
  no_funds: "Check this CLI wallet’s available deposit and channel locks with starcast vault status --testnet.",
  no_approval: "Check whether your CLI wallet approved the payment contract.",
  journal_unavailable: "Restore the CLI data and its original journal key from the same backup.",
  budget_blocked: "Check remaining limits and unresolved holds under Tool keys before retrying.",
} as const;

const version = (value: unknown) => {
  const text = readString(value, "version", 11);
  if (!/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(text)) throw new Error();
  return text;
};

class ReportError extends Error {}

function project(value: unknown, client: Tool, port: number, model: string, profile?: Selection) {
  const raw = readRecord(value, "report");
  if (raw.schema !== "starcast-diagnose-v1" || raw.network !== "stellar-testnet" ||
    raw.no_spend !== true || raw.verified_client !== false) throw new Error();

  const proxy = readRecord(raw.proxy, "proxy");
  const policy = readRecord(raw.policy, "policy");
  const protocol = TOOLS[client].protocol;
  if (raw.client !== client || raw.protocol !== protocol || proxy.port !== port || proxy.buyer_gateway !== false ||
    policy.policy_version !== 1 || !readString(policy.model, "model", 128) || (model && policy.model !== model)) {
    throw new ReportError("Choose a report for this client, model and port. Check the profile in your terminal.");
  }
  const running = readBoolean(proxy.running, "running");
  const origin = loopbackOrigin(port);
  if (proxy.root !== (running ? origin : null) ||
      proxy.base_url !== (running ? origin + (protocol === "anthropic-messages" ? "" : "/v1") : null) ||
      proxy.endpoint !== (running ? origin + ENDPOINTS[protocol] : null)) throw new Error();

  const issues = readArray(raw.issues, "issues", 32).map(entry => {
    const code = readOneOf(readRecord(entry, "issue").code, "issue", Object.keys(remedies) as (keyof typeof remedies)[]);
    return remedies[code];
  });
  const keyChecked = readBoolean(raw.tool_key_checked, "key");
  const ok = readBoolean(raw.ok, "ok");
  const reportedReady = readBoolean(raw.ready_for_planned_workload, "workload");
  const strict = readBoolean(proxy.strict, "strict");
  const guarded = running && strict && proxy.authentication === "tool" && proxy.encryption === "required" &&
    (proxy.secrets === "mask" || proxy.secrets === "block");
  if (ok !== !issues.length || (ok && !guarded) || (reportedReady && (!keyChecked || !ok))) throw new Error();

  const wallet = readRecord(raw.wallet, "wallet");
  const available = wallet.available_stroops === null ? null : readDecimal(wallet.available_stroops, "available", MAX);
  const approved = wallet.approved === null ? null : readBoolean(wallet.approved, "approval");
  const directory = readRecord(raw.directory, "directory");
  const inspected = readInteger(directory.inspected, "offers");
  const eligible = readInteger(directory.eligible, "eligible", 0, Math.min(64, inspected));
  const coverage = directory.coverage === null ? null : readRecord(directory.coverage, "directory");
  const offers = readArray(raw.offers, "offers", 64);
  if (offers.length !== eligible) throw new Error();
  if (profile) {
    const scope = TOOLS[client].tools ? profile.sellers.slice(0, 1) : profile.sellers;
    const remaining = new Set(scope.map(s => s.seller_id));
    if (policy.selection_id !== profile.selection_id || profile.protocol !== protocol || policy.model !== profile.service_id ||
        policy.max_turn_stroops !== profile.max_turn_stroops || policy.daily_budget_stroops !== profile.daily_budget_stroops ||
        policy.max_output_tokens !== profile.max_output_tokens || offers.some(value => {
          const offer = readRecord(value, "offer");
          return offer.model !== profile.service_id || typeof offer.seller !== "string" || !remaining.delete(offer.seller);
        })) {
      throw new ReportError("This report differs from the latest download. Run the check again with that profile.");
    }
  }

  const cap = readDecimal(policy.max_turn_stroops, "cap", MAX);
  const daily = readDecimal(policy.daily_budget_stroops, "daily", MAX);
  const budgets = readArray(raw.budgets, "budgets", 512);
  if (cap === 0n || daily < cap || (keyChecked && budgets.length !== 1)) throw new Error();
  const fits = keyChecked ? readBoolean(readRecord(budgets[0], "budget").workload_fits, "fit") : null;
  if (reportedReady !== (ok && fits === true)) throw new Error();

  return {
    cli: version(raw.version), node: version(raw.node), running, guarded, approved,
    masking: guarded ? proxy.secrets === "mask" ? "mask" : "block" : null,
    hasAvailable: available === null ? null : available > 0n, inspected, eligible,
    coverage: coverage && readOneOf(coverage.status, "coverage", ["complete", "legacy"]),
    fetched: coverage && readInteger(coverage.fetched_at_unix, "fetch time", 1, 8_640_000_000_000),
    cap, daily, output: readInteger(policy.max_output_tokens, "output", 1, 10_000_000),
    fits, issues, matchedDownload: !!profile,
  };
}

export async function readDiagnostic(file: File, client: Tool, port: number, model: string, profile?: Selection) {
  if (file.size > MAX_BYTES) throw new ReportError("Choose a diagnostic JSON file up to 256 KB.");
  try { return project(JSON.parse(await file.text()), client, port, model, profile); }
  catch (error) {
    if (error instanceof ReportError) throw error;
    throw new ReportError("Use the full Testnet report from the diagnose command above. Check your terminal for errors.");
  }
}
