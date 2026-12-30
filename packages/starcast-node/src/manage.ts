import { join } from "node:path";
import { readRecord } from "@starcast/protocol";
import { ChannelBook, DEFAULT_SELLER_POLICY } from "./channel_book.js";
import { readNodeConfig, readSellerSecret } from "./config.js";
import { sellerEarnings } from "./earnings.js";
import { acquireWriter, readText } from "./local_state.js";
import { changeInstructions, instructions, priceConflicts, sellerState } from "./operator.js";
import { readArgs, readConfigFile, reviewedPrices, sellerHome } from "./sell.js";
import { FileChannelStore } from "./store.js";

export const MANAGE_HELP = `Usage: starcast-node manage <action> [--config FILE] [options]

  status                  Current local intent, last owner heartbeat and service state
  initialize              Pin a new seller identity to a verified persistent volume
  initialize --upgrade    Verify existing provider journals and upgrade a legacy seller marker
  earnings                Receipts, voucher deadlines, settlement and private upstream expenses
                          Optional --ledger FILE, --probes FILE and --shim FILE for local evidence
  pause [--service ID]    Stop admission. Receipts, vouchers and close stay available.
  resume [--service ID]   Resume after a fresh health check. Per-service pauses are separate.
  price --service ID      Use --price-in N --price-out N or --rates FILE for all rates
  drain                   Stop admissions, finish streams, settle, remain paused
  retire                  Drain and permanently remove this seller from service
  settle --channel HEX    Settle one idle channel with the latest valid voucher
  recover                 With the daemon stopped, settle outstanding channels without listing
  reconcile               With the daemon stopped, match a provider attempt to its invoice
                          --service ID --attempt ID --cost-micro N --evidence REFERENCE

Changes are previews until --apply is present. Only this local machine can make changes.
Check seller, network and contract in status. Repeat their values on preview and apply with
--seller-address G... --chain stellar-testnet --channels-contract C... to refuse a different target.
For pause, resume, price, drain, retire and settle use --if-revision N with desired.revision
from status to stop if the saved instructions changed after review.
--chain stellar-mainnet is required for Mainnet changes.
The config and key default to the files created by sell. STARCAST_STATE_DIR replaces ~/.starcast
for those files only. Keep the same data_dir for vouchers. For a custom key set
STARCAST_NODE_SECRET_FILE or STARCAST_NODE_SECRET.
Output is JSON. Keep earnings exports private.`;

export async function manage(args: string[], env: NodeJS.ProcessEnv, log: (line: string) => void): Promise<void> {
  const [action, ...tail] = args;
  if (!action || action === "--help") return log(MANAGE_HELP);
  const flags = readArgs(tail, {
    config: { type: "string" }, chain: { type: "string" }, apply: { type: "boolean" },
    "seller-address": { type: "string" }, "channels-contract": { type: "string" }, upgrade: { type: "boolean" },
    "if-revision": { type: "string" },
    channel: { type: "string" }, service: { type: "string" }, rates: { type: "string" },
    "price-in": { type: "string" }, "price-out": { type: "string" },
    ledger: { type: "string" }, probes: { type: "string" }, shim: { type: "string" },
    attempt: { type: "string" }, "cost-micro": { type: "string" }, evidence: { type: "string" },
  } as const, "Unexpected argument. Run starcast-node manage --help.");
  const allowed: Record<string, string[]> = {
    status: [], initialize: ["upgrade"], earnings: ["ledger", "probes", "shim"],
    pause: ["service", "if-revision"], resume: ["service", "if-revision"],
    price: ["service", "price-in", "price-out", "rates", "if-revision"], drain: ["if-revision"], retire: ["if-revision"],
    settle: ["channel", "if-revision"], recover: [], reconcile: ["service", "attempt", "cost-micro", "evidence"],
  };
  if (!Object.hasOwn(allowed, action) || Object.keys(flags).some((name) =>
    !["config", "chain", "apply", "seller-address", "channels-contract", ...allowed[action]!].includes(name))) {
    throw new Error("Invalid operation. Run starcast-node manage --help.");
  }
  for (const flag of ["--seller-address", "--channels-contract", "--chain", "--config", "--if-revision"]) {
    if (tail.filter(arg => arg === flag || arg.startsWith(flag + "=")).length > 1) {
      throw new Error("Specify each seller target option only once.");
    }
  }
  const home = sellerHome(env);
  const config = readConfigFile(flags.config ?? join(home, "config.json"));
  const mainnet = config.chain === "stellar-mainnet";
  if ((flags.chain !== undefined && flags.chain !== (config.chain ?? "stellar-testnet")) ||
      (mainnet && flags.apply && flags.chain !== "stellar-mainnet")) throw new Error("Select the config's chain explicitly");
  const secret = readSellerSecret({
    ...env, STARCAST_NODE_SECRET_FILE: env.STARCAST_NODE_SECRET_FILE ??
      join(home, mainnet ? "seller-mainnet.secret" : "seller.secret"),
  });
  const options = readNodeConfig(config, secret);
  const target = {
    seller: options.signer.stellarAddress, network: options.settlement.chain,
    contract: options.settlement.domain.channelsContractId,
  };
  const reviewed = readRecord(config.onboarding ?? {}, "onboarding").seller_address;
  if ((reviewed != null && reviewed !== target.seller) ||
      (flags["seller-address"] !== undefined && flags["seller-address"] !== target.seller)) {
    throw new Error("The reviewed seller address does not match the configured key.");
  }
  if (flags["channels-contract"] !== undefined && flags["channels-contract"] !== target.contract) {
    throw new Error("The reviewed channels contract does not match the configured contract.");
  }
  const store = options.store;
  if (!(store instanceof FileChannelStore)) throw new Error("A persistent seller is required");
  const dir = store.directory;
  const print = (result: object) => log(JSON.stringify({ ...result, ...target }, null, 2));
  const identity = await sellerState(options, "inspect");
  if (action === "initialize") {
    const legacy = identity.initialized && identity.version === 1;
    const upgradeHelp = "With the seller stopped, use the original reviewed provider configuration and run initialize --upgrade --apply to verify existing journals and upgrade the seller marker.";
    if (flags.upgrade && !legacy) throw new Error("Upgrade requires an existing legacy seller marker. Check the mounted volume.");
    if (flags.apply && legacy && !flags.upgrade) throw new Error(upgradeHelp);
    if (!flags.apply || (identity.initialized && !legacy)) {
      return print({ applied: false, ...identity, message: legacy ? upgradeHelp :
        identity.initialized ? "Already initialized." :
        "Check the persistent volume. Restore any existing backup before initializing a new seller with --apply." });
    }
    const owner = await acquireWriter(dir, "seller");
    store.owner = owner;
    try {
      await store.load();
      await store.loadOpenings();
      await instructions(dir);
      return print({ applied: true, ...await sellerState(options, flags.upgrade ? "upgrade" : "initialize") });
    } finally {
      await owner.release();
    }
  }
  if (action === "status") {
    const raw = await readText(join(dir, "status.json"));
    const snapshot = raw ? JSON.parse(raw) : null;
    const age = Date.now() - snapshot?.captured_at;
    const fresh = snapshot?.running === true && age >= 0 && age < 15_000;
    const desired = await instructions(dir);
    return print({
      version: 1, desired, fresh, last_snapshot: snapshot,
      price_conflicts: priceConflicts(desired, reviewedPrices(config)),
      private_manifest: fresh && !options.directoryUrl ? await readText(join(dir, "manifest.json")).then((v) => v && JSON.parse(v)) : undefined,
    });
  }
  if (action === "earnings") {
    return print(await sellerEarnings(options, {
      ledger: flags.ledger ? readConfigFile(flags.ledger) : undefined,
      probes: flags.probes ? readConfigFile(flags.probes) : undefined,
      shim: flags.shim ? readConfigFile(flags.shim) : undefined,
    }));
  }
  if (action === "recover" || action === "reconcile") {
    const plugin = options.plugins.find((item) => item.privateRoute?.model === flags.service);
    if (action === "reconcile" && (!plugin?.budget || !flags.attempt || !flags.evidence ||
        !/^\d{1,24}$/.test(flags["cost-micro"] ?? ""))) throw new Error("Supply --service, --attempt, --cost-micro and --evidence");
    if (!flags.apply) {
      return print({ applied: false, action,
        ...(action === "recover" ? { open_channels: (await store.load()).length, pending_openings: (await store.loadOpenings()).length } :
          { service: flags.service, attempt: flags.attempt, cost_micro: flags["cost-micro"] }),
        message: "Review locally. Add --apply with the seller stopped." });
    }
    const owner = await acquireWriter(dir, "seller");
    store.owner = owner;
    try {
      if (action === "reconcile") {
        await plugin!.budget!.reconcile(flags.attempt!, BigInt(flags["cost-micro"]!), flags.evidence!);
        return print({ applied: true, service: flags.service, attempt: flags.attempt });
      }
      const book = new ChannelBook({
        signer: options.signer, settlement: options.settlement, store,
        policy: { ...DEFAULT_SELLER_POLICY, ...options.policy }, now: Date.now, log: () => {},
      });
      await book.load();
      await book.settleAll();
      if (book.size || book.pendingOpenings) throw new Error("Some obligations remain. Inspect earnings and retry recovery.");
      return print({ recovered: true, open_channels: 0, pending_openings: 0 });
    } finally {
      await owner.release();
    }
  }
  if (action === "settle" && !(await store.load()).some((row) => row.channelIdHex === flags.channel)) {
    throw new Error("Choose an outstanding channel from the local earnings report");
  }
  return print(await changeInstructions(dir, config, {
    action, service: flags.service, channel: flags.channel, rates: flags.rates, apply: flags.apply,
    input: flags["price-in"], output: flags["price-out"], ifRevision: flags["if-revision"],
  }));
}
