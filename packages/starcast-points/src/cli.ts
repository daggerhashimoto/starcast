#!/usr/bin/env node
/** `starcast-points`: indexes settled channels, scores them, and serves the leaderboard. */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { Networks } from "@stellar/stellar-sdk";
import { DEFAULT_MIN_LINK_SHARE_BPS, DEFAULT_MIN_LINK_STROOPS } from "./audit.js";
import { readCorsOrigins } from "./cors.js";
import { DEFAULT_ROUND_TIMEOUT_MS } from "./deadline.js";
import { PointsEngine } from "./engine.js";
import { HttpDirectoryTelemetrySource, SorobanEventSource } from "./indexer.js";
import { ValidationError, readAddress, readInteger, readString } from "./json.js";
import { redactSecrets } from "./safe_text.js";
import { DEFAULT_MAX_STALE_SEC, DEFAULT_PORT, PointsServer } from "./server.js";
import { PointsStore } from "./store.js";
import { HorizonTransferGraphSource } from "./transfers.js";
import { StallWatchdog, stallLimitSec } from "./watchdog.js";

const TESTNET = {
  rpcUrl: "https://soroban-testnet.stellar.org",
  horizonUrl: "https://horizon-testnet.stellar.org",
  usdcAsset: "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
};

const USAGE = `Usage: starcast-points --channels-contract <C...> --deposits-contract <C...> [options]

  --channels-contract <C...>    starcast-channels, whose settlements are counted (required). Repeat it
                                for every version still in use, and for all that --data-dir has seen
  --deposits-contract <C...>    starcast-deposits, which pays every seller (required). Repeat it for
                                every version that still pays anybody
  --start-ledger <number>       Ledger in which starcast-channels was deployed. With several of them,
                                give one for each, in the same order
  --treasury <address>          Receiver of the protocol fees
  --exchange-allowlist <file>   Wallets that pay unrelated people, such as exchanges, faucets and
                                liquidity pools. One address per line, # starts a comment
  --directory-url <url>         starcast-directory, for the quality of sellers
  --network-passphrase <text>   Network of the contracts (${Networks.TESTNET}).
                                On any other, the next three options are required
  --rpc-url <url>               Soroban RPC (${TESTNET.rpcUrl})
  --horizon-url <url>           Horizon (${TESTNET.horizonUrl})
  --usdc-asset <code:issuer>    The asset behind the USDC contract (Circle's Testnet USDC)
  --host <address>              Address to listen on (127.0.0.1)
  --port <number>               Port to listen on (${DEFAULT_PORT})
  --data-dir <path>             Where to keep state (~/.starcast/points)
  --cors-origins <origins>      Web apps that may call this server from a browser, such as
                                https://app.example.com. Separated by commas, or repeated. Can also be
                                set as STARCAST_CORS_ORIGINS
  --poll-interval-sec <number>  Pause between two looks at the chain (15)
  --max-stale-sec <number>      Age of the index at which /v1/health stops being ok and /v1/ready
                                answers with 503 (${DEFAULT_MAX_STALE_SEC}, or three polls if that is longer)
  --round-timeout-sec <number>  Longest a look at the chain, the directory and Horizon may take before
                                it is given up on (${DEFAULT_ROUND_TIMEOUT_MS / 1_000}). An audit has to fit into it
  --stall-exit-sec <number>     Exit with an error when no round has ended for this long, so that a
                                supervisor starts the service again (twice --max-stale-sec, at least 300,
                                and never less than a poll and two rounds). Must be longer than both
  --audit-interval-sec <number> Pause between two audits of the running epoch (900)
  --min-link-stroops <number>   The least USDC between two wallets that counts as a link
                                (${DEFAULT_MIN_LINK_STROOPS}, which is $1)
  --min-link-share-bps <number> The same as a share of what buyer and seller settled in the epoch, in
                                hundredths of a percent (${DEFAULT_MIN_LINK_SHARE_BPS}). A link needs both
  --horizon-max-pages <number>  Pages of 200 payments to read per account (200)
  --allow-incomplete-finalization
                                Also finalize epochs with gaps in the settlements, or in which the
                                directory measured nobody. They cannot be corrected later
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

function readAddresses(values: readonly string[], option: string): string[] {
  if (values.length === 0) throw new ValidationError(`${option} is required`);
  return values.map((value) => readAddress(value, option));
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
      "channels-contract": { type: "string", multiple: true, default: [] },
      "deposits-contract": { type: "string", multiple: true, default: [] },
      "start-ledger": { type: "string", multiple: true, default: [] },
      treasury: { type: "string" },
      "exchange-allowlist": { type: "string" },
      "directory-url": { type: "string" },
      "network-passphrase": { type: "string", default: Networks.TESTNET },
      "rpc-url": { type: "string" },
      "horizon-url": { type: "string" },
      "usdc-asset": { type: "string" },
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: String(DEFAULT_PORT) },
      "data-dir": { type: "string", default: join(homedir(), ".starcast", "points") },
      "poll-interval-sec": { type: "string", default: "15" },
      "audit-interval-sec": { type: "string", default: "900" },
      "max-stale-sec": { type: "string" },
      "round-timeout-sec": { type: "string", default: String(DEFAULT_ROUND_TIMEOUT_MS / 1_000) },
      "stall-exit-sec": { type: "string" },
      "min-link-stroops": { type: "string", default: String(DEFAULT_MIN_LINK_STROOPS) },
      "min-link-share-bps": { type: "string", default: String(DEFAULT_MIN_LINK_SHARE_BPS) },
      "horizon-max-pages": { type: "string", default: "200" },
      "cors-origins": { type: "string", multiple: true, default: [] },
      "allow-incomplete-finalization": { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const log = (message: string) => console.log(redactSecrets(`${new Date().toISOString()} ${message}`));
  const port = readNumber(values.port, "--port", 0, 65_535);
  const corsOrigins = readCorsOrigins(values["cors-origins"], process.env.STARCAST_CORS_ORIGINS);
  const pollSec = readNumber(values["poll-interval-sec"], "--poll-interval-sec", 1, 86_400);
  const maxStaleSec =
    values["max-stale-sec"] === undefined
      ? Math.max(DEFAULT_MAX_STALE_SEC, 3 * pollSec)
      : readNumber(values["max-stale-sec"], "--max-stale-sec", 1);
  const roundTimeoutSec = readNumber(values["round-timeout-sec"], "--round-timeout-sec", 1, 86_400);
  const limitSec =
    values["stall-exit-sec"] === undefined
      ? stallLimitSec({ maxStaleSec, pollSec, roundTimeoutSec })
      : readNumber(values["stall-exit-sec"], "--stall-exit-sec", 1);
  const networkPassphrase = readString(values["network-passphrase"], "--network-passphrase");
  // The issuer of Testnet's USDC on another network would just look as if nobody ever paid anybody.
  const onNetwork = (name: "rpc-url" | "horizon-url" | "usdc-asset", testnet: string): string => {
    const value = values[name] ?? (networkPassphrase === Networks.TESTNET ? testnet : undefined);
    if (value === undefined) throw new ValidationError(`--${name} is required on "${networkPassphrase}"`);
    return value;
  };
  const rpcUrl = onNetwork("rpc-url", TESTNET.rpcUrl);
  const usdc = readAsset(onNetwork("usdc-asset", TESTNET.usdcAsset));
  const allowlist = values["exchange-allowlist"] ? readAllowlist(values["exchange-allowlist"]) : [];

  const channelsContracts = readAddresses(values["channels-contract"], "--channels-contract");
  const startLedgers = values["start-ledger"].map((ledger) => readNumber(ledger, "--start-ledger", 0));
  // One for all would skip the settlements that an older contract made before it.
  if (startLedgers.length > 0 && startLedgers.length !== channelsContracts.length) {
    throw new ValidationError("Give one --start-ledger for each --channels-contract, or none at all");
  }
  const events = channelsContracts.map(
    (channelsContractId, i) =>
      new SorobanEventSource({ rpcUrl, channelsContractId, startLedger: startLedgers[i] ?? 0 }),
  );
  const transfers = new HorizonTransferGraphSource({
    horizonUrl: onNetwork("horizon-url", TESTNET.horizonUrl),
    usdc,
    maxPagesPerAccount: readNumber(values["horizon-max-pages"], "--horizon-max-pages", 1),
  });
  const audit = {
    // A payment from the issuer is new USDC, which says nothing about who else got some.
    exchangeAllowlist: new Set([...allowlist, usdc.issuer]),
    depositsContracts: readAddresses(values["deposits-contract"], "--deposits-contract"),
    treasury: values.treasury ? readAddress(values.treasury, "--treasury") : null,
    minLinkStroops: BigInt(readNumber(values["min-link-stroops"], "--min-link-stroops", 1)),
    minLinkShareBps: readNumber(values["min-link-share-bps"], "--min-link-share-bps", 0, 10_000),
  };
  const store = new PointsStore(values["data-dir"], networkPassphrase);
  const engine = new PointsEngine({
    store,
    events,
    transfers,
    audit,
    allowIncompleteFinalization: values["allow-incomplete-finalization"],
    auditIntervalSec: readNumber(values["audit-interval-sec"], "--audit-interval-sec", 1),
    roundTimeoutMs: roundTimeoutSec * 1_000,
    log,
    ...(values["directory-url"]
      ? { telemetry: new HttpDirectoryTelemetrySource(values["directory-url"]) }
      : {}),
  });
  const server = new PointsServer(store, { log, maxStaleSec, corsOrigins, status: () => engine.status });
  log(`Listening on ${await server.listen(port, values.host)}`);
  if (allowlist.length === 0) {
    log("No --exchange-allowlist: people who withdraw from the same exchange will look linked");
  }
  if (!values["directory-url"]) log("No --directory-url: the quality of sellers does not count");

  const watchdog = new StallWatchdog({ limitSec, log });
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stopped = true;
      clearTimeout(timer);
      watchdog.stop();
      // A round may be waiting for the network. Every write is atomic, so it can be cut off.
      void server.close().then(() => process.exit(0));
    });
  }
  const run = async () => {
    await engine.tick();
    watchdog.roundDone();
    if (!stopped) timer = setTimeout(() => void run().catch(fail), pollSec * 1_000);
  };
  watchdog.start();
  await run();
}

/** The server may be listening by now, which would keep the process alive. */
function fail(err: unknown): void {
  // People paste their secret key by mistake, and the messages of the system repeat what they were given.
  console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
  process.exit(1);
}

main().catch(fail);
