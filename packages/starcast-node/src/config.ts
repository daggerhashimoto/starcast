/** Reads the seller's JSON config file and secret key. */

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  Ed25519Signer,
  MAX_I128,
  SETTLEMENT_CHAINS,
  type SettlementChain,
  SorobanSettlementAdapter,
  ValidationError,
  optional,
  readArray,
  readBaseUrl,
  readBoolean,
  readDecimal,
  readInteger,
  readOneOf,
  readPrivateFile,
  readRecord,
  readString,
} from "@starcast/protocol";
import type { SellerPolicy } from "./channel_book.js";
import type { NodeEndpoint, StarcastNodeOptions } from "./node.js";
import { createPlugin } from "./plugins/index.js";
import { FileChannelStore } from "./store.js";

/** The contract's longest close timeout. More channels than this could never all settle in time. */
const MAX_OPEN_CHANNELS = 720;

const NETWORKS: Record<SettlementChain, { passphrase: string; rpcUrl: string | null }> = {
  "stellar-testnet": {
    passphrase: "Test SDF Network ; September 2015",
    rpcUrl: "https://soroban-testnet.stellar.org",
  },
  "stellar-mainnet": {
    passphrase: "Public Global Stellar Network ; September 2015",
    rpcUrl: null,
  },
};

/** The secret comes from the environment or a private file, and never from the config file. */
export function readSellerSecret(env: NodeJS.ProcessEnv): string {
  if (env.STARCAST_NODE_SECRET) return env.STARCAST_NODE_SECRET;
  const path = env.STARCAST_NODE_SECRET_FILE;
  if (!path) throw new Error("Set STARCAST_NODE_SECRET or STARCAST_NODE_SECRET_FILE to the seller's secret key");
  return readPrivateFile(path).trim();
}

export function readNodeConfig(value: unknown, secret: string): StarcastNodeOptions {
  const raw = readRecord(value, "config");
  for (const name of Object.keys(raw)) {
    if (/secret|private_key|seed/i.test(name)) {
      throw new ValidationError(`${name} does not belong in the config file; use STARCAST_NODE_SECRET`);
    }
  }
  const signer = Ed25519Signer.fromStellarSecret(secret);
  const chain = readOneOf(raw.chain ?? "stellar-testnet", "chain", SETTLEMENT_CHAINS);
  const network = NETWORKS[chain];
  const allowLocal = optional(raw.allow_local_directory, (v) => readBoolean(v, "allow_local_directory")) ?? false;
  const directoryUrl = optional(raw.directory_url, (v) =>
    readBaseUrl(readString(v, "directory_url", 512), "directory_url", { allowLocal }),
  );
  const channelsContractId = readString(raw.channels_contract, "channels_contract");
  const fallbackRpcUrls = optional(raw.fallback_rpc_urls, (v) =>
    readArray(v, "fallback_rpc_urls", 8).map((url) => readString(url, "fallback_rpc_urls", 512)),
  );
  const dataDir = optional(raw.data_dir, (v) => readString(v, "data_dir", 1_024));
  // Keep the seller's vouchers and upstream spending limits together across restarts.
  const stateDir = join(
    dataDir ? resolve(dataDir) : join(homedir(), ".starcast", "node"),
    channelsContractId,
    signer.stellarAddress,
  );

  const entries = readArray(raw.plugins, "plugins", 32);
  const onboarding = optional(raw.onboarding, (v) => readRecord(v, "onboarding"));
  const lmStudio = entries.length === 1 && onboarding?.backend === "lmstudio";
  const endpoint = readEndpoint(raw.endpoint ?? { mode: "tunnel" });
  return {
    signer,
    settlement: new SorobanSettlementAdapter({
      chain,
      rpcUrl: readString(raw.rpc_url ?? network.rpcUrl, "rpc_url", 512),
      ...(fallbackRpcUrls ? { fallbackRpcUrls } : {}),
      networkPassphrase: network.passphrase,
      channelsContractId,
      depositsContractId: readString(raw.deposits_contract, "deposits_contract"),
      sellerSecret: secret,
    }),
    plugins: entries.map((plugin, i) =>
      createPlugin(plugin, `plugins[${i}]`, stateDir, lmStudio),
    ),
    endpoint,
    store: new FileChannelStore(stateDir, true),
    policy: readPolicy(raw.policy ?? {}),
    ...(directoryUrl ? { directoryUrl } : {}),
  };
}

function readEndpoint(value: unknown): NodeEndpoint {
  const raw = readRecord(value, "endpoint");
  if (readOneOf(raw.mode, "endpoint.mode", ["tunnel", "direct"]) === "tunnel") return { mode: "tunnel" };
  const publicUrl = readString(raw.public_url, "endpoint.public_url", 512);
  return {
    mode: "direct",
    host: optional(raw.host, (v) => readString(v, "endpoint.host")) ?? "127.0.0.1",
    port: optional(raw.port, (v) => readInteger(v, "endpoint.port", 0, 65_535)) ?? 8391,
    publicUrl: readBaseUrl(publicUrl, "endpoint.public_url", { allowLocal: true }),
  };
}

function readPolicy(value: unknown): Partial<SellerPolicy> {
  const raw = readRecord(value, "policy");
  const minReserve = optional(raw.min_reserve_stroops, (v) =>
    readDecimal(v, "policy.min_reserve_stroops", MAX_I128),
  );
  const idleSec = optional(raw.idle_close_sec, (v) => readInteger(v, "policy.idle_close_sec", 30, 86_400));
  const maxTurns = optional(raw.max_concurrent_turns, (v) =>
    readInteger(v, "policy.max_concurrent_turns", 1, 10_000),
  );
  const maxChannels = optional(raw.max_open_channels, (v) =>
    readInteger(v, "policy.max_open_channels", 1, MAX_OPEN_CHANNELS),
  );
  const maxOpens = optional(raw.max_waiting_opens, (v) => readInteger(v, "policy.max_waiting_opens", 1, 100));
  const drainMs = optional(raw.cancel_drain_ms, (v) => readInteger(v, "policy.cancel_drain_ms", 0, 60_000));
  const maxUncounted = optional(raw.max_uncounted_turns, (v) =>
    readInteger(v, "policy.max_uncounted_turns", 1, 1_000),
  );
  return {
    ...(minReserve === undefined ? {} : { minReserveStroops: minReserve }),
    ...(idleSec === undefined ? {} : { idleCloseMs: idleSec * 1_000 }),
    ...(maxTurns === undefined ? {} : { maxConcurrentTurns: maxTurns }),
    ...(maxChannels === undefined ? {} : { maxOpenChannels: maxChannels }),
    ...(maxOpens === undefined ? {} : { maxWaitingOpens: maxOpens }),
    ...(drainMs === undefined ? {} : { cancelDrainTimeoutMs: drainMs }),
    ...(maxUncounted === undefined ? {} : { maxUncountedTurns: maxUncounted }),
  };
}
