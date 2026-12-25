#!/usr/bin/env node
/** `starcast-points`: indexes settled channels, scores them, and serves the leaderboard. */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { PointsEngine } from "./engine.js";
import { HttpDirectoryTelemetrySource, SorobanEventSource } from "./indexer.js";
import { ValidationError, readAddress, readInteger } from "./json.js";
import { DEFAULT_PORT, PointsServer } from "./server.js";
import { PointsStore } from "./store.js";
import { HorizonTransferGraphSource } from "./transfers.js";

const TESTNET_USDC = "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

const USAGE = `Usage: starcast-points --channels-contract <C...> --deposits-contract <C...> [options]

  --channels-contract <C...>    starcast-channels, whose settlements are counted (required)
  --deposits-contract <C...>    starcast-deposits, which pays every seller (required)
  --treasury <address>          Receiver of the protocol fees
  --exchange-allowlist <file>   Wallets that pay unrelated people, such as exchanges, faucets and
                                liquidity pools. One address per line, # starts a comment
  --directory-url <url>         starcast-directory, for the quality of sellers
  --rpc-url <url>               Soroban RPC (https://soroban-testnet.stellar.org)
  --horizon-url <url>           Horizon (https://horizon-testnet.stellar.org)
  --usdc-asset <code:issuer>    The asset behind the USDC contract (Circle's Testnet USDC)
  --start-ledger <number>       Ledger in which starcast-channels was deployed
  --host <address>              Address to listen on (127.0.0.1)
  --port <number>               Port to listen on (${DEFAULT_PORT})
  --data-dir <path>             Where to keep state (~/.starcast/points)
  --poll-interval-sec <number>  Pause between two looks at the chain (15)
  --audit-interval-sec <number> Pause between two audits of the running epoch (900)
  --min-link-stroops <number>   The least USDC between two wallets that counts as a link (1)
  --horizon-max-pages <number>  Pages of 200 payments to read per account (200)
`;

function readNumber(value: string, label: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
  return readInteger(/^\d+$/.test(value) ? Number(value) : null, label, min, max);
}

function readAsset(value: string): { code: string; issuer: string } {
  const [code, issuer, ...rest] = value.split(":");
  if (!code || !/^[A-Za-z0-9]{1,12}$/.test(code) || rest.length > 0) {
    throw new ValidationError("--usdc-asset must look like USDC:G...");
  }
  return { code, issuer: readAddress(issuer, "The issuer in --usdc-asset") };
}

function readAllowlist(path: string): string[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line, i) => ({ address: line.replace(/#.*/, "").trim(), label: `${path}:${i + 1}` }))
    .filter(({ address }) => address)
    .map(({ address, label }) => readAddress(address, label));
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      "channels-contract": { type: "string" },
      "deposits-contract": { type: "string" },
      treasury: { type: "string" },
      "exchange-allowlist": { type: "string" },
      "directory-url": { type: "string" },
      "rpc-url": { type: "string", default: "https://soroban-testnet.stellar.org" },
      "horizon-url": { type: "string", default: "https://horizon-testnet.stellar.org" },
      "usdc-asset": { type: "string", default: TESTNET_USDC },
      "start-ledger": { type: "string", default: "0" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: String(DEFAULT_PORT) },
      "data-dir": { type: "string", default: join(homedir(), ".starcast", "points") },
      "poll-interval-sec": { type: "string", default: "15" },
      "audit-interval-sec": { type: "string", default: "900" },
      "min-link-stroops": { type: "string", default: "1" },
      "horizon-max-pages": { type: "string", default: "200" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  const port = readNumber(values.port, "--port", 0, 65_535);
  const pollMs = readNumber(values["poll-interval-sec"], "--poll-interval-sec", 1, 86_400) * 1_000;
  const usdc = readAsset(values["usdc-asset"]);
  const allowlist = values["exchange-allowlist"] ? readAllowlist(values["exchange-allowlist"]) : [];

  const events = new SorobanEventSource({
    rpcUrl: values["rpc-url"],
    channelsContractId: readAddress(values["channels-contract"], "--channels-contract"),
    startLedger: readNumber(values["start-ledger"], "--start-ledger", 0),
  });
  const transfers = new HorizonTransferGraphSource({
    horizonUrl: values["horizon-url"],
    usdc,
    maxPagesPerAccount: readNumber(values["horizon-max-pages"], "--horizon-max-pages", 1),
  });
  const audit = {
    // A payment from the issuer is new USDC, which says nothing about who else got some.
    exchangeAllowlist: new Set([...allowlist, usdc.issuer]),
    depositsContract: readAddress(values["deposits-contract"], "--deposits-contract"),
    treasury: values.treasury ? readAddress(values.treasury, "--treasury") : null,
    minLinkStroops: BigInt(readNumber(values["min-link-stroops"], "--min-link-stroops", 1)),
  };
  const store = new PointsStore(values["data-dir"]);
  const engine = new PointsEngine({
    store,
    events,
    transfers,
    audit,
    auditIntervalSec: readNumber(values["audit-interval-sec"], "--audit-interval-sec", 1),
    log,
    ...(values["directory-url"]
      ? { telemetry: new HttpDirectoryTelemetrySource(values["directory-url"]) }
      : {}),
  });
  const server = new PointsServer(store, log);
  log(`Listening on ${await server.listen(port, values.host)}`);
  if (allowlist.length === 0) {
    log("No --exchange-allowlist: people who withdraw from the same exchange will look linked");
  }
  if (!values["directory-url"]) log("No --directory-url: the quality of sellers does not count");

  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stopped = true;
      clearTimeout(timer);
      // A round may be waiting for the network. Every write is atomic, so it can be cut off.
      void server.close().then(() => process.exit(0));
    });
  }
  const run = async () => {
    await engine.tick();
    if (!stopped) timer = setTimeout(() => void run(), pollMs);
  };
  await run();
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
