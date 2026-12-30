/** Read-only local setup checks. An active port, directory listing, and successful charge
 * answer three different questions. None can be inferred from either of the others. */
import { existsSync } from "node:fs";
import { isMarketNetwork } from "./shared/config.js";
import { clientKeyPath } from "./v2_account.js";
import { DEFAULT_MAX_RESERVE_STROOPS, DEFAULT_RESERVE_STROOPS, FileChannelStore, channelStoreKey } from "./v2_channel.js";
import {
  type Flags, buildClient, buildSettlement, isOn, marketDefaults, readDirectoryUrl, readWallet, text,
} from "./v2_cli.js";
import { BudgetJournal } from "./v2_journal.js";
import {
  CLIENT_NAMES, ENDPOINTS, type ClientName, type Selection, checkClient, clientRequirements,
  conversationSeller, decisionTrace, effectiveProfile, evaluateForClient, loadSelection, processorsFor, readSelection,
} from "./v2_market.js";
import { MarketError, MarketStore, readPrivateFile } from "./v2_market_store.js";
import { localOperator } from "./v2_workspace.js";
import { manifestExpiresAt } from "./v2_protocol.js";
import { DirectoryDiscoveryAdapter } from "./v2_router.js";
import { CLI_VERSION, GUIDED_PORT, type Runtime, localBase, portBusy, running } from "./v2_runtime.js";
import { type BuyerAccount, type SettlementAdapter, TOP_UP_THRESHOLD_BPS, planTopUp } from "./v2_settlement.js";
import { canonicalHashHex, readInteger, readOneOf } from "./v2_wire.js";

export function requestedPort(flags: Flags): number | undefined {
  return flags.has("port") ? readInteger(Number(text(flags, "port")), "port", 1, 65_535) : undefined;
}

export function selectedClient(flags: Flags): ClientName {
  return readOneOf(text(flags, "client"), "--client", CLIENT_NAMES);
}

export async function scopedRuntime(port?: number, expected?: Selection): Promise<Runtime & { profile: Selection }> {
  const listener = await running(port);
  if (!listener?.profile || listener.protected !== "tool" || listener.version !== CLI_VERSION) {
    throw new MarketError("no_scoped_proxy", "Start this version of the proxy with --profile before connecting a tool.");
  }
  const profile = readSelection(listener.profile);
  if (canonicalHashHex(expected ?? profile) !== listener.profileHash || canonicalHashHex(profile) !== listener.profileHash) {
    throw new MarketError("profile_mismatch", "The running proxy uses a different profile. Restart it with your chosen file.");
  }
  return { ...listener, profile };
}

export function effectiveWallet(flags: Flags, listener?: Runtime | null) {
  const resolved = new Map(flags);
  if (listener) {
    resolved.set("channels-contract", listener.channelsContract);
    if (listener.depositsContract) resolved.set("deposits-contract", listener.depositsContract);
    resolved.set("rpc-url", listener.rpc);
    resolved.set("token-contract", listener.tokenContract);
  }
  const configured = marketDefaults(resolved);
  const client = buildClient(configured);
  if (!isMarketNetwork(client.config)) {
    throw new MarketError("wrong_network", "Use Circle USDC on Stellar Testnet for this profile.");
  }
  const wallet = readWallet(configured);
  if (listener && wallet.publicKey() !== listener.buyer) {
    throw new MarketError("wrong_wallet", "The running proxy uses another CLI wallet.");
  }
  return buildSettlement(configured, wallet, client);
}

export function reviewCatalog(listener: Runtime & { profile: Selection }, client: ClientName) {
  const discovery = new DirectoryDiscoveryAdapter(listener.directory, { allowLocalEndpoints: listener.allowLocal });
  const profile = effectiveProfile(listener.profile, listener);
  return discovery.catalog({ model: profile.service_id }).then(({ candidates, coverage }) => {
    const rows = candidates.map((c) => evaluateForClient(c, profile, client));
    return { rows, coverage, ...decisionTrace(rows) };
  }).catch(() => { throw new MarketError("directory_unavailable", "Refresh the directory before issuing access or testing."); });
}

/** A preview uses existing channel records without taking the signing lease or changing them.
 * The active proxy computes the real incremental lock again after entering the channel queue. */
export function previewLock(
  buyer: SettlementAdapter, account: BuyerAccount, sellerId: string, maximum: bigint, listener?: Runtime | null,
) {
  const step = BigInt(listener?.reserve ?? DEFAULT_RESERVE_STROOPS);
  const cap = BigInt(listener?.maxReserve ?? DEFAULT_MAX_RESERVE_STROOPS);
  const channels = new FileChannelStore(buyer).load().filter((c) => c.seller_id === sellerId);
  const current = channels.find((c) => c.use === "open");
  const others = channels.filter((c) => c !== current).reduce((sum, c) => sum + BigInt(c.signed_stroops), 0n);
  const currentLock = current?.opened ? BigInt(current.reserved_stroops) : 0n;
  const committed = (BigInt(current?.cumulative_nusd ?? "0") + 99n) / 100n;
  let total = currentLock;
  if (currentLock === 0n) {
    const wanted = (maximum * 10_000n + TOP_UP_THRESHOLD_BPS - 1n) / TOP_UP_THRESHOLD_BPS;
    total = wanted > step ? wanted : step;
    if (current) total = BigInt(current.signed_stroops);
    if (total > account.availableStroops) total = account.availableStroops;
    if (total > cap - others) total = cap > others ? cap - others : 0n;
  } else if (committed + maximum > currentLock) {
    total = planTopUp({
      reservedStroops: currentLock, committedStroops: committed + maximum,
      availableStroops: account.availableStroops, stepStroops: step, maxReservedStroops: cap - others,
    }) ?? currentLock;
  }
  return {
    sufficient: total >= committed + maximum && total > 0n,
    estimated_increment_stroops: (total - currentLock).toString(),
    estimated_total_stroops: total.toString(), per_seller_limit_stroops: cap.toString(),
    pending_turns: current?.turns.length ?? 0,
  };
}

const REMEDIES: Record<string, string> = {
  port_busy: "Choose another --port and regenerate the local setup.",
  proxy_stopped: "Start the local proxy, then run diagnose again.",
  wrong_proxy: "Restart the proxy with the selected profile and a scoped tool key.",
  wrong_wallet: "Use the same local buyer as the proxy.",
  wrong_network: "Check the Testnet network and contract settings.",
  no_wallet: "Choose a CLI wallet or run starcast init separately.",
  ledger_unavailable: "Check Testnet RPC access and the configured contracts.",
  directory_unavailable: "Check directory connectivity and refresh the signed offers.",
  no_coverage: "Inspect model, seller, processor, capability and price exclusions.",
  profile_expired: "Review and export a new selection.",
  client_mismatch: "Select the client's protocol and required tool support.",
  model_mismatch: "The requested model differs from the active profile. Use its exact model ID.",
  invalid_tool_key: "Choose a private key file with an active scope for this client and profile.",
  no_funds: "Check vault status and the available deposit for this CLI wallet.",
  no_approval: "Review channel module approval with the CLI wallet.",
  journal_unavailable: "Restore the market state with its original journal key.",
  budget_blocked: "Check remaining daily limits and unresolved charges in Activity.",
};

export async function diagnose(flags: Flags) {
  const problems = new Set<string>();
  const port = requestedPort(flags);
  const listener = await running(port);
  if (!listener) problems.add(await portBusy(port ?? GUIDED_PORT) ? "port_busy" : "proxy_stopped");
  const profile = flags.has("profile") ? loadSelection(text(flags, "profile") ?? "")
    : listener?.profile && readSelection(listener.profile);
  let client = flags.has("client") ? selectedClient(flags) : null;
  if (flags.has("key-file") && !profile) problems.add("invalid_tool_key");
  if (profile) {
    if (flags.has("model") && text(flags, "model") !== profile.service_id) problems.add("model_mismatch");
    if (listener && listener.profileHash !== canonicalHashHex(profile)) problems.add("wrong_proxy");
    if (profile.expires_at_unix <= Date.now() / 1000) problems.add("profile_expired");
    if (client) {
      try { checkClient(profile, client); } catch { problems.add("client_mismatch"); }
    }
  }

  const directory = listener?.directory ?? readDirectoryUrl(marketDefaults(flags))!;
  const model = profile?.service_id ?? text(flags, "model");
  const protocol = profile?.protocol ?? (client && clientRequirements(client).protocol);
  const allowLocalEndpoints = listener?.allowLocal ?? isOn(flags, "allow-local-sellers");
  const catalog = await new DirectoryDiscoveryAdapter(directory, { allowLocalEndpoints }).catalog({ model }).catch(() => null);
  if (!catalog) problems.add("directory_unavailable");
  let signer: string | null = null;
  let account: BuyerAccount | null = null;
  let approved: boolean | null = null;
  let buyer: SettlementAdapter | undefined;
  try {
    buyer = effectiveWallet(flags, listener);
    signer = buyer.address.slice(0, 6) + "…" + buyer.address.slice(-5);
  } catch (error) { problems.add(error instanceof MarketError ? error.code : "no_wallet"); }
  if (buyer) {
    try {
      [account, approved] = await Promise.all([buyer.getBuyerAccount(), buyer.isModuleApproved()]);
      if (!account || account.availableStroops + account.lockedStroops === 0n) problems.add("no_funds");
      if (account && account.buyerPkHex !== buyer.signerPkHex) problems.add("wrong_wallet");
      if (!approved) problems.add("no_approval");
    } catch { problems.add("ledger_unavailable"); }
  }
  const checkedTools = [];
  let lastVerified: { request_id: string; at_ms: number; client: string } | null = null;
  if (profile && buyer) {
    let db: MarketStore | undefined;
    try {
      db = new MarketStore();
      if (db.id !== channelStoreKey(buyer)) throw new Error();
      const journal = new BudgetJournal(db, profile);
      const profileHash = canonicalHashHex(profile);
      const inspect = () => {
        if (flags.has("key-file")) {
          try {
            const { tool } = journal.workspace.authenticate(readPrivateFile(text(flags, "key-file") ?? ""), profile);
            if (client && client !== tool.client) throw new Error();
            client = tool.client;
            return [tool];
          } catch { problems.add("invalid_tool_key"); return []; }
        }
        const active = db!.rows<{ project: string }>("SELECT DISTINCT project FROM tools WHERE revoked IS NULL AND expires>?", Date.now());
        return active.flatMap(({ project }) => journal.workspace.list(localOperator(project)))
          .filter((t) => !t.revoked && t.expires > Date.now() && (!client || t.client === client) &&
            canonicalHashHex(t.profile) === profileHash);
      };
      for (const tool of inspect()) {
        checkedTools.push({ tool, balances: journal.balances(tool) });
        const verified = journal.lastVerified(tool);
        if (verified && verified.at_ms > (lastVerified?.at_ms ?? 0)) lastVerified = verified;
      }
    } catch { if (listener?.profile) problems.add("journal_unavailable"); }
    finally { db?.close(); }
  }

  const policy = profile && effectiveProfile(profile, listener);
  const rows = (catalog?.candidates ?? []).map((c) => {
    if (policy) return evaluateForClient(c, policy, client);
    const excluded: string[] = [];
    if (!c.manifest.settlement_chains.includes("stellar-testnet")) excluded.push("network");
    if (model && c.offering.service_id !== model) excluded.push("model");
    if (protocol && !c.offering.protocols.includes(protocol)) excluded.push("protocol");
    if (client && clientRequirements(client).tools && c.offering.supports_tools !== true) excluded.push("tools");
    if (listener?.requiredEncryption && !c.manifest.encryption_x25519_pk) excluded.push("encryption");
    if (listener?.mode === "tee_only") excluded.push("unverified_hardware");
    try { processorsFor(c.offering); } catch { excluded.push("processors"); }
    return { candidate: c, excluded, expected: null, cold: null, maximum: null };
  });
  const eligible = rows.filter((r) => !r.excluded.length);
  if (catalog && !eligible.length) problems.add("no_coverage");

  const offers = eligible.map(({ candidate: c, expected, cold, maximum }) => ({
    model: c.offering.service_id, seller: c.seller_id, processors: processorsFor(c.offering),
    protocols: c.offering.protocols, encryption: Boolean(c.manifest.encryption_x25519_pk),
    tools: c.offering.supports_tools ?? null, reasoning: c.offering.supports_reasoning ?? null,
    evidence: c.offering.tee_attestation_url ? "linked" : c.offering.hardware_hint ? "declared" : "unknown",
    verified_execution: false, expires_at_unix: manifestExpiresAt(c.manifest), measured_at_unix: c.last_probe_at_unix ?? null,
    estimated_nusd: expected?.toString() ?? null, cold_nusd: cold?.toString() ?? null,
    workload_maximum_stroops: maximum?.toString() ?? null,
    reserve: maximum !== null && buyer && account ? previewLock(buyer, account, c.seller_id, maximum, listener) : null,
  }));
  if (account && offers.length && offers.every((offer) => offer.reserve?.sufficient === false)) problems.add("no_funds");
  let fundable = false;
  const budgets = checkedTools.map(({ tool, balances }) => {
    const primary = conversationSeller(tool.profile, tool.client);
    // A cheap quote and a sufficient reserve must belong to the same
    // available seller. A pending channel can tie up funds on a different one.
    const affordable = eligible.filter(({ maximum, candidate }) => (!primary || candidate.seller_id === primary) &&
      maximum !== null && Object.values(balances).every((scope) => scope.remaining >= maximum));
    if (affordable.some(row => offers.some(o => o.seller === row.candidate.seller_id && o.reserve?.sufficient))) {
      fundable = true;
    }
    return {
      tool: tool.id, label: tool.label, client: tool.client, project: tool.project, expires_at_unix: Math.floor(tool.expires / 1000),
      workload_fits: affordable.length > 0,
      limits: Object.entries(balances).map(([scope, values]) => ({
        scope, limit: values.limit.toString(), checked: values.checked.toString(),
        held: values.held.toString(), remaining: values.remaining.toString(),
      })),
    };
  });
  if (budgets.length && eligible.length) {
    if (!budgets.some((b) => b.workload_fits)) problems.add("budget_blocked");
    else if (account && !fundable) problems.add("no_funds");
  }
  const base = listener && localBase(listener);
  const excluded: Record<string, number> = {};
  for (const row of rows) for (const reason of row.excluded) excluded[reason] = (excluded[reason] ?? 0) + 1;
  return {
    schema: "starcast-diagnose-v1", version: CLI_VERSION, node: process.versions.node, network: "stellar-testnet",
    no_spend: true, ok: problems.size === 0, client, protocol, verified_client: false,
    tool_key_checked: flags.has("key-file") && budgets.length === 1,
    ready_for_planned_workload: flags.has("key-file") && problems.size === 0 && budgets.some((b) => b.workload_fits),
    proxy: {
      running: Boolean(listener), port: listener?.port ?? port ?? GUIDED_PORT, root: base,
      base_url: base && (protocol === "anthropic-messages" ? base : base + "/v1"),
      endpoint: base && protocol ? base + ENDPOINTS[protocol] : null,
      encryption: listener ? listener.requiredEncryption ? "required" : "automatic" : null,
      secrets: listener?.masking ?? null, authentication: listener?.protected ?? null, mode: listener?.mode ?? null,
      strict: Boolean(listener?.profileHash), buyer_gateway: listener?.gateway ?? false,
    },
    wallet: {
      signer_location: !signer ? null : listener?.gateway ? "customer_gateway" : flags.has("wallet") ? "command_line" :
        process.env.STARCAST_WALLET_SECRET ? "environment" : existsSync(clientKeyPath()) ? "cli_wallet" : "local_wallet",
      address: signer, approved, available_stroops: account?.availableStroops.toString() ?? null,
      locked_stroops: account?.lockedStroops.toString() ?? null,
    },
    directory: { coverage: catalog?.coverage ?? null, inspected: rows.length, eligible: eligible.length, exclusions: excluded },
    offers, policy: {
      model: profile?.service_id ?? null, policy_version: profile?.policy_version ?? null,
      selection_id: profile?.selection_id ?? null,
      max_output_tokens: profile?.max_output_tokens ?? null,
      max_input_nusd_per_token: profile ? effectiveProfile(profile, listener).max_input_nusd_per_token : listener?.maxInputRate ?? null,
      max_output_nusd_per_token: profile ? effectiveProfile(profile, listener).max_output_nusd_per_token : listener?.maxOutputRate ?? null,
      max_turn_stroops: profile?.max_turn_stroops ?? null, daily_budget_stroops: profile?.daily_budget_stroops ?? null,
    },
    budgets, last_verified: lastVerified, issues: [...problems].map((code) => ({ code, remedy: REMEDIES[code] })),
  };
}
