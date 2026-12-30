/** Command surface for scoped developer tools. No HTTP inference token grants CLI provisioning. */
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { redactSecrets } from "./shared/safe_text.js";
import { resolveStateRootDir } from "./shared/state.js";
import { type Flags, NETWORK_FLAGS, checkFlags, isOn, text } from "./v2_cli.js";
import { clientVersion, restoreClient, runClient, setupClient } from "./v2_clients.js";
import { compare } from "./v2_compare.js";
import { diagnose, effectiveWallet, requestedPort, reviewCatalog, scopedRuntime, selectedClient } from "./v2_diagnose.js";
import { Notifications, receiveEvent } from "./v2_events.js";
import { BudgetJournal } from "./v2_journal.js";
import { ENDPOINTS, checkClient, loadSelection } from "./v2_market.js";
import { MarketError, MarketStore, readPrivateFile, writePrivateFile } from "./v2_market_store.js";
import { CLI_VERSION } from "./v2_runtime.js";
import { paidSample } from "./v2_sample.js";
import { type Actor, ROLES, Workspace, describeTool, localOperator } from "./v2_workspace.js";
import { readInteger, readOneOf } from "./v2_wire.js";

export const MARKET_HELP = `
DEVELOPER TOOLS (Stellar Testnet, JSON output)
  starcast proxy --profile ./starcast-selection.json --port 8787 --require-e2ee
  starcast diagnose --profile ./starcast-selection.json --client codex
  starcast tools preview --profile ./starcast-selection.json --client codex
  starcast tools issue --profile ./starcast-selection.json --client codex --out ./agent.key
  starcast diagnose --client codex --key-file ./agent.key
  starcast setup --client codex --key-file ./agent.key --out ./starcast-client
  starcast test --client codex --key-file ./agent.key
  starcast test --client codex --key-file ./agent.key --approve
  starcast run --config ./starcast-client
  starcast setup restore --out ./starcast-client
  starcast tools list | tools rotate --id <id> --out <new-file> | tools revoke --id <id>
  starcast activity [export [--proof | --format csv] | support | audit | forget --before-ms <ms> --consent]
  starcast activity reconcile [--consent]
  starcast compare --profile <a> --alternative <b> --client <client> --key-file <active-key> [--approve | --report]

  Clients: codex, claude-code, cursor (manual), openai, anthropic, curl.
  Use --port to select a running proxy. A test previews first and requires explicit approval.
  Issue accepts --label, --daily-stroops, --expires-at-unix, --rpm and --concurrent.
  Setup writes a separate descriptor. Use --replace to back up an existing file first.
  Run starts coding clients or lists models for curl and SDKs. Use --send with stdin for a paid request.
  A proof export includes signed receipts and request/reply hashes. Keep this file private.

CUSTOMER GATEWAY (add --state-dir <gateway-dir> to every command)
  starcast gateway init
  starcast gateway fund --deposit <test-usdc> | gateway vault status
  starcast gateway workspace create --project <id> --owner <name> --daily-stroops <n> --out <invite>
  starcast gateway workspace accept --invite-file <invite> --out <member-file>
  starcast gateway start --profile <file> --port 8787
  starcast gateway tools issue --project <id> --owner <name> --profile <file> --client <client> --out <key>
  starcast gateway activity export --project <id>
  Project operators use --project. Authenticated members use --member-file instead.
  Workspace actions: list, invite, accept, decline, remove, budget, archive.
  Only the host operator can initialize, fund or start a gateway. Never expose plain HTTP publicly.

EVENTS (local alerts by default, signed HTTPS delivery requires consent)
  starcast events status | events enable --url <https-url> --out <secret-file> --consent
  starcast events test | events deliver | events replay --id <id>
  starcast events rotate --out <new-secret-file> | events disable
  starcast events receive --secret-file <file> --signature <header> --input <raw-body-file>
  For gateway projects add gateway before events and select the project or member.`;

const forbidden = () => new MarketError("invalid_arguments", "Check the command, flags and required values in starcast --help.", 400);

function required(flags: Flags, name: string): string {
  const value = text(flags, name);
  if (!value) throw new Error("Supply --" + name + ".");
  return value;
}

function number(flags: Flags, name: string): number | undefined {
  if (!flags.has(name)) return undefined;
  const raw = required(flags, name);
  if (!/^(0|[1-9][0-9]{0,15})$/.test(raw)) throw forbidden();
  return readInteger(Number(raw), name);
}

function deliver(flags: Flags) {
  const file = required(flags, "out");
  return (token: string) => writePrivateFile(file, token + "\n");
}

function allow(flags: Flags, name: string, names: string[], member = false): void {
  checkFlags(flags, ["no-color", "json", ...names, ...member ? ["member-file", "project"] : []], name);
}

function actorFor(ws: Workspace, flags: Flags): Actor {
  if (!ws.db.gateway) return localOperator();
  if (!flags.has("member-file")) return localOperator(required(flags, "project"));
  if (flags.has("project")) throw forbidden();
  return ws.actor(readPrivateFile(required(flags, "member-file")));
}

function workspace(ws: Workspace, flags: Flags, action: string) {
  if (!ws.db.gateway) throw forbidden();
  const command = "gateway workspace";
  if (action === "create") {
    allow(flags, command, ["project", "daily-stroops", "owner", "out"]);
    const project = required(flags, "project");
    ws.create(project, required(flags, "daily-stroops"), required(flags, "owner"), deliver(flags));
    return { project, owner_invitation_written: true };
  }
  if (action === "accept" || action === "decline") {
    const accept = action === "accept";
    allow(flags, command, accept ? ["invite-file", "out"] : ["invite-file"]);
    ws.respond(readPrivateFile(required(flags, "invite-file")), accept, accept ? deliver(flags) : undefined);
    return { accepted: accept };
  }
  const actor = actorFor(ws, flags);
  switch (action) {
    case "list":
      allow(flags, command, [], true);
      return { project: ws.project(actor.project), members: ws.members(actor) };
    case "invite":
      allow(flags, command, ["name", "role", "out"], true);
      ws.invite(actor, required(flags, "name"), readOneOf(required(flags, "role"), "role", ROLES), deliver(flags));
      return { invitation_written: true };
    case "remove":
      allow(flags, command, ["name", "transfer-to"], true);
      ws.remove(actor, required(flags, "name"), text(flags, "transfer-to"));
      return { removed: true };
    case "budget":
      allow(flags, command, ["daily-stroops"], true);
      ws.updateProject(actor, required(flags, "daily-stroops"));
      return ws.project(actor.project);
    case "archive":
      allow(flags, command, ["consent"], true);
      if (!isOn(flags, "consent")) throw new Error("Archiving revokes all project keys. Add --consent to confirm.");
      ws.updateProject(actor, null);
      return { archived: true };
    default: throw forbidden();
  }
}

async function tools(db: MarketStore, flags: Flags, action: string) {
  const journal = new BudgetJournal(db, null);
  const ws = journal.workspace;
  const actor = actorFor(ws, flags);
  if (action === "list") {
    allow(flags, "tools list", [], db.gateway);
    return ws.list(actor).map((tool) => {
      const { authority, ...withinProject } = journal.balances(tool);
      const balances = actor.role === "operator" ? { authority, ...withinProject } : withinProject;
      return { ...describeTool(tool), balances };
    });
  }
  if (action === "rotate" || action === "revoke") {
    const rotate = action === "rotate";
    allow(flags, "tools " + action, rotate ? ["id", "out"] : ["id"], db.gateway);
    const id = required(flags, "id");
    ws.changeKey(actor, id, rotate, rotate ? deliver(flags) : undefined);
    return { id, rotated: rotate, revoked: !rotate };
  }
  if (action !== "issue" && action !== "preview") throw forbidden();
  const issue = action === "issue";
  allow(flags, "tools " + action, ["port", "profile", "client", ...issue ? [
    "out", "label", "daily-stroops", "expires-at-unix", "rpm", "concurrent", ...db.gateway ? ["owner"] : [],
  ] : []], db.gateway);
  ws.assert(actor, ["owner", "developer"]);
  const profile = loadSelection(required(flags, "profile"));
  const client = selectedClient(flags);
  checkClient(profile, client);
  const listener = await scopedRuntime(requestedPort(flags), profile);
  const { rows, coverage, eligible, exclusions } = await reviewCatalog(listener, client);
  const review = {
    client, profile_id: profile.selection_id, model: profile.service_id, endpoint: ENDPOINTS[profile.protocol],
    expires_at_unix: profile.expires_at_unix, daily_budget_stroops: profile.daily_budget_stroops,
    max_turn_stroops: profile.max_turn_stroops, max_output_tokens: profile.max_output_tokens,
    coverage, eligible, exclusions,
    approved: profile.sellers.map(({ seller_id, processors }) => {
      const row = rows.find((r) => r.candidate.seller_id === seller_id);
      return { seller_id, processors, exclusions: row?.excluded ?? ["missing"],
        estimated_nusd: row?.expected.toString() ?? null, cold_nusd: row?.cold.toString() ?? null,
        workload_maximum_stroops: row?.maximum.toString() ?? null };
    }),
  };
  if (!issue) return review;
  if (!eligible) throw new MarketError("no_coverage", "No approved route is eligible. Inspect tools preview or diagnose.");
  const expires = number(flags, "expires-at-unix");
  const { id } = ws.issue(actor, {
    profile, client, owner: text(flags, "owner"), daily: text(flags, "daily-stroops"), label: text(flags, "label"),
    expires: expires === undefined ? undefined : expires * 1000,
    rpm: number(flags, "rpm"), concurrent: number(flags, "concurrent"),
  }, deliver(flags));
  return { key_written: true, tool: describeTool(ws.list(actor).find((tool) => tool.id === id)!), review };
}

type Activity = ReturnType<BudgetJournal["activity"]>[number];
const CSV_FIELDS = [
  "request_id", "tool_id", "client", "project", "service_id", "seller_id", "utc_day", "test",
  "delivery", "billing", "reason", "started_at_ms", "sent_at_ms", "first_delta_at_ms", "finished_at_ms",
  "estimate_nusd", "maximum_stroops", "actual_stroops", "incremental_lock_stroops",
  "channel_reserve_stroops", "turn_nusd", "input_bound", "output_bound",
] as const satisfies readonly (keyof Activity)[];

export function activityCsv(rows: Activity[]): string {
  const cell = (value: unknown) => {
    let raw = String(value ?? "");
    if (/^[\s\u0000-\u001f]*[=+@-]/.test(raw)) raw = "'" + raw;
    return '"' + raw.replaceAll('"', '""') + '"';
  };
  return [CSV_FIELDS.join(","), ...rows.map((row) => CSV_FIELDS.map((name) => cell(row[name])).join(","))].join("\r\n") + "\r\n";
}

function activity(db: MarketStore, flags: Flags, action: string) {
  const journal = new BudgetJournal(db, null);
  const actor = actorFor(journal.workspace, flags);
  if (action === "reconcile") {
    allow(flags, "activity reconcile", [...NETWORK_FLAGS, "consent", ...db.gateway ? ["project"] : []]);
    return journal.reconcile(actor, effectiveWallet(flags), isOn(flags, "consent"));
  }
  if (action === "forget") {
    allow(flags, "activity forget", ["before-ms", "consent"], db.gateway);
    const before = number(flags, "before-ms");
    if (!before || !isOn(flags, "consent")) throw new Error("Use --before-ms <time> and --consent to delete evidence.");
    return { removed: journal.forgetEvidence(actor, before), accounting_retained: true };
  }
  if (action === "audit") {
    allow(flags, "activity audit", ["from-ms"], db.gateway);
    return { schema: "starcast-audit-v1", events: journal.audit(actor, number(flags, "from-ms")) };
  }
  if (!["", "export", "support"].includes(action)) throw forbidden();
  const proof = action === "export" && isOn(flags, "proof");
  allow(flags, "activity", ["from-ms", "until-ms", "client", "seller", "model",
    ...proof ? ["proof", "selection-id"] : ["billing", "delivery", "tool", "id", ...action === "export" ? ["format"] : []],
  ], db.gateway);
  const start = number(flags, "from-ms") ?? 0;
  const end = number(flags, "until-ms") ?? Number.MAX_SAFE_INTEGER;
  if (end <= start) throw forbidden();
  const match = (name: string, value: string) => !flags.has(name) || required(flags, name) === value;
  if (proof) {
    const { receipts, ...header } = journal.proofs(actor, start, end);
    return {
      ...header, receipts: receipts.filter((r) => match("client", r.client) && match("selection-id", r.selection_id) &&
        match("seller", r.receipt.seller_ed25519_pk) && match("model", r.receipt.service_id)),
    };
  }
  const attempts = journal.activity(actor, start, end, action === "" ? "operator" : "project").filter((r) =>
    match("client", r.client) && match("seller", r.seller_id) && match("model", r.service_id) &&
    match("id", r.request_id) && match("tool", r.tool_id) && match("billing", r.billing) && match("delivery", r.delivery));
  if (readOneOf(text(flags, "format") ?? "json", "format", ["json", "csv"]) === "csv") {
    if (flags.has("json")) throw forbidden();
    return activityCsv(attempts);
  }
  if (action === "support") {
    return {
      schema: "starcast-support-v1", network: "stellar-testnet",
      cli_version: CLI_VERSION, node: process.versions.node, gateway: db.gateway,
      attempts: attempts.map(({ started_at_ms, delivery, billing, reason, client, decision, first_delta_at_ms, finished_at_ms }) => ({
        utc_day: new Date(started_at_ms).toISOString().slice(0, 10), delivery, billing, reason, client, decision,
        duration_ms: finished_at_ms === null ? null : finished_at_ms - started_at_ms,
        first_delta_ms: first_delta_at_ms === null ? null : first_delta_at_ms - started_at_ms,
      })),
    };
  }
  return { schema: "starcast-activity-v1", network: "stellar-testnet", attempts };
}

async function events(db: MarketStore, flags: Flags, action: string) {
  const actor = actorFor(new Workspace(db), flags);
  const events = new Notifications(db);
  const options = (...names: string[]) => allow(flags, "events", names, db.gateway);
  switch (action) {
    case "enable":
      options("url", "out", "consent");
      events.enable(actor, required(flags, "url"), isOn(flags, "consent"), deliver(flags));
      return { enabled: true, secret_written: true };
    case "rotate":
      options("out");
      return { previous_key_until_ms: events.rotate(actor, deliver(flags)), secret_written: true };
    case "disable":
      options();
      events.disable(actor);
      return { enabled: false };
    case "test":
      options();
      events.test(actor);
      return { queued: true };
    case "replay":
      options("id");
      events.replay(actor, required(flags, "id"));
      return { queued: true };
    case "deliver":
      options();
      return { delivered: await events.pump(actor) };
    case "":
    case "status":
      options();
      return events.status(actor);
    default: throw forbidden();
  }
}

export async function marketCommand(command: string, flags: Flags, args: string[], gateway = false) {
  if (args.length > 1) throw forbidden();
  const [action = ""] = args;
  if (command === "events" && action === "receive" && !gateway) {
    allow(flags, "events receive", ["secret-file", "signature", "input"]);
    const secret = readPrivateFile(required(flags, "secret-file"));
    const file = required(flags, "input");
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 1024) throw forbidden();
    const body = readFileSync(file, "utf8");
    const inbox = new MarketStore({ root: join(resolveStateRootDir(), "event-inbox"), initializeFor: "receiver" });
    try { return receiveEvent(inbox, secret, body, required(flags, "signature")); }
    finally { inbox.close(); }
  }
  if (command === "diagnose" && !action) {
    allow(flags, command, [...NETWORK_FLAGS, "profile", "client", "directory", "model", "port", "allow-local-sellers", "key-file"]);
    const result = await diagnose(flags);
    return { ...result, detected_version: result.client ? clientVersion(result.client) : null };
  }
  if (command === "test" && !action) {
    allow(flags, command, ["port", "client", "key-file", "approve"]);
    return paidSample(flags, isOn(flags, "approve"), required(flags, "key-file"));
  }
  const db = new MarketStore({ gateway });
  try {
    if (command === "compare" && !action && !gateway) {
      allow(flags, command, ["profile", "alternative", "client", "key-file", "port", "approve", "report", "dry-run"]);
      return await compare(db, flags);
    }
    if (command === "activity") return await activity(db, flags, action);
    if (command === "events") return await events(db, flags, action);
    if (command === "tools") return await tools(db, flags, action);
    if (command === "workspace") return workspace(new Workspace(db), flags, action);
    if (command === "setup" && action === "restore") {
      allow(flags, "setup restore", ["out"]);
      return restoreClient(db, required(flags, "out"));
    }
    if (command === "setup" && !action) {
      allow(flags, "setup", ["client", "key-file", "out", "port", "replace"]);
      return await setupClient(db, selectedClient(flags), required(flags, "key-file"),
        required(flags, "out"), requestedPort(flags), isOn(flags, "replace"));
    }
    if (command === "run" && !action) {
      allow(flags, "run", ["config", "send"]);
      return await runClient(db, required(flags, "config"), isOn(flags, "send"));
    }
    throw forbidden();
  } finally { db.close(); }
}

export function printMarket(value: unknown): void {
  const out = JSON.stringify(value, (_, v) => typeof v === "bigint" ? v.toString() : v, 2);
  process.stdout.write(redactSecrets(out) + "\n");
}

export async function runMarket(command: string, flags: Flags, args: string[], gateway = false): Promise<number> {
  try {
    const result = await marketCommand(command, flags, args, gateway);
    if (typeof result === "number") return result;
    if (typeof result === "string") {
      process.stdout.write(redactSecrets(result));
      return 0;
    }
    printMarket(result);
    return "ok" in result && result.ok === false ? 1 : 0;
  } catch (error) {
    if (!flags.has("json") && command !== "diagnose") throw error;
    const known = error instanceof MarketError;
    printMarket({
      schema: command === "diagnose" ? "starcast-diagnose-v1" : "starcast-error-v1",
      ok: false, issues: [{ code: known ? error.code : "command_failed",
        remedy: known ? error.message : "Check the selected profile, client, gateway and local files." }],
    });
    return 1;
  }
}
