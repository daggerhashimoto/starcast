#!/usr/bin/env node
/** `starcast-directory`: runs a directory server. */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  Ed25519Signer,
  MAX_I128,
  SETTLEMENT_CHAINS,
  SorobanSettlementAdapter,
  optional,
  readArray,
  readDecimal,
  readFinite,
  readOneOf,
  readRecord,
  readString,
  redactSecrets,
} from "@starcast/protocol";
import { readCorsOrigins } from "./cors.js";
import { DirectoryServer } from "./server.js";
import type { ReferenceProbe, ShopperOptions } from "./shopper.js";
import { TESTNET_HORIZON_URL, TRUSTED_IP_HEADERS, readFaucetOptions, readTrustedIpHeader } from "./testnet_faucet.js";

const USAGE = `Usage: starcast-directory [options]

  --host <address>              Address to listen on (127.0.0.1)
  --port <number>               Port to listen on (8390)
  --public-url <url>            URL that sellers and buyers use; needed behind a proxy or a domain
  --chain <name>                stellar-testnet (default) or stellar-mainnet
  --allow-unprobed              List sellers without testing them first
  --allow-local-endpoints       Accept direct sellers on local hosts (development only)
  --state-file <path>           Keeps test results and open test channels across restarts
  --history-file <path>         Bounded signed publication history, separate from private state
  --require-state               Refuse startup if the state file is missing
  --initialize-state            Write validated local state and exit without opening a port or probing
  --probe-export <path>         Private JSON export of recent probes, including interrupted attempts
  --replicate-to <path>         Publish a short-lived catalog for local read replicas
  --read-replica <path>         Read-only discovery worker on the same host, no funded identities
  --cors-origins <origins>      Web apps that may call this server from a browser, such as
                                https://app.example.com. Separated by commas, or repeated. Can also be
                                set as STARCAST_CORS_ORIGINS

Probing needs funded buyer accounts and the contracts to pay through:
  STARCAST_SHOPPER_SECRETS      Stellar secret keys (S...), separated by commas. Each account needs a
                                deposit, must have approved starcast-channels to lock it, and needs some
                                XLM for the fees of getting reserves back
  --rpc-url <url>               Soroban RPC (https://soroban-testnet.stellar.org)
  --fallback-rpc-url <url>      Used when the one before does not answer; can be repeated
  --network-passphrase <text>   (Test SDF Network ; September 2015)
  --channels-contract <C...>    starcast-channels
  --deposits-contract <C...>    starcast-deposits
  --references <file>           JSON: { "<service_id>": [{ "prompt", "expected", "min_similarity" }] }
  --max-daily-stroops-per-seller <n>
                                Most to pay to one seller in a day and lock with it (20000000 = 2 USDC)
  --max-daily-stroops <n>       The same for all sellers together (200000000 = 20 USDC)

A faucet can give demo USDC to new visitors, on Testnet only. It pays each account once a day, and each
IP three times. From a browser, only the web apps in --cors-origins can ask:
  --testnet-faucet-secret-file <path>
                                File with the secret key (S...) of the account that pays, which only you
                                can read. Turns the faucet on. Can also be set as
                                STARCAST_TESTNET_FAUCET_SECRET_FILE
  --testnet-faucet-usdc-issuer <G...>
                                Issuer of the USDC (Circle's on Testnet)
  --testnet-faucet-horizon-url <url>
                                Horizon (${TESTNET_HORIZON_URL})
  --testnet-faucet-drip-usdc <amount>
                                USDC for each visitor (0.25), at most 1
  --testnet-faucet-daily-cap-usdc <amount>
                                Most to give away in one UTC day (15)
  --trusted-ip-header <header>  Where a proxy on this machine puts the visitor's IP. Needed behind any
                                proxy: without it no header is believed, and all visitors count as one IP.
                                ${TRUSTED_IP_HEADERS.join(", ")}.
                                The proxy has to overwrite what visitors send in it. Of X-Forwarded-For
                                only the last entry counts, which is the one that the proxy adds. For a
                                Cloudflare tunnel: cf-connecting-ip. Can also be set as
                                STARCAST_TRUSTED_IP_HEADER
`;

function readReferences(path: string): Record<string, ReferenceProbe[]> {
  const raw = readRecord(JSON.parse(readFileSync(path, "utf8")), path);
  return Object.fromEntries(
    Object.entries(raw).map(([serviceId, probes]) => [
      serviceId,
      readArray(probes, serviceId, 1_000).map((probe, i) => {
        const label = `${serviceId}[${i}]`;
        const record = readRecord(probe, label);
        return {
          prompt: readString(record.prompt, `${label}.prompt`, 100_000),
          expected: readString(record.expected, `${label}.expected`, 100_000),
          min_similarity: readFinite(record.min_similarity, `${label}.min_similarity`, 0, 1),
        };
      }),
    ]),
  );
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      host: { type: "string", default: "127.0.0.1" },
      port: { type: "string", default: "8390" },
      "public-url": { type: "string" },
      chain: { type: "string", default: "stellar-testnet" },
      "allow-unprobed": { type: "boolean", default: false },
      "allow-local-endpoints": { type: "boolean", default: false },
      "rpc-url": { type: "string", default: "https://soroban-testnet.stellar.org" },
      "network-passphrase": { type: "string", default: "Test SDF Network ; September 2015" },
      "channels-contract": { type: "string" },
      "deposits-contract": { type: "string" },
      "fallback-rpc-url": { type: "string", multiple: true, default: [] },
      "state-file": { type: "string" },
      "history-file": { type: "string" },
      "require-state": { type: "boolean", default: false },
      "initialize-state": { type: "boolean", default: false },
      "probe-export": { type: "string" },
      "replicate-to": { type: "string" },
      "read-replica": { type: "string" },
      "max-daily-stroops-per-seller": { type: "string" },
      "max-daily-stroops": { type: "string" },
      references: { type: "string" },
      "cors-origins": { type: "string", multiple: true, default: [] },
      "testnet-faucet-secret-file": { type: "string" },
      "testnet-faucet-usdc-issuer": { type: "string" },
      "testnet-faucet-horizon-url": { type: "string" },
      "testnet-faucet-drip-usdc": { type: "string" },
      "testnet-faucet-daily-cap-usdc": { type: "string" },
      "trusted-ip-header": { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE);
    return;
  }
  const chain = readOneOf(values.chain, "--chain", SETTLEMENT_CHAINS);
  const secrets = (process.env.STARCAST_SHOPPER_SECRETS ?? "")
    .split(",")
    .map((secret) => secret.trim())
    .filter(Boolean);

  let shopper: ShopperOptions | undefined;
  if (secrets.length > 0) {
    if (!values["state-file"]) throw new Error("Funded probes require --state-file");
    const passphrase = chain === "stellar-testnet" ? "Test SDF Network ; September 2015" : "Public Global Stellar Network ; September 2015";
    if (values["network-passphrase"] !== passphrase) throw new Error("Probe network and directory chain disagree");
    const stroops = (flag: "max-daily-stroops-per-seller" | "max-daily-stroops") =>
      optional(values[flag], (v) => readDecimal(v, `--${flag}`, MAX_I128));
    const perSeller = stroops("max-daily-stroops-per-seller");
    const total = stroops("max-daily-stroops");
    // One for each identity: only a channel's own buyer can ask for its reserve back.
    const adapters = secrets.map(
      (secret) =>
        new SorobanSettlementAdapter({
          chain,
          rpcUrl: values["rpc-url"],
          fallbackRpcUrls: values["fallback-rpc-url"],
          networkPassphrase: values["network-passphrase"],
          channelsContractId: readString(values["channels-contract"], "--channels-contract"),
          depositsContractId: readString(values["deposits-contract"], "--deposits-contract"),
          sellerSecret: secret,
        }),
    );
    const references = optional(values.references, (path) => readReferences(path as string));
    shopper = {
      identities: secrets.map((secret) => Ed25519Signer.fromStellarSecret(secret)),
      ledger: adapters[0]!,
      refunds: (buyer) => adapters.find((adapter) => adapter.sellerAddress === buyer),
      ...(references ? { references } : {}),
      ...(perSeller === undefined ? {} : { maxDailyStroopsPerSeller: perSeller }),
      ...(total === undefined ? {} : { maxDailyStroopsTotal: total }),
    };
  }

  const log = (message: string) => console.log(redactSecrets(`${new Date().toISOString()} ${message}`));
  const testnetFaucet = readFaucetOptions(values, process.env);
  const trustedIpHeader = readTrustedIpHeader(
    values["trusted-ip-header"] ?? process.env.STARCAST_TRUSTED_IP_HEADER,
  );
  const directory = new DirectoryServer({
    chain,
    corsOrigins: readCorsOrigins(values["cors-origins"], process.env.STARCAST_CORS_ORIGINS),
    allowUnprobed: values["allow-unprobed"],
    allowLocalEndpoints: values["allow-local-endpoints"],
    log,
    ...(values["public-url"] ? { publicUrl: values["public-url"] } : {}),
    ...(shopper ? { shopper } : {}),
    ...(values["state-file"] ? { stateFile: values["state-file"] } : {}),
    historyFile: values["history-file"],
    requireState: values["require-state"],
    ...(values["probe-export"] ? { probeExportFile: values["probe-export"] } : {}),
    replicateTo: values["replicate-to"],
    readReplica: values["read-replica"],
    ...(testnetFaucet ? { testnetFaucet } : {}),
    ...(trustedIpHeader ? { trustedIpHeader } : {}),
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("--port must be 0 to 65535");
  if (values["initialize-state"]) {
    await directory.initializeState();
    log("Offline state initialized. No probes were started");
    return;
  }
  log(`Listening on ${await directory.listen(port, values.host)}`);
  if (testnetFaucet && !trustedIpHeader) {
    log("The faucet limits the IPs that connect. Behind a proxy that is one for all: set --trusted-ip-header");
  }
  if (!shopper && !values["read-replica"]) {
    log(
      values["allow-unprobed"]
        ? "Sellers are listed without being tested"
        : "Nothing will be listed: set STARCAST_SHOPPER_SECRETS to test sellers, or pass --allow-unprobed",
    );
  }
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => void directory.close().then(() => process.exit(0)));
  }
}

main().catch((err: unknown) => {
  // People paste their secret key by mistake, such as in place of the name of its file.
  console.error(redactSecrets(err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
});
