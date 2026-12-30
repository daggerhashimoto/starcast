#!/usr/bin/env node
/** `starcast-node`: sets up and runs a seller node. */

import { redactSecrets } from "@starcast/protocol";
import { readNodeConfig, readSellerSecret } from "./config.js";
import { StarcastNode, type StarcastNodeOptions } from "./node.js";
import { PLUGIN_NAMES } from "./plugins/index.js";
import { manage } from "./manage.js";
import { qualifyGenerated } from "./qualify.js";
import { askTerminal, readArgs, readConfigFile, reviewStartup, runSell } from "./sell.js";

const USAGE = `Usage: starcast-node sell [options]     Draft a listing. Publication needs --publish --confirm-rights.
       starcast-node init [options]     The same, without starting it
       starcast-node manage --help      Inspect earnings and control the local seller
       starcast-node --config <file> [--check [--json] | --publish --confirm-rights]

"starcast-node sell --help" lists the options of the first two.

  --config <file>   JSON config file
  --check           Report saved recovery work or query available models, then exit
  --json            With --check, write a single structured report for the seller CLI
  --require-state   Refuse to start without this seller's initialized local data
  --publish         Explicitly publish a directory-backed config after local review
  --confirm-rights  Confirm distribution rights and responsibility for any testing costs

The seller's Stellar secret key (S...) comes from STARCAST_NODE_SECRET, or from the file named in
STARCAST_NODE_SECRET_FILE. Its account is paid in USDC and needs a USDC trustline and some XLM.

Config file:
  {
    "directory_url": "https://directory.example.com",
    "chain": "stellar-testnet",
    "channels_contract": "C...",
    "deposits_contract": "C...",
    "plugins": [
      {
        "plugin": "vllm",
        "base_url": "http://127.0.0.1:8000/v1",
        "offerings": [
          {
            "service_id": "Qwen/Qwen3-30B-A3B",
            "pricing_nusd": { "input": 100, "cache_read": 20, "cache_write": 100, "output": 400 }
          }
        ]
      }
    ]
  }

Prices are in nanodollars per token: 100 is $0.10 per million tokens.
Plugins: ${PLUGIN_NAMES.join(", ")}
A plugin that speaks chat completions can set "continuous_usage": true if its server supports
continuous_usage_stats, as vLLM does. Replies that a buyer cancels are then billed at once. Set
"supports_reasoning": true on an offering whose reasoning tokens are billed but not shown.
Optional: rpc_url, fallback_rpc_urls [ ... ], data_dir,
policy { min_reserve_stroops, idle_close_sec, max_concurrent_turns, max_open_channels,
         max_waiting_opens, cancel_drain_ms, max_uncounted_turns },
endpoint { "mode": "direct", "host", "port", "public_url" }, allow_local_directory
`;

const print = (line: string) => console.log(redactSecrets(line));

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "manage") return manage(rest, process.env, print);
  if (command === "sell" || command === "init") {
    process.exitCode = await runSell(command === "init" ? [...rest, "--write-only"] : rest, {
      env: process.env,
      log: print,
      serve,
      ...(process.stdin.isTTY && process.stdout.isTTY ? { ask: askTerminal } : {}),
    });
    return;
  }
  const values = readArgs(
    process.argv.slice(2),
    {
      config: { type: "string" },
      check: { type: "boolean", default: false },
      json: { type: "boolean" },
      publish: { type: "boolean" },
      "require-state": { type: "boolean" },
      "confirm-rights": { type: "boolean" },
      help: { type: "boolean", default: false },
    },
    'Unknown command. Run "starcast-node --help".',
  );
  if (values.help || !values.config) {
    process.stdout.write(USAGE);
    if (!values.help) process.exitCode = 2;
    return;
  }
  const config = readConfigFile(values.config);
  const options = readNodeConfig(config, readSellerSecret(process.env));
  options.requireState = values["require-state"] === true;
  if (values.json && !values.check) throw new Error("Use --json only with --check.");
  if (values.check && values.publish) throw new Error("Choose either --check or --publish.");
  const recovery = await reviewStartup(config, options);

  if (values.check) {
    const identity = { version: 1, seller: options.signer.stellarAddress, chain: options.settlement.chain,
      channels_contract: options.settlement.domain.channelsContractId };
    if (recovery) return print(JSON.stringify(values.json ? { ...identity, ...recovery } : recovery));
    const plugins = [];
    for (const plugin of options.plugins) {
      const health = await plugin.health();
      const report = { plugin: plugin.name, health, offerings: health.ok ? await plugin.offerings() : [] };
      if (values.json) plugins.push(report);
      else print(JSON.stringify(report, null, 2));
      if (!health.ok) process.exitCode = 1;
    }
    if (values.json) print(JSON.stringify({ ...identity, operation: "seller_check", plugins }));
    return;
  }

  if (options.directoryUrl && (!values.publish || !values["confirm-rights"])) {
    throw new Error("Review distribution rights, account, probe costs and limits before --publish --confirm-rights.");
  }
  if (values.publish && !options.directoryUrl) throw new Error("A private config cannot be published");
  if (recovery) options.requireState = true;
  if (config.onboarding) {
    const draft = config.onboarding as Record<string, unknown>;
    if (draft.source !== "local" && draft.source !== "self-operated") throw new Error("Hosted offers require private review");
    if (recovery) options.qualifyOnAdmission = true;
    else {
      options.localTests = await qualifyGenerated(options);
      for (const result of options.localTests) print(`Local test: ${JSON.stringify(result)}`);
      if (!options.localTests.some((result) => result.passed)) throw new Error("Local qualification failed. No offer published.");
    }
  }
  await serve({ ...options, log: (message) => print(`${new Date().toISOString()} ${message}`) });
}

/** Starts the node, and stops it in order when the process is told to end. */
async function serve(options: StarcastNodeOptions): Promise<void> {
  const log = options.log ?? (() => {});
  let stopping = false;
  const stop = async (settle: boolean, exitCode: number): Promise<void> => {
    if (stopping) return;
    stopping = true;
    log(settle ? "Finishing requests and settling channels" : "Stopping");
    await node.stop({ settle });
    process.exit(exitCode);
  };
  const node = new StarcastNode({
    ...options,
    // Another node with this key may have taken over, so its channels are not ours to settle.
    onRefused: () => void stop(false, 1),
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => void stop(true, 0));
  await node.start();
  log(`Seller ${options.signer.stellarAddress} is running`);
}

main().catch((err: unknown) => {
  console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
