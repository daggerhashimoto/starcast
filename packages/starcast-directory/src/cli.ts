#!/usr/bin/env node
/** `starcast-directory`: runs a directory server. */

import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  Ed25519Signer,
  SETTLEMENT_CHAINS,
  SorobanSettlementAdapter,
  optional,
  readArray,
  readFinite,
  readOneOf,
  readRecord,
  readString,
} from "@starcast/protocol";
import { DirectoryServer } from "./server.js";
import type { ReferenceProbe, ShopperOptions } from "./shopper.js";

const USAGE = `Usage: starcast-directory [options]

  --host <address>              Address to listen on (127.0.0.1)
  --port <number>               Port to listen on (8390)
  --public-url <url>            URL that sellers and buyers use; needed behind a proxy or a domain
  --chain <name>                stellar-testnet (default) or stellar-mainnet
  --allow-unprobed              List sellers without testing them first
  --allow-local-endpoints       Accept direct sellers on local hosts (development only)

Probing needs funded buyer accounts and the contracts to pay through:
  STARCAST_SHOPPER_SECRETS      Stellar secret keys (S...), separated by commas
  --rpc-url <url>               Soroban RPC (https://soroban-testnet.stellar.org)
  --network-passphrase <text>   (Test SDF Network ; September 2015)
  --channels-contract <C...>    starcast-channels
  --deposits-contract <C...>    starcast-deposits
  --references <file>           JSON: { "<service_id>": [{ "prompt", "expected", "min_similarity" }] }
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
      references: { type: "string" },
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
    const references = optional(values.references, (path) => readReferences(path as string));
    shopper = {
      identities: secrets.map((secret) => Ed25519Signer.fromStellarSecret(secret)),
      ledger: new SorobanSettlementAdapter({
        chain,
        rpcUrl: values["rpc-url"],
        networkPassphrase: values["network-passphrase"],
        channelsContractId: readString(values["channels-contract"], "--channels-contract"),
        depositsContractId: readString(values["deposits-contract"], "--deposits-contract"),
        sellerSecret: secrets[0]!,
      }),
      ...(references ? { references } : {}),
    };
  }

  const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);
  const directory = new DirectoryServer({
    chain,
    allowUnprobed: values["allow-unprobed"],
    allowLocalEndpoints: values["allow-local-endpoints"],
    log,
    ...(values["public-url"] ? { publicUrl: values["public-url"] } : {}),
    ...(shopper ? { shopper } : {}),
  });
  const port = Number(values.port);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error("--port must be 0 to 65535");
  log(`Listening on ${await directory.listen(port, values.host)}`);
  if (!shopper) {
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
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
