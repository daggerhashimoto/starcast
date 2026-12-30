#!/usr/bin/env node
/** `starcast`: buy and sell AI inference by the token, paid in USDC on Stellar. */

import { TESTNET_DEFAULTS } from "./shared/config.js";
import type { ProxyHttpOptions } from "./shared/http.js";
import { optionText, programCommand, redactSecrets } from "./shared/safe_text.js";
import { V2_TESTNET, terminalAsk } from "./v2_account.js";
import { type Flags, V2_HELP, buyerCommands, cmdV2Vault, marketDefaults, openV2Proxy } from "./v2_cli.js";
import { checkGatewayFunding, requirePersonalState, selectGateway } from "./v2_gateway.js";
import { cmdInit } from "./v2_init.js";
import { MARKET_HELP, printMarket, runMarket } from "./v2_market_cli.js";
import { DEFAULT_V2_PORT } from "./v2_proxy.js";
import { GUIDED_PORT } from "./v2_runtime.js";
import { SELL_HELP, cmdSell } from "./v2_sell.js";

let colorEnabled = !process.env.NO_COLOR;

function styled(code: number, text: string, stream: NodeJS.WriteStream): string {
  return colorEnabled && stream.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text;
}

function log(line = ""): void {
  process.stderr.write(`${redactSecrets(line)}\n`);
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  flags: Flags;
  positionals: string[];
}

/** Options that take no value. Any other one without a value is an error. */
const BOOLEAN_FLAGS = new Set([
  "help",
  "version",
  "no-color",
  "force",
  "allow-local-sellers",
  "require-e2ee",
  "no-approve-module",
  "non-interactive",
  "dry-run",
  "write-only",
  "publish",
  "confirm-rights",
  "test-local",
  "discover",
  "tools",
  "json",
  "approve",
  "proof",
  "consent",
  "replace",
  "send",
  "report",
  "testnet",
]);

function parseArgv(argv: string[]): ParsedArgs {
  const flags: Flags = new Map();
  const positionals: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags.set(arg.slice(2, eqIdx), arg.slice(eqIdx + 1));
        continue;
      }
      const key = arg.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags.set(key, true);
        continue;
      }
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for ${optionText(key, "an option")}`);
      }
      flags.set(key, next);
      i++;
    } else if (arg === "-h") {
      flags.set("help", true);
    } else if (arg === "-v") {
      flags.set("version", true);
    } else {
      positionals.push(arg);
    }
  }

  const [command = "help", ...rest] = positionals;
  return { command, flags, positionals: rest };
}

function getStringFlag(flags: Flags, key: string): string | undefined {
  const value = flags.get(key);
  return typeof value === "string" ? value : undefined;
}

function getBoolFlag(flags: Flags, key: string): boolean {
  const value = flags.get(key);
  return value === true || (typeof value === "string" && ["true", "1"].includes(value.toLowerCase()));
}

/** Options of the local server. `openV2Proxy` reads those for buying. */
function parseProxyHttpOptions(flags: Flags): ProxyHttpOptions {
  const port = Number(getStringFlag(flags, "port") ?? (flags.has("profile") ? GUIDED_PORT : DEFAULT_V2_PORT));
  if (!Number.isInteger(port) || !(port >= 0 && port <= 65535)) throw new Error("--port must be between 0 and 65535.");
  const allowedOrigins = [getStringFlag(flags, "cors-origin"), getStringFlag(flags, "allow-origin")]
    .flatMap((urls) => (urls ?? "").split(","))
    .map((origin) => origin.trim().replace(/\/$/, ""))
    .filter(Boolean);
  return {
    host: getStringFlag(flags, "host") || "127.0.0.1",
    port,
    apiKey: getStringFlag(flags, "api-key") || process.env.STARCAST_PROXY_API_KEY || undefined,
    ...(allowedOrigins.length > 0 ? { allowedOrigins } : {}),
  };
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

function printHelp(): void {
  const bold = (text: string) => styled(1, text, process.stdout);
  process.stdout.write(`${bold("starcast")} v0.1.0: buy and sell AI inference by the token, paid in USDC on Stellar

${bold("USAGE")}
  starcast <command> [options]

${bold("COMMANDS")}
  init            Set up a buyer in one go: wallet, test money, deposit, and what to point your tools at
  sell            Review a seller draft. Publish only after local review with --publish --confirm-rights
  proxy           Run a local OpenAI- and Anthropic-compatible proxy that picks among many sellers
  vault           Deposit, inspect, withdraw and settle the USDC that the proxy pays sellers from
                  (v2-proxy and v2-vault are older names for these two)
  gateway         Operate an isolated Testnet buyer. Include --state-dir with every gateway command

${bold("BUYING AND SELLING")} (one deposit for all sellers in a directory, one payment channel for each)
${V2_HELP}
${MARKET_HELP}

${bold("SECRETS FROM THE ENVIRONMENT")} (flags are visible to other users in the process list)
  STARCAST_WALLET_SECRET, STARCAST_PROXY_API_KEY

${bold("NETWORK")} (default: Stellar Testnet)
  --rpc-url <url>           Soroban RPC URL (or set STARCAST_RPC_URL, default ${V2_TESTNET.rpcUrl})
  --token-contract <C...>   Payment token contract (default: Testnet USDC ${TESTNET_DEFAULTS.tokenContractId});
                            set STARCAST_ASSET_CODE and STARCAST_ASSET_ISSUER to match a different token
  --no-color                Print no colors (or set NO_COLOR)
`);
}

async function runUntilSignal(shutdown: () => Promise<void>): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const onSignal = () => {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      log("\nShutting down Starcast proxy... (Ctrl+C again to quit without settling)");
      void shutdown().then(resolve, reject);
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  });
}

async function main(): Promise<number> {
  const { command, flags, positionals } = parseArgv(process.argv.slice(2));
  if (getBoolFlag(flags, "no-color")) colorEnabled = false;

  if (getBoolFlag(flags, "version")) {
    process.stdout.write("starcast 0.1.0\n");
    return 0;
  }
  if (getBoolFlag(flags, "help") || command === "help") {
    if (command === "sell") process.stdout.write(`${SELL_HELP}\n`);
    else printHelp();
    return 0;
  }
  const gateway = command === "gateway";
  if (flags.has("require-e2ee") && !["proxy", "v2-proxy"].includes(command) &&
      !(gateway && positionals[0] === "start")) {
    // Ignored, it would look as if the request was encrypted.
    throw new Error("This command has no option --require-e2ee. Only proxy can encrypt requests end to end.");
  }

  if (gateway) {
    const [action, ...rest] = positionals;
    if (!action || (rest.length && ["init", "start", "fund"].includes(action))) {
      throw new Error("Check the gateway action and options with starcast --help.");
    }
    const buyer = selectGateway(flags, action === "init");
    flags.delete("state-dir");
    if (action === "init") {
      printMarket({ schema: "starcast-gateway-v1", network: "stellar-testnet", buyer: buyer.address, funded: false });
      return 0;
    }
    if (action === "fund") {
      if (!getStringFlag(flags, "deposit")) throw new Error("Choose an explicit Testnet --deposit amount.");
      return cmdInit(flags, [], log, { ask: terminalAsk(), gateway: true, program: programCommand() });
    }
    if (action === "vault") {
      const network = marketDefaults(flags);
      if (!flags.has("directory") && rest[0] !== "close") network.delete("directory");
      return cmdV2Vault(network, rest, log, true);
    }
    if (action === "start") {
      try {
        await checkGatewayFunding(buyer);
      } catch (error) {
        log(`Check "${buyerCommands(flags, true).vault("status")}" before adding funds or starting the gateway.`);
        throw error;
      }
      const proxy = await openV2Proxy(flags, parseProxyHttpOptions(flags), log, true);
      await runUntilSignal(proxy.shutdown);
      return 0;
    }
    return runMarket(action, flags, rest, true);
  }
  requirePersonalState();
  switch (command) {
    case "diagnose":
    case "tools":
    case "setup":
    case "run":
    case "test":
    case "activity":
    case "events":
    case "compare":
      return runMarket(command, flags, positionals);
    case "init":
      return cmdInit(flags, positionals, log, { ask: terminalAsk(), program: programCommand() });
    case "sell":
      return cmdSell(flags, positionals, log, {
        ask: terminalAsk(), program: programCommand(),
        writeReport: (line) => { process.stdout.write(redactSecrets(line) + "\n"); },
      });
    case "proxy":
    case "v2-proxy": {
      if (positionals.length > 0) {
        // Most likely an option without its dashes, which must not be taken for left out.
        throw new Error('Unexpected argument. "starcast proxy" takes only options, which start with "--".');
      }
      const proxy = await openV2Proxy(flags, parseProxyHttpOptions(flags), log);
      await runUntilSignal(proxy.shutdown);
      return 0;
    }
    case "vault":
    case "v2-vault":
      return cmdV2Vault(flags, positionals, log);
    default:
      // Not repeated, as people paste their secret key by mistake.
      throw new Error(
        'Unknown command. Run "starcast --help". The commands for v1 channels and vaults are in the source at the git tag v1-final.',
      );
  }
}

main().then(
  (code) => { process.exitCode = code; },
  (err: unknown) => {
    const message = redactSecrets(err instanceof Error ? err.message : String(err));
    process.stderr.write(`${styled(31, `Error: ${message}`, process.stderr)}\n`);
    process.exit(1);
  },
);
