#!/usr/bin/env node
/** Offline inventory and rollback checks. Never installs a unit, restarts a service or reads a credential. */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createRequire } from "node:module";
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const SERVICES = ["protocol", "directory", "points", "node"];
const SHIMS = ["modal-shim.mjs", "phala-shim.mjs", "web-server.mjs"];
const mandatory = ["starcast-node-modal", "starcast-node-phala", "starcast-directory", "starcast-points",
  "starcast-modal-shim", "starcast-phala-shim", "starcast-web"].map((name) => name + ".service");
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const digest = (data) => hash(JSON.stringify(data));
const requireValue = (yes, message) => { if (!yes) throw new Error(message); };

function checkSettings(source, path, label, expected) {
  const config = read(join(source, path)).toString();
  for (const [name, value] of Object.entries(expected)) {
    const values = [...config.matchAll(new RegExp('^\\s*' + name + ':\\s*"([^"]+)"', "gm"))];
    requireValue(values.length === 1 && values[0][1] === value, "Unexpected Testnet " + label + " setting " + name);
  }
}

function serviceCommand(source, name) {
  const text = read(join(source, "infra/systemd/starcast-" + name + ".service")).toString();
  const commands = [...text.matchAll(/^ExecStart=(.+)$/gm)];
  const command = commands[0]?.[1] ?? "";
  const args = command.split(/\s+/);
  requireValue(commands.length === 1 && args.includes("--require-state") &&
    !args.some((flag) => /^--[^ ]+=/.test(flag) || ["--initialize-state", "--allow-unprobed",
      "--lifecycle-replay", "--read-replica", "--allow-incomplete-finalization", "--network-passphrase"].includes(flag)),
    "Unexpected supervised launch or missing state guard for " + name);
  if (name.startsWith("node-")) {
    requireValue(args.at(-1) === "$STARCAST_SELLER_RELEASE_FLAGS" &&
      !/--publish|--confirm-rights|STARCAST_SELLER_RELEASE_FLAGS=/.test(text),
      "Seller publication must remain operator-controlled");
  }
  return command;
}

/** These are the reviewed public Testnet settings. No runtime or release flag can select another network. */
export function readiness(source) {
  const { Networks, Asset } = createRequire(new URL("../packages/starcast-protocol/package.json", import.meta.url))("@stellar/stellar-sdk");
  const settings = {
    chain: "stellar-testnet",
    networkPassphrase: Networks.TESTNET,
    channelsContract: "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S",
    depositsContract: "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO",
    usdcContract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
    usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
    rpcUrl: "https://soroban-testnet.stellar.org",
    horizonUrl: "https://horizon-testnet.stellar.org",
  };
  requireValue(new Asset("USDC", settings.usdcIssuer).contractId(Networks.TESTNET) === settings.usdcContract,
    "Testnet asset and issuer disagree");
  checkSettings(source, "packages/starcast-web/src/lib/config.ts", "web", settings);
  checkSettings(source, "cli/src/shared/config.ts", "CLI", {
    networkPassphrase: settings.networkPassphrase, tokenContractId: settings.usdcContract,
    assetCode: "USDC", assetIssuer: settings.usdcIssuer,
  });
  checkSettings(source, "cli/src/v2_account.ts", "CLI", {
    channelsContractId: settings.channelsContract, depositsContractId: settings.depositsContract, rpcUrl: settings.rpcUrl,
  });
  for (const seller of ["node-modal", "node-phala"]) serviceCommand(source, seller);
  const probes = "/var/lib/starcast-directory/probes.json";
  for (const name of ["directory", "points"]) {
    const command = serviceCommand(source, name);
    if (name === "points") requireValue(command.split(/\s+/).includes("--lifecycle"), "Missing lifecycle projection");
    const expected = {
      "--rpc-url": settings.rpcUrl,
      "--channels-contract": settings.channelsContract,
      "--deposits-contract": name === "points"
        ? [settings.depositsContract, "CD4RXD6KH4KG6LV6XRX2NVATGLMC27C3NGWZJCJGJ5MLOZQ524OCSIB4"] : settings.depositsContract,
      ...(name === "directory" ?
        { "--chain": settings.chain, "--testnet-faucet-usdc-issuer": settings.usdcIssuer, "--probe-export": probes } :
        { "--usdc-asset": "USDC:" + settings.usdcIssuer, "--horizon-url": settings.horizonUrl, "--activity-source": probes,
          "--start-ledger": "6438480", "--deposits-start-ledger": ["6438478", "6424237"] }),
    };
    for (const [flag, value] of Object.entries(expected)) {
      const matches = [...command.matchAll(new RegExp(" " + flag + " (\\S+)", "g"))];
      const allowed = Array.isArray(value) ? value : [value];
      requireValue(digest(matches.map((m) => m[1])) === digest(allowed), "Unexpected Testnet service option " + flag);
    }
    requireValue(!/--network-passphrase|stellar-mainnet|--allow-incomplete-finalization/.test(command),
      "Release limited to Testnet with complete audits");
  }
  return {
    target: settings, mainnet_allowed: false, formats: releaseFormats(source),
    production_review_required: [
      "Independent contract, custody and obligations review", "Production network and asset qualification",
      "Provider distribution rights and enforced exposure limits", "Owned settlement and withdrawal incident drills",
    ],
  };
}

function read(path) {
  requireValue(lstatSync(path).isFile(), "Expected a regular release file");
  return readFileSync(path);
}

function files(dir, names) {
  return Object.fromEntries([...names].sort().map((name) => [name, hash(read(join(dir, name)))]));
}

function tree(directory, prefix = "") {
  requireValue(lstatSync(join(directory, prefix)).isDirectory(), "Expected a regular release folder");
  const names = [];
  for (const item of readdirSync(join(directory, prefix), { withFileTypes: true })) {
    if (item.name === ".test") continue;
    requireValue(!item.isSymbolicLink(), "Unexpected link inside release assets");
    const path = join(prefix, item.name);
    if (item.isDirectory()) names.push(...tree(directory, path));
    else names.push(path);
  }
  return names;
}

function localAssets(payload) {
  const packages = {};
  for (const name of SERVICES) {
    const root = join(payload, "packages", "starcast-" + name);
    const pkg = JSON.parse(read(join(root, "package.json")));
    requireValue(pkg.name === "@starcast/" + name && typeof pkg.version === "string", "Unexpected package identity");
    const entries = files(root, ["package.json", "package-lock.json", ...tree(root, "dist")]);
    requireValue(entries["dist/index.js"] && (name === "protocol" || entries["dist/cli.js"]), "Incomplete service build");
    packages[name] = { version: pkg.version, sha256: digest(entries), lock: entries["package-lock.json"] };
  }
  const root = join(payload, "web-dist");
  const entries = files(root, tree(root));
  const script = /src="\/(assets\/[^"]+\.js)"/.exec(read(join(root, "index.html")).toString())?.[1];
  requireValue(script && entries[script], "The web build has no local entry script");
  return { packages, web: { sha256: digest(entries), index: entries["index.html"], script } };
}

function policy(value) {
  const directives = {};
  for (const text of value.split(";")) {
    if (!text.trim()) continue;
    const [name, ...tokens] = text.trim().split(/\s+/);
    requireValue(!directives[name], "Repeated policy directive");
    directives[name] = tokens.sort();
  }
  return Object.fromEntries(Object.entries(directives).sort(([a], [b]) => a.localeCompare(b)));
}

function metaPolicy(html) {
  const match = /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"/i.exec(html);
  requireValue(match, "No web content security policy");
  return policy(match[1]);
}

function desktopPolicy(source) {
  const root = join(source, "packages/starcast-desktop/src-tauri");
  const app = JSON.parse(read(join(root, "tauri.conf.json")));
  const capability = JSON.parse(read(join(root, "capabilities/main.json")));
  const csp = metaPolicy(read(join(source, "packages/starcast-web/desktop.html")).toString());
  requireValue(digest(csp["connect-src"]) === digest(["'self'", "http://ipc.localhost", "ipc:"]) &&
    digest(csp["script-src"]) === digest(["'self'"]) && digest(csp["default-src"]) === digest(["'none'"]),
    "Desktop page must use only local IPC");
  const build = read(join(root, "build.rs")).toString();
  const commands = [...build.matchAll(/^\s*"([a-z_]+)",$/gm)].map((match) => "allow-" + match[1].replaceAll("_", "-"));
  const permissions = ["core:window:allow-start-dragging", "core:window:allow-internal-toggle-maximize", ...commands].sort();
  requireValue(app.identifier === "run.0ai.starcast" && digest(app.app.security.capabilities) === digest(["main"]) &&
    capability.identifier === "main" && capability.local === true && !Object.hasOwn(capability, "remote") &&
    digest(capability.windows) === digest(["main"]) && digest([...capability.permissions].sort()) === digest(permissions) &&
    digest(commands.filter((name) => name.startsWith("allow-net-")).sort()) ===
      digest(["allow-net-cancel", "allow-net-open", "allow-net-read"]), "Unexpected desktop permissions");
  const entry = read(join(root, "src/main.rs")).toString();
  requireValue(/#\[cfg\(all\(feature = "drive", not\(debug_assertions\)\)\)\]\s*compile_error!\(/.test(entry),
    "Missing desktop release guard for the test driver");
  return { csp, permissions };
}

/** Exercise the real shim and both effective policies using a private, ephemeral loopback port. */
export async function checkPolicies(source, webRoot, shim = join(source, "infra/shims/web-server.mjs")) {
  const child = spawn(process.execPath, [resolve(shim)], {
    env: { WEB_ROOT: resolve(webRoot), WEB_HOST: "127.0.0.1", WEB_PORT: "0" }, stdio: ["ignore", "pipe", "ignore"],
  });
  const closed = once(child, "close");
  const deadline = AbortSignal.timeout(10_000);
  const timeout = () => child.kill("SIGKILL");
  deadline.addEventListener("abort", timeout);
  try {
    const ready = await Promise.race([once(child.stdout, "data"), closed]);
    const port = /listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(String(ready[0]))?.[1];
    requireValue(port && Number(port) > 0, "Web shim failed to start for the loopback check");
    const response = await fetch("http://127.0.0.1:" + port + "/", { redirect: "error", signal: deadline });
    requireValue(response.ok && response.headers.get("x-content-type-options") === "nosniff", "Missing web response headers");
    const header = policy(response.headers.get("content-security-policy") || "");
    const actual = metaPolicy(await response.text());
    const sourcePolicy = metaPolicy(read(join(source, "packages/starcast-web/index.html")).toString());
    requireValue(digest(sourcePolicy) === digest(actual), "The compiled app and the source use different network policies");
    const { ["frame-ancestors"]: parents, ...shared } = header;
    requireValue(digest(parents ?? []) === digest(["'none'"]) && digest(shared) === digest(actual),
      "Web response headers and HTML content security policies differ");
    for (const key of ["script-src", "font-src", "default-src"]) {
      requireValue(digest(actual[key] ?? []) === digest(["'self'"]), "A local-only resource policy was broadened");
    }
    const network = read(join(source, "packages/starcast-desktop/src-tauri/src/network.rs")).toString();
    const allow = /pub const HOSTS:[^=]+=\s*\[([^\]]+)\]/.exec(network)?.[1];
    const hosts = [...(allow ?? "").matchAll(/"([^"]+)"/g)].map((m) => m[1]).sort();
    const allowed = actual["connect-src"];
    const desired = ["'self'", "https://starcast-gateway.0ai.run", ...hosts.map((h) => "https://" + h)].sort();
    requireValue(hosts.length && !hosts.includes("starcast-gateway.0ai.run") &&
      digest(allowed ?? []) === digest(desired), "Desktop and web network permissions differ or the desktop admits the relay");
    return { web: actual, header, desktop_hosts: hosts, desktop: desktopPolicy(source) };
  } finally {
    child.kill("SIGTERM");
    await closed;
    deadline.removeEventListener("abort", timeout);
  }
}

function external(shims, units, relay) {
  const templates = readdirSync(units).filter((p) => /^starcast-[a-z-]+\.service$/.test(p));
  const modules = readdirSync(relay).filter((p) => /^(?!test_)[a-z_]+\.py$/.test(p) || ["uv.lock", "pyproject.toml"].includes(p));
  requireValue(mandatory.every((name) => templates.includes(name)), "Missing service unit");
  requireValue(modules.includes("bedrock_relay_server.py") && modules.includes("relay_upstreams.py"), "Missing relay sources");
  return { shims: files(shims, SHIMS), units: files(units, templates), relay: files(relay, modules) };
}

function checkExternal(target, installed) {
  for (const name of mandatory) {
    requireValue(installed.units[name] === target.units[name], "Install the reviewed service template before rollout: " + name);
  }
  for (const name of SHIMS) {
    requireValue(installed.shims[name] === target.shims[name], "Install the reviewed shim before rollout: " + name);
  }
}

function releaseFormats(source) {
  const formats = JSON.parse(read(join(source, "infra/release-formats.json")));
  const names = ["backup", "service_arguments", "shim_api", "directory", "points", "lifecycle", "seller", "phala", "history",
    "probe_export", "provider", "cli_authority", "gateway", "cli_channels", "selection", "cli_receipts",
    "web_chat", "web_database", "activity", "channel_records", "transfer_records", "desktop_wallet"];
  requireValue(formats.protocol === "v2.1" && names.every((key) => Number.isSafeInteger(formats[key]) && formats[key] > 0),
    "Missing or invalid compatibility generation");
  // The CLI and web trade these files in both directions, independently of service updates.
  const web = read(join(source, "packages/starcast-web/src/lib/selection.ts")).toString();
  for (const [name, version, path] of [
    ["starcast-selection", formats.selection, "v2_market.ts"],
    ["starcast-cli-receipts", formats.cli_receipts, "v2_journal.ts"],
  ]) {
    const expected = '"' + name + "-v" + version + '"';
    requireValue(web.includes(expected) && read(join(source, "cli/src", path)).toString().includes(expected),
      "Incompatible web and CLI exchange format");
  }
  for (const [key, path, pattern] of [
    ["seller", "packages/starcast-node/src/operator.ts", /const SELLER_STATE_VERSION = (\d+);/],
    ["gateway", "cli/src/v2_gateway.ts", /"starcast-gateway-v(\d+)"/],
    ["cli_authority", "cli/src/v2_market_store.ts", /CHECK\(version=(\d+)\)/],
    ["web_database", "packages/starcast-web/src/lib/database.ts", /const VERSION = (\d+);/],
    ["desktop_wallet", "packages/starcast-web/src/desktop/money.ts", /const KEPT_VERSION = (\d+);/],
    ["web_chat", "packages/starcast-web/src/lib/chat_history.ts", /"enc\.chat\.v(\d+)\."/],
    ["activity", "packages/starcast-web/src/lib/activity.ts", /"starcast-activity-v(\d+)"/],
    ["transfer_records", "packages/starcast-web/src/lib/transfers.ts", /"starcast\.v2\.transfer\.v(\d+)\."/],
  ]) {
    const version = pattern.exec(read(join(source, path)).toString())?.[1];
    requireValue(Number(version) === formats[key], "Storage compatibility generation mismatch for " + key);
  }
  return formats;
}

function packageVersion(root, name) {
  const pkg = JSON.parse(read(join(root, "package.json")));
  const lock = JSON.parse(read(join(root, "package-lock.json")));
  requireValue(pkg.name === name && typeof pkg.version === "string" && lock.name === name && lock.version === pkg.version,
    "Inconsistent package version for " + name);
  return pkg.version;
}

export async function record({ source, payload, revision, shims, units, relay }) {
  requireValue(/^[0-9a-f]{40}$/.test(revision), "Expected a full commit ID");
  const { target: settlement, formats: state } = readiness(source);
  const target = external(join(source, "infra/shims"), join(source, "infra/systemd"), join(source, "ml"));
  const observed = shims || units || relay ? external(shims, units, relay) : null;
  if (observed) checkExternal(target, observed);
  const assets = localAssets(payload);
  const policies = await checkPolicies(source, join(payload, "web-dist"),
    shims ? join(shims, "web-server.mjs") : undefined);
  const desktop = files(source, [
    "packages/starcast-desktop/src-tauri/src/network.rs", "packages/starcast-desktop/src-tauri/src/commands.rs",
    "packages/starcast-desktop/src/bridge.js", "packages/starcast-web/src/desktop/bridge.ts",
    "packages/starcast-web/src/desktop/money.ts", "packages/starcast-web/src/desktop/useMoney.ts",
    "packages/starcast-desktop/package-lock.json", "packages/starcast-desktop/src-tauri/Cargo.lock",
    "packages/starcast-desktop/src-tauri/Cargo.toml", "packages/starcast-desktop/src-tauri/tauri.conf.json",
    "packages/starcast-desktop/src-tauri/capabilities/main.json", "packages/starcast-desktop/src-tauri/build.rs",
    "packages/starcast-desktop/src-tauri/src/main.rs", "packages/starcast-web/desktop.html",
  ]);
  const desktopVersion = packageVersion(join(source, "packages/starcast-desktop"), "@starcast/desktop");
  requireValue(desktopVersion === JSON.parse(read(join(source, "packages/starcast-desktop/src-tauri/tauri.conf.json"))).version,
    "Inconsistent desktop version");
  const cli = join(source, "cli");
  const web = join(source, "packages/starcast-web");
  const compatibility = {
    wire: hash(read(join(source, "packages/starcast-protocol/testdata/v2_wire_vectors.json"))),
    state, network: digest(policies), settlement,
  };
  const inventory = {
    version: 1, revision, node: process.versions.node, assets, compatibility, policies, desktop,
    desktop_version: desktopVersion, cli_version: packageVersion(cli, "starcast"),
    cli: files(cli, ["package-lock.json", "src/shared/config.ts", "src/v2_account.ts", "src/v2_market_store.ts",
      "src/v2_market.ts", "src/v2_channel.ts", "src/v2_gateway.ts", "src/v2_journal.ts"]),
    client_storage: files(join(web, "src/lib"), ["activity.ts", "channel_records.ts", "database.ts", "chat_history.ts", "selection.ts", "transfers.ts"]),
    web_version: packageVersion(web, "@starcast/web"),
    web_lock: hash(read(join(web, "package-lock.json"))), target, observed,
  };
  writeFileSync(join(payload, "RELEASE.json"), JSON.stringify({ inventory, sha256: digest(inventory) }, null, 2) + "\n",
    { flag: "wx", flush: true });
  return inventory;
}

export function verify(payload, revision) {
  const { inventory, sha256 } = JSON.parse(read(join(payload, "RELEASE.json")));
  requireValue(inventory.version === 1 && digest(inventory) === sha256, "Corrupt release inventory");
  requireValue(inventory.revision === revision, "Unexpected release revision");
  requireValue(digest(localAssets(payload)) === digest(inventory.assets), "The built assets no longer match their inventory");
  return inventory;
}

export function checkRollback(payload, previous, revision) {
  const next = verify(payload, revision);
  const before = verify(previous, read(join(previous, "COMMIT")).toString().trim());
  requireValue(digest(next.compatibility) === digest(before.compatibility),
    "Rollback would change wire, network or state compatibility. Rehearse a coordinated migration first");
  // The running units and shims stay installed. Any incompatible change to their CLI or data format
  // must change release-formats.json and therefore cannot pass the comparison above.
  return before;
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const keys = ["source", "payload", "revision", "shims", "units", "relay", "previous"];
  const { values } = parseArgs({ args, options: Object.fromEntries(keys.map((key) => [key, { type: "string" }])) });
  let result;
  if (command === "readiness") {
    console.log(JSON.stringify(readiness(values.source ?? "."), null, 2));
    return;
  }
  if (command === "record") result = await record(values);
  else if (command === "verify") result = verify(values.payload, values.revision);
  else if (command === "rollback-check") result = checkRollback(values.payload, values.previous, values.revision);
  else throw new Error("Use record, verify or rollback-check with --payload DIR and --revision SHA");
  console.log("Verified release " + result.revision);
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.code || error instanceof SyntaxError ? "Cannot read release inventory or assets" : error.message);
    process.exitCode = 1;
  });
}
