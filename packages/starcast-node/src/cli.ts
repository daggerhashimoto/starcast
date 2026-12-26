#!/usr/bin/env node
/** `starcast-node`: sets up and runs a seller node. */

import { redactSecrets } from "@starcast/protocol";
import { readNodeConfig, readSellerSecret } from "./config.js";
import { StarcastNode, type StarcastNodeOptions } from "./node.js";
import { PLUGIN_NAMES } from "./plugins/index.js";
import { askTerminal, readArgs, readConfigFile, runSell } from "./sell.js";

const USAGE = `Usage: starcast-node sell [options]     Find a model server, set up a seller and start it
       starcast-node init [options]     The same, without starting it
       starcast-node --config <file> [--check]

"starcast-node sell --help" lists the options of the first two.

  --config <file>   JSON config file
  --check           Ask each model server what it serves, print it, and exit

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
      help: { type: "boolean", default: false },
    },
    'Unknown command. Run "starcast-node --help".',
  );
  if (values.help || !values.config) {
    process.stdout.write(USAGE);
    if (!values.help) process.exitCode = 2;
    return;
  }
  const options = readNodeConfig(readConfigFile(values.config), readSellerSecret(process.env));

  if (values.check) {
    for (const plugin of options.plugins) {
      const health = await plugin.health();
      print(JSON.stringify({ plugin: plugin.name, health, offerings: health.ok ? await plugin.offerings() : [] }, null, 2));
      if (!health.ok) process.exitCode = 1;
    }
    return;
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
