/** A short local challenge proves that the process still owns the recorded port. Never discover
 * a proxy by sending a credential to an arbitrary listener. The challenge signs no wallet data. */
import { createHmac } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { isStrictLoopbackHost } from "./shared/config.js";
import { deleteFileIgnoreMissing, resolveStateRootDir, writeJsonAtomicStrict } from "./shared/state.js";
import { MarketError, randomHex, readPrivateFile, sameDigest } from "./v2_market_store.js";
import type { Selection } from "./v2_market.js";

export const CLI_VERSION = "0.1.0";
export const GUIDED_PORT = 8787;

export interface RuntimeConfig {
  host: string;
  port: number;
  directory: string;
  channelsContract: string;
  depositsContract?: string;
  tokenContract: string;
  rpc: string;
  buyer: string;
  profileHash?: string;
  profile?: Selection;
  evidence?: "encrypted" | "metadata";
  protected: "tool" | "shared" | "loopback";
  mode: string;
  requiredEncryption: boolean;
  masking: string;
  reserve: string;
  maxReserve: string;
  maxInputRate?: number;
  maxOutputRate?: number;
  allowLocal: boolean;
  gateway: boolean;
}
export interface Runtime extends RuntimeConfig {
  probeKey: string;
  version: string;
}

const runtimeDir = () => path.join(resolveStateRootDir(), "running");

export function localBase({ host, port }: Pick<Runtime, "host" | "port">): string {
  if (host === "0.0.0.0") host = "127.0.0.1";
  if (host === "::") host = "::1";
  if (!isStrictLoopbackHost(host) || !Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new MarketError("not_local", "Use a loopback proxy for local client setup.");
  }
  return "http://" + (host === "::1" ? "[::1]" : host) + ":" + port;
}

export function registerProxy(config: RuntimeConfig, probeKey: string): () => void {
  const file = path.join(runtimeDir(), String(config.port) + ".json");
  writeJsonAtomicStrict(file, { ...config, probeKey, version: CLI_VERSION }, "proxy discovery");
  return () => {
    try {
      const previous = JSON.parse(readPrivateFile(file, 600_000)) as Runtime;
      if (previous.probeKey === probeKey) deleteFileIgnoreMissing(file);
    } catch { /* A record for a stopped process fails its challenge. */ }
  };
}

export function localProof(key: string, purpose: "ping" | "test", value: string): string {
  return createHmac("sha256", key).update("starcast-local-v1/" + purpose + "\0").update(value).digest("hex");
}

async function liveRecord(file: string): Promise<Runtime | null> {
  try {
    const record = JSON.parse(readPrivateFile(file, 600_000)) as Runtime;
    if (!/^[0-9a-f]{64}$/.test(record.probeKey)) return null;
    const nonce = randomHex();
    const reply = await fetch(localBase(record) + "/v1/starcast/ping", {
      headers: { "x-starcast-challenge": nonce }, redirect: "error", signal: AbortSignal.timeout(1_500),
    });
    await reply.body?.cancel();
    if (reply.status !== 204 ||
        !sameDigest(reply.headers.get("x-starcast-proof") ?? "", localProof(record.probeKey, "ping", nonce))) return null;
    return record;
  } catch { return null; }
}

export async function running(port?: number): Promise<Runtime | null> {
  const dir = runtimeDir();
  if (!fs.existsSync(dir)) return null;
  const files = port === undefined ? fs.readdirSync(dir).filter((name) => /^\d{1,5}\.json$/.test(name)) : [port + ".json"];
  const records = (await Promise.all(files.map((name) => liveRecord(path.join(dir, name)))))
    .filter((row): row is Runtime => row !== null);
  if (records.length > 1) throw new MarketError("multiple_proxies", "Select a running Starcast instance with --port.");
  return records[0] ?? null;
}

export function portBusy(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createServer();
    socket.once("error", () => resolve(true));
    socket.listen(port, "127.0.0.1", () => socket.close(() => resolve(false)));
  });
}
