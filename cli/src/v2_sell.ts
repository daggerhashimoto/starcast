/**
 * `starcast sell`: from a running model server to a seller that buyers can find, in one command.
 *
 * `packages/starcast-node/src/sell.ts` does the same for `starcast-node sell` and writes the same
 * files. Both packages' tests compare their config with one fixed example, so change the two
 * together. This package does not depend on the node, so it runs the one that is installed.
 */

import { type ChildProcess, execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { promisify } from "node:util";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { createNetworkConfig } from "./shared/config.js";
import { resolveStateRootDir } from "./shared/state.js";
import { redactSecrets, shellQuote } from "./shared/safe_text.js";
import {
  type Ask,
  V2_TESTNET,
  loadOrCreateKeyFile,
  makePrivateDir,
  prepareTestnetAccount,
} from "./v2_account.js";
import { errorText } from "./v2_channel.js";
import { type Flags, checkFlags, isOn, text } from "./v2_cli.js";
import { CHAINS } from "./v2_init.js";
import { classifyHost, readBaseUrl } from "./v2_protocol.js";
import type { SettlementChain } from "./v2_settlement.js";
import { type JsonRecord, readArray, readOneOf, readPricing, readRecord, readString } from "./v2_wire.js";

type Log = (line?: string) => void;

export const SELL_HELP = `Usage: starcast sell [options]

The default is a dry run. Discovery reads local model metadata. A dry run never starts inference,
creates a key, prepares a wallet or publishes an offer. Use --json for an importable local report.

  --discover                List the local chat servers and model IDs; no inference
  --source <type>           local, self-operated or hosted. Hosted offers stay private.
  --provider <slug>         Processor declaration for a hosted draft
  --seller-address <G...>   Require this settlement account before publication
  --cache-read <n>          Whole nUSD per cache read token (defaults to 1/5 input)
  --cache-write <n>         Whole nUSD per cache write token (defaults to input)
  --long-threshold <n>      Input threshold. Requires --long-in, --long-out, --long-read, --long-write
  --max-output <n>          Per-reply output cap, no larger than the declared context
  --concurrency <n>         Concurrent streams (default 1)
  --max-channels <n>        Open channels (default 12)
  --min-reserve <n>         Minimum buyer reserve in stroops (default 100000)
  --tools                   Request tool checks. A failed check withholds the claim.
  --test-local              Run the local compatibility pack without publishing or paying on-chain
  --publish                 Check the node, prepare the account and start the qualified seller.
                            May fund the Testnet seller via Friendbot and create its USDC trustline
                            through Horizon.
  --confirm-rights          Required for tests and publication. Confirms the right to serve this
                            model and use the selected machine. Hosted billing needs a private pilot.

  --backend <name>          ollama, lmstudio, vllm, sglang, openai-compat or anthropic-compat
  --base-url <url>          Where the model server is, such as http://127.0.0.1:8000/v1
  --api-key-env <NAME>      Environment variable that holds the model server's API key
  --model <id>              Model to sell (default: the first one that the server has)
  --price-in <nusd>         Nanodollars per input token: 100 is $0.10 per million tokens
  --price-out <nusd>        Nanodollars per output token
  --context-length <n>      Longest prompt and reply together, in tokens
  --config-out <path>       Default: ~/.starcast/node/config.json
  --secret-out <path>       The seller's key, made if it is missing. Default: ~/.starcast/node/seller.secret,
                            and on Mainnet ~/.starcast/node/seller-mainnet.secret
  --dry-run                 Print a sanitized draft. No publication, account setup or inference.
  --json                    One sanitized discovery, draft or local test report
  --write-only              Write the files and prepare the account, but do not start
  --non-interactive         Ask nothing

  --chain <chain>           stellar-testnet (default) or stellar-mainnet, which also needs:
  --directory <url>, --channels-contract <C...>, --deposits-contract <C...>, --rpc-url <url>

Without options, review the config of the last run. Mainnet requires explicit confirmation.`;

// ---------------------------------------------------------------------------
// Model servers
// ---------------------------------------------------------------------------

const LOCAL_BACKENDS = ["ollama", "lmstudio", "vllm", "sglang"] as const;
export type LocalBackend = (typeof LOCAL_BACKENDS)[number];
const BACKENDS = [...LOCAL_BACKENDS, "openai-compat", "anthropic-compat"] as const;
export type Backend = (typeof BACKENDS)[number];

const LABELS: Record<Backend, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  vllm: "vLLM",
  sglang: "SGLang",
  "openai-compat": "OpenAI-compatible API",
  "anthropic-compat": "Anthropic-compatible API",
};

const LOCAL_BASE_URLS: Readonly<Record<LocalBackend, string>> = {
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  vllm: "http://127.0.0.1:8000/v1",
  sglang: "http://127.0.0.1:30000/v1",
};

const PROBE_TIMEOUT_MS = 1_500;
const API_TIMEOUT_MS = 10_000;
/** Ollama and LM Studio load a model with this much unless told otherwise, whatever it could take. */
const DEFAULT_CONTEXT_LENGTH = 4_096;
/** These answer lists of models too, but not chats. */
const NOT_A_CHAT_MODEL = /embed|rerank/i;

export interface ModelServer {
  backend: Backend;
  baseUrl: string;
  /** `contextLength` only where the node reads it from the server as well. */
  models: { id: string; contextLength?: number }[];
}

export interface ProbeOptions {
  timeoutMs?: number;
  /** Where to look for each server. */
  baseUrls?: Partial<Record<LocalBackend, string>>;
}

const isLocalBackend = (backend: Backend): backend is LocalBackend =>
  (LOCAL_BACKENDS as readonly Backend[]).includes(backend);
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

async function getJson(url: string | URL, timeoutMs: number, init: RequestInit = {}): Promise<JsonRecord> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...init });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readRecord(await response.json(), "reply");
}

/** The active instance can have much less context than the model supports in principle. */
async function loadedContexts(
  backend: string, baseUrl: string, get: (path: string) => Promise<JsonRecord>,
): Promise<Map<string, number>> {
  const limits = new Map<string, number>();
  const ollama = backend === "ollama";
  if ((!ollama && backend !== "lmstudio") || !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(baseUrl).hostname)) {
    return limits;
  }
  const reply = await get(ollama ? "/api/ps" : "/api/v0/models").catch(() => null);
  const rows = ollama ? reply?.models : reply?.data;
  if (!Array.isArray(rows)) return limits;
  for (const row of rows) {
    const id = ollama ? row?.name : row?.id;
    const length = ollama ? row?.context_length : row?.loaded_context_length;
    if (typeof id === "string" && Number.isSafeInteger(length) && length > 0) {
      limits.set(id, Math.min(length, limits.get(id) ?? length));
    }
  }
  return limits;
}

function contextLimit(listed: number | undefined, loaded: number | undefined): number | undefined {
  return listed && loaded ? Math.min(listed, loaded) : listed ?? loaded;
}

async function probeServer(
  backend: Backend,
  baseUrl: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<ModelServer> {
  const isOllama = backend === "ollama";
  const url = isOllama ? new URL("/api/tags", baseUrl) : `${baseUrl}/models`;
  const reply = await getJson(url, timeoutMs, { headers });
  const loaded = await loadedContexts(backend, baseUrl, (path) => getJson(new URL(path, baseUrl), timeoutMs, { headers }));
  const models = readArray(isOllama ? reply.models : reply.data, "models", 10_000).flatMap((entry) => {
    const model = readRecord(entry, "model");
    const id = isOllama ? model.name : model.id;
    if (typeof id !== "string" || !id || NOT_A_CHAT_MODEL.test(id)) return [];
    const contextLength = contextLimit(isCount(model.max_model_len) ? model.max_model_len : undefined, loaded.get(id));
    return [{ id, ...(contextLength ? { contextLength } : {}) }];
  });
  return { backend, baseUrl, models };
}

/** The model servers that answer on this machine, asked all at once. */
export async function detectLocalServers(options: ProbeOptions = {}): Promise<ModelServer[]> {
  const found = await Promise.all(
    LOCAL_BACKENDS.map((backend) => {
      const baseUrl = options.baseUrls?.[backend] ?? LOCAL_BASE_URLS[backend];
      return probeServer(backend, baseUrl, options.timeoutMs ?? PROBE_TIMEOUT_MS).catch(() => null);
    }),
  );
  return found.filter((server) => server !== null);
}

/** What the node cannot find out by itself. A server that does not tell gets the safe answer. */
async function readModelDetails(
  { backend, baseUrl, models }: ModelServer,
  model: string,
): Promise<{ contextLength?: number; supportsTools?: boolean }> {
  const ask = (route: string, init?: RequestInit) =>
    getJson(new URL(route, baseUrl), PROBE_TIMEOUT_MS, init).catch((): JsonRecord => ({}));
  const reported = models.find(({ id }) => id === model)?.contextLength;

  if (backend === "ollama") {
    const shown = await ask("/api/show", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model }),
    });
    const set = Number(/^num_ctx\s+(\d+)/m.exec(String(shown.parameters ?? ""))?.[1]);
    return {
      contextLength: reported ?? (isCount(set) ? set : DEFAULT_CONTEXT_LENGTH),
      ...(Array.isArray(shown.capabilities) ? { supportsTools: shown.capabilities.includes("tools") } : {}),
    };
  }
  return { contextLength: reported ?? DEFAULT_CONTEXT_LENGTH };
}

// ---------------------------------------------------------------------------
// Hardware
// ---------------------------------------------------------------------------

export interface HardwareHint {
  gpu: string;
  vram_gb: number;
}

export interface Machine {
  platform: string;
  cpuModel: string;
  memoryBytes: number;
  /** Runs a program and returns what it prints. */
  run(command: string, args: string[]): Promise<string>;
}

const thisMachine = (): Machine => ({
  platform: os.platform(),
  cpuModel: os.cpus()[0]?.model ?? "",
  memoryBytes: os.totalmem(),
  run: async (command, args) => (await promisify(execFile)(command, args, { timeout: 5_000 })).stdout,
});

/** What buyers are told about the GPU. Null when none is found, which stops nobody from selling. */
export async function detectHardware(machine: Machine = thisMachine()): Promise<HardwareHint | null> {
  if (machine.platform === "darwin") {
    const brand = await machine.run("sysctl", ["-n", "machdep.cpu.brand_string"]).catch(() => machine.cpuModel);
    const gpu = brand.trim().slice(0, 64);
    // The GPU of these shares the memory of the machine.
    return gpu.startsWith("Apple") ? { gpu, vram_gb: Math.round(machine.memoryBytes / 2 ** 30) } : null;
  }
  try {
    const args = ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"];
    const gpus = (await machine.run("nvidia-smi", args)).trim().split("\n").map((line) => line.split(","));
    const name = gpus[0]?.[0]?.trim();
    const totalMb = gpus.reduce((sum, gpu) => sum + Number(gpu[1]), 0);
    if (!name || !Number.isFinite(totalMb)) return null;
    return {
      gpu: (gpus.length > 1 ? `${gpus.length}x ${name}` : name).slice(0, 64),
      vram_gb: Math.round(totalMb / 1024),
    };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Config file
// ---------------------------------------------------------------------------

interface SellerNetwork {
  chain: SettlementChain;
  directoryUrl: string;
  channelsContract: string;
  depositsContract: string;
  rpcUrl: string;
}

const SERVICE_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/;
const isLocal = (url: string) => classifyHost(new URL(url).hostname) === "local";
const isThisMachine = (url: string) => /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(url).hostname);

/** A name that a manifest can hold. Servers may use a file path, which is nobody else's business. */
function serviceIdFor(model: string): string {
  if (SERVICE_ID.test(model)) return model;
  const name = model.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const id = name.replace(/[^A-Za-z0-9._:@+-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 128);
  if (!id) throw new Error("The model's name has no characters that a listing can use; pass another --model.");
  return id;
}

/** The checks of the node's `readNodeConfig` that matter before it runs. It makes the rest itself. */
export function checkNodeConfig(value: unknown): { chain: SettlementChain; directoryUrl: string } {
  const config = readRecord(value, "config");
  if (Object.keys(config).some((name) => /secret|private_key|seed/i.test(name))) {
    throw new Error("The config file must not hold a secret.");
  }
  const chain = readOneOf(config.chain ?? "stellar-testnet", "chain", CHAINS);
  for (const name of ["channels_contract", "deposits_contract"]) {
    if (!StrKey.isValidContract(readString(config[name], name))) throw new Error(`${name} must be a contract ID (C...).`);
  }
  const plugins = readArray(config.plugins, "plugins", 32);
  if (plugins.length === 0) throw new Error("The config file names no model server.");
  plugins.forEach((entry, i) => {
    const plugin = readRecord(entry, `plugins[${i}]`);
    if ("api_key" in plugin) throw new Error(`plugins[${i}].api_key: name an environment variable in api_key_env instead.`);
    readBaseUrl(readString(plugin.base_url, `plugins[${i}].base_url`, 512), `plugins[${i}].base_url`, { allowLocal: true });
    // The plugin that is a server of its own names its models itself.
    if (plugin.plugin === "external-http") return;
    readArray(plugin.offerings, `plugins[${i}].offerings`, 64).forEach((item, j) => {
      const offering = readRecord(item, `plugins[${i}].offerings[${j}]`);
      const id = readString(offering.service_id, "service_id", 128);
      if (!SERVICE_ID.test(id)) throw new Error("service_id has characters that are not allowed.");
      readPricing(offering.pricing_nusd);
    });
  });
  const allowLocal = config.allow_local_directory === true;
  const directoryUrl = readString(config.directory_url, "directory_url", 512);
  return { chain, directoryUrl: readBaseUrl(directoryUrl, "directory_url", { allowLocal }) };
}

function readCount(raw: string, name: string, min: number, max: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function readNetwork(flags: Flags): SellerNetwork {
  const chain = readOneOf(text(flags, "chain") ?? "stellar-testnet", "--chain", CHAINS);
  const defaults: Partial<typeof V2_TESTNET> = chain === "stellar-testnet" ? V2_TESTNET : {};
  const read = (name: string, fallback?: string) => {
    const value = text(flags, name) ?? fallback;
    if (!value) throw new Error(`--chain ${chain} has no default for --${name}, so pass it.`);
    return value;
  };
  const contract = (name: string, fallback?: string) => {
    const id = read(name, fallback);
    if (!StrKey.isValidContract(id)) throw new Error(`--${name} must be a contract ID (C...).`);
    return id;
  };
  return {
    chain,
    directoryUrl: readBaseUrl(read("directory", defaults.directoryUrl), "--directory", { allowLocal: true }),
    channelsContract: contract("channels-contract", defaults.channelsContractId),
    depositsContract: contract("deposits-contract", defaults.depositsContractId),
    rpcUrl: readBaseUrl(read("rpc-url", defaults.rpcUrl), "--rpc-url", { allowLocal: true }),
  };
}

export interface SellOptions {
  /** Only the importable JSON report goes to stdout. Keep operator messages on the log. */
  writeReport?: (line: string) => void;
  /** Left out when nobody is there to answer. */
  ask?: Ask | null;
  probe?: ProbeOptions;
  hardware?: () => Promise<HardwareHint | null>;
  waitMs?: number;
  /** The node's `cli.js`. Null if it is not installed. */
  nodeProgram?: string | null;
  /** How this program is started, for the commands that are printed. Default: `starcast`. */
  program?: string;
}

async function choose<T>(ask: Ask | null, what: string, from: T[], name: (item: T) => string): Promise<T> {
  if (!ask || from.length < 2) return from[0];
  const list = from.map((item, i) => `  ${i + 1}. ${name(item)}`).join("\n");
  const answer = await ask(`${list}\n${what} (1-${from.length})?`, "1");
  return from[readCount(answer, "The answer", 1, from.length) - 1];
}

async function findServer(flags: Flags, log: Log, options: SellOptions, ask: Ask | null): Promise<ModelServer> {
  const apiKeyEnv = text(flags, "api-key-env");
  if (apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    // The value is left out of the message, because it may be the key itself.
    throw new Error("--api-key-env takes the name of an environment variable, not the key.");
  }
  const givenUrl = text(flags, "base-url");
  if (!flags.has("backend") && !givenUrl) {
    const found = await detectLocalServers(options.probe);
    const ready = found.filter(({ models }) => models.length > 0);
    if (ready.length === 0) {
      const empty = found.map(({ backend }) => LABELS[backend]).join(" and ");
      throw new Error(
        empty
          ? `${empty} is running but has no chat model yet. Load one and try again.`
          : "No model server answers on this machine. Start Ollama, LM Studio, vLLM or SGLang, or name yours with --backend and --base-url.",
      );
    }
    for (const { backend, baseUrl, models } of ready) {
      log(`Found:   ${LABELS[backend]} at ${baseUrl} (${models.map(({ id }) => safeModel(id)).slice(0, 5).join(", ")})`);
    }
    return choose(ask, "Which server sells", ready, ({ backend, baseUrl }) => `${LABELS[backend]} at ${baseUrl}`);
  }

  const backend = readOneOf(text(flags, "backend") ?? "openai-compat", "--backend", BACKENDS);
  const standard = isLocalBackend(backend)
    ? (options.probe?.baseUrls?.[backend] ?? LOCAL_BASE_URLS[backend])
    : undefined;
  const raw = givenUrl ?? standard;
  if (!raw) throw new Error(`--backend ${backend} needs --base-url.`);
  const baseUrl = readBaseUrl(raw, "--base-url", { allowLocal: true });
  const source = text(flags, "source");
  if (isOn(flags, "publish") || isOn(flags, "test-local")) {
    if (source === "hosted" || !source && (!isThisMachine(baseUrl) || !standard)) {
      throw new Error("Hosted API drafts cannot run local tests or publish. Review the private pilot instructions.");
    }
    if (!isThisMachine(baseUrl) && (isOn(flags, "test-local") || source === "local")) {
      throw new Error("Local checks require a loopback model server");
    }
  }
  if (!isThisMachine(baseUrl) && !isOn(flags, "write-only") && !isOn(flags, "publish") && !isOn(flags, "test-local")) {
    const selected = text(flags, "model");
    if (!selected) throw new Error("A remote draft needs --model because discovery is local only.");
    return { backend, baseUrl, models: [{ id: selected }] };
  }
  const key = apiKeyEnv ? process.env[apiKeyEnv]?.trim() : undefined;
  if (apiKeyEnv && !key) throw new Error("The variable named by --api-key-env is not set.");
  try {
    const timeoutMs = standard ? (options.probe?.timeoutMs ?? PROBE_TIMEOUT_MS) : API_TIMEOUT_MS;
    return await probeServer(backend, baseUrl, timeoutMs, key ? { authorization: `Bearer ${key}` } : {});
  } catch (err) {
    // An API may not list its models. A named one can be sold all the same.
    if (text(flags, "model") && !standard) return { backend, baseUrl, models: [] };
    throw new Error(`${LABELS[backend]} at ${baseUrl} did not list its models (${errorText(err)}).`);
  }
}

async function chooseModel(flags: Flags, { backend, models }: ModelServer, ask: Ask | null): Promise<string> {
  const wanted = text(flags, "model");
  if (wanted) {
    if (isLocalBackend(backend) && !models.some(({ id }) => id === wanted)) {
      const names = models.map(({ id }) => safeModel(id)).join(", ") || "none";
      throw new Error(`${LABELS[backend]} does not serve the model in --model. It has: ${names}.`);
    }
    // Everybody could read it in the directory.
    if (redactSecrets(wanted) !== wanted) throw new Error("--model holds a secret key (S...).");
    return wanted;
  }
  if (models.length === 0) throw new Error(`${LABELS[backend]} has no chat model. Load one, or pass --model.`);
  return (await choose(ask, "Which model", models, ({ id }) => safeModel(id))).id;
}

const MAX_PRICE_NUSD = 1_000_000_000;

/** Keep the seller inputs and the browser-safe projection identical in the standalone CLI. */
const PLAN_FLAGS = ["source", "provider", "cache-read", "cache-write", "long-threshold", "long-in", "long-out", "long-read", "long-write", "max-output", "concurrency", "max-channels", "min-reserve", "seller-address"] as const;
type SellerInputs = Partial<Record<(typeof PLAN_FLAGS)[number], string>> & { tools?: boolean };
const safeModel = (value: string) => {
  const id = serviceIdFor(value);
  if (redactSecrets(value) !== value || /(?:^|\/)(?:sk-|xai-|AIza|hf_)/i.test(id)) {
    throw new Error("Use a public model ID without credentials.");
  }
  return id;
};

function configurePlan(config: JsonRecord, args: SellerInputs, server: ModelServer, model: string) {
  const plugin = readRecord((config.plugins as unknown[])[0], "plugin");
  const offer = readRecord((plugin.offerings as unknown[])[0], "offer");
  const price = readRecord(offer.pricing_nusd, "pricing_nusd");
  const id = safeModel(model);
  const limit = (name: keyof SellerInputs, fallback: number, max: number, min = 1) =>
    args[name] === undefined ? fallback : readCount(String(args[name]), `--${name}`, min, max);
  const reported = server.models.find((item) => item.id === model)?.contextLength;
  const context = Number(offer.context_length ?? reported ?? DEFAULT_CONTEXT_LENGTH);
  if (reported && context > reported) {
    throw new Error("--context-length exceeds the server's reported limit of " + reported + " tokens. Reload the model or lower the offer.");
  }
  if (!Number.isSafeInteger(context) || context < 1 || context > 100_000_000) {
    throw new Error("Context must fit the server's advertised limit");
  }
  offer.context_length = context;
  offer.max_output_tokens = limit("max-output", Math.min(context, 4_096), Math.min(context, 10_000_000));
  price.cache_read = limit("cache-read", Number(price.cache_read), MAX_PRICE_NUSD, 0);
  price.cache_write = limit("cache-write", Number(price.cache_write), MAX_PRICE_NUSD, 0);
  const longNames = ["long-in", "long-out", "long-read", "long-write"] as const;
  if (args["long-threshold"] !== undefined || longNames.some((name) => args[name] !== undefined)) {
    if (args["long-threshold"] === undefined || longNames.some((name) => args[name] === undefined)) {
      throw new Error("Long-context pricing needs a threshold and all four long rates.");
    }
    price.long_context_threshold = limit("long-threshold", 0, context - 1);
    const longPrice = (name: typeof longNames[number]) => limit(name, 0, MAX_PRICE_NUSD, 0);
    price.long_context = { input: longPrice("long-in"), output: longPrice("long-out"),
      cache_read: longPrice("long-read"), cache_write: longPrice("long-write") };
  }
  const source = readOneOf(args.source ?? (isThisMachine(server.baseUrl) &&
    (LOCAL_BACKENDS as readonly string[]).includes(server.backend) ? "local" : "hosted"), "--source",
    ["local", "self-operated", "hosted"] as const);
  if (source === "local" && !isThisMachine(server.baseUrl)) throw new Error("Local discovery requires a loopback backend");
  if (args.provider !== undefined && (source !== "hosted" || !/^[a-z][a-z0-9-]{0,31}$/.test(args.provider))) {
    throw new Error("Use a lowercase provider slug with a hosted draft");
  }
  const alias = source === "hosted" ? (args.provider ? `starcast/hosted/${args.provider}/${id}` : null) : `starcast/local/${id}`;
  if (alias && alias.length > 128) throw new Error("Choose a shorter model ID for the processor declaration");
  const seller = args["seller-address"];
  if (seller !== undefined && !StrKey.isValidEd25519PublicKey(seller)) {
    throw new Error("Use the public Stellar settlement address");
  }
  if (args.tools && offer.supports_tools === false) throw new Error("The backend reports no tool support");
  offer.supports_tools = args.tools === true;
  offer.aliases = alias ? [alias] : [];
  const policy = {
    max_concurrent_turns: limit("concurrency", 1, 10_000),
    max_open_channels: limit("max-channels", 12, 720),
    min_reserve_stroops: String(limit("min-reserve", 100_000, Number.MAX_SAFE_INTEGER)),
  };
  return { ...config, policy, onboarding: {
    version: 1, source, backend: server.backend, seller_address: seller ?? null,
    reported_context: reported ?? null,
  } };
}

function publicPlan(config: JsonRecord, tests: unknown[] = []) {
  const raw = readRecord(config.onboarding, "onboarding. A saved legacy config needs a fresh --backend draft");
  const source = readOneOf(raw.source, "source", ["local", "self-operated", "hosted"] as const);
  const backend = readOneOf(raw.backend, "backend", BACKENDS);
  const plugin = readRecord(readArray(config.plugins, "plugins", 1)[0], "plugin");
  const offer = readRecord(readArray(plugin.offerings, "offerings", 1)[0], "offering");
  const id = safeModel(String(offer.service_id));
  const policy = readRecord(config.policy, "policy");
  const seller = raw.seller_address;
  if (seller != null && (typeof seller !== "string" || !StrKey.isValidEd25519PublicKey(seller))) {
    throw new Error("Invalid settlement address in saved config");
  }
  return {
    kind: "seller_plan", version: 1, chain: config.chain, endpoint_mode: "tunnel", source, backend,
    seller_address: seller ?? null, published: false, paid_probe: false,
    reported_context: raw.reported_context == null ? null : Number(raw.reported_context),
    offer: {
      service_id: id, context_length: Number(offer.context_length), max_output_tokens: Number(offer.max_output_tokens),
      supports_tools: offer.supports_tools === true, pricing_nusd: readPricing(offer.pricing_nusd),
      processor: source !== "hosted" ? "seller" :
        (Array.isArray(offer.aliases) && typeof offer.aliases[0] === "string" ?
          /^starcast\/hosted\/([a-z][a-z0-9-]{0,31})\//.exec(offer.aliases[0])?.[1] ?? null : null),
    },
    policy: {
      max_concurrent_turns: Number(policy.max_concurrent_turns),
      max_open_channels: Number(policy.max_open_channels),
      min_reserve_stroops: String(readCount(String(policy.min_reserve_stroops), "min_reserve_stroops", 1, Number.MAX_SAFE_INTEGER)),
    },
    tests,
  };
}

function localInventory(servers: ModelServer[]) {
  return { version: 1, kind: "seller_discovery", servers: servers.map((server) => ({
    backend: server.backend, models: server.models.map(({ id, contextLength }) => ({
      service_id: safeModel(id), exact: safeModel(id) === id, reported_context: contextLength ?? null,
    })),
  })) };
}


async function choosePrice(
  flags: Flags,
  name: "price-in" | "price-out",
  fallback: number,
  { baseUrl }: ModelServer,
  ask: Ask | null,
): Promise<number> {
  const given = text(flags, name);
  if (given !== undefined) return readCount(given, `--${name}`, 0, MAX_PRICE_NUSD);
  if (!isLocal(baseUrl) && !ask) {
    // An API bills the seller, so a guess could sell below cost.
    throw new Error(`Pass --price-in and --price-out: nobody else knows what ${baseUrl} costs you.`);
  }
  if (!ask) return fallback;
  const what = name === "price-in" ? "input" : "output";
  const answer = await ask(`Price per ${what} token in nanodollars (100 is $0.10 per million)?`, String(fallback));
  return readCount(answer, `The ${what} price`, 0, MAX_PRICE_NUSD);
}

/** The config file as the node's `readNodeConfig` takes it. It never holds a key. */
async function makeConfig(flags: Flags, log: Log, options: SellOptions, ask: Ask | null): Promise<JsonRecord> {
  const network = readNetwork(flags);
  const server = await findServer(flags, log, options, ask);
  const { backend, baseUrl } = server;
  const model = await chooseModel(flags, server, ask);
  const details = isThisMachine(server.baseUrl) ? await readModelDetails(server, model) : {};
  const givenContext = text(flags, "context-length");
  const contextLength = givenContext
    ? readCount(givenContext, "--context-length", 1, 100_000_000)
    : details.contextLength;
  if (contextLength && !givenContext) {
    log(`Context: ${contextLength} tokens. If the server takes more, pass --context-length.`);
  }
  const hardware = isThisMachine(baseUrl) ? await (options.hardware ?? detectHardware)() : null;
  if (hardware) log(`GPU:     ${hardware.gpu}, ${hardware.vram_gb} GB`);
  const priceIn = await choosePrice(flags, "price-in", 100, server, ask);
  const priceOut = await choosePrice(flags, "price-out", 400, server, ask);
  log(`Price:   $${priceIn / 1000} in, $${priceOut / 1000} out per million tokens`);

  const plugin = backend === "lmstudio" ? "openai-compat" : backend;
  const serviceId = serviceIdFor(model);
  const apiKeyEnv = text(flags, "api-key-env");
  const needsAllowLocal = (plugin === "openai-compat" || plugin === "anthropic-compat") && isLocal(baseUrl);
  return configurePlan({
    directory_url: network.directoryUrl,
    ...(isLocal(network.directoryUrl) ? { allow_local_directory: true } : {}),
    chain: network.chain,
    channels_contract: network.channelsContract,
    deposits_contract: network.depositsContract,
    rpc_url: network.rpcUrl,
    endpoint: { mode: "tunnel" },
    plugins: [
      {
        plugin,
        base_url: baseUrl,
        ...(needsAllowLocal ? { allow_local: true } : {}),
        ...(apiKeyEnv ? { api_key_env: apiKeyEnv } : {}),
        offerings: [
          {
            service_id: serviceId,
            ...(serviceId === model ? {} : { upstream_model: model }),
            pricing_nusd: {
              input: priceIn,
              cache_read: Math.round(priceIn / 5),
              cache_write: priceIn,
              output: priceOut,
            },
            ...(contextLength ? { context_length: contextLength } : {}),
            ...(details.supportsTools === false ? { supports_tools: false } : {}),
            ...(hardware ? { hardware_hint: hardware } : {}),
          },
        ],
      },
    ],
  }, { ...Object.fromEntries(PLAN_FLAGS.map((name) => [name, text(flags, name)])), tools: isOn(flags, "tools") }, server, model);
}

function readConfigFile(filePath: string): JsonRecord {
  const text = fs.readFileSync(filePath, "utf8");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file, which may be the key instead of the config.
    throw new Error(`${filePath} is not a JSON file.`);
  }
  return readRecord(value, filePath);
}

/**
 * Puts the new file in place at once, and keeps a copy of an old one. There is a whole config under the
 * name at any time, also if this is interrupted.
 */
export function writeConfig(
  filePath: string,
  config: JsonRecord,
  suffix = randomBytes(8).toString("hex"),
): string | null {
  makePrivateDir(path.dirname(filePath));
  const next = `${filePath}.${suffix}.tmp`;
  // Fails if something is there already, and so never writes through a link that somebody else has put there.
  const file = fs.openSync(next, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    } finally {
      fs.closeSync(file);
    }
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 17);
    const backup = fs.existsSync(filePath) ? `${filePath}.bak-${stamp}` : null;
    if (backup) fs.copyFileSync(filePath, backup, fs.constants.COPYFILE_EXCL);
    fs.renameSync(next, filePath);
    return backup;
  } catch (err) {
    fs.rmSync(next, { force: true });
    throw err;
  }
}

/** A config for Mainnet is not used only because it is there. Whoever forgot about it would sell for real money. */
async function confirmMainnet(configPath: string, ask: Ask | null): Promise<void> {
  const what = `${configPath} is for stellar-mainnet, where payments are real.`;
  const answer = ask ? await ask(`${what} Use it (yes or no)?`, "no") : "no";
  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new Error(`${what} Nothing was started. Pass --chain stellar-mainnet to use it.`);
  }
}

// ---------------------------------------------------------------------------
// Running the node
// ---------------------------------------------------------------------------

/** The node's folder in a checkout of the repository, where this file is in `cli/dist`. */
const CHECKOUT_NODE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "packages", "starcast-node");

/** What starts the node once it is installed or, in a checkout, built. That puts none on the PATH. */
export function nodeCommand(checkout = CHECKOUT_NODE): string {
  if (!fs.existsSync(path.join(checkout, "package.json"))) return "starcast-node";
  return `node ${shellQuote(path.join(checkout, "dist", "cli.js"))}`;
}

/**
 * The seller node that is installed on this machine: beside this package, in a checkout of the
 * repository, or on the PATH. It is never downloaded, because it is given the seller's key.
 */
export function findNodeProgram(): string | null {
  const candidates = [path.join(CHECKOUT_NODE, "dist", "cli.js")];
  try {
    candidates.unshift(path.join(path.dirname(createRequire(import.meta.url).resolve("@starcast/node")), "cli.js"));
  } catch {
    // Not a dependency here.
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    // A relative entry would run whatever the current folder holds.
    if (path.isAbsolute(dir)) candidates.push(path.join(dir, "starcast-node"));
  }
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  return found ? fs.realpathSync(found) : null;
}

/** The node gets its own key as a file, and not the buyer's. */
function nodeEnv(secretPath: string | null): NodeJS.ProcessEnv {
  const { STARCAST_WALLET_SECRET: _wallet, STARCAST_PROVIDER_WALLET_SECRET: _provider, ...env } = process.env;
  if (secretPath) {
    delete env.STARCAST_NODE_SECRET;
    env.STARCAST_NODE_SECRET_FILE = secretPath;
  }
  return env;
}

/** Runs a program to its end and passes on each line that it prints. */
async function runToEnd(child: ChildProcess, onLine: (line: string) => void): Promise<number> {
  const lines = createInterface({ input: child.stdout! });
  lines.on("line", onLine);
  const read = new Promise<void>((done) => lines.once("close", done));
  const code = await new Promise<number>((done, fail) => {
    child.once("error", fail);
    child.once("exit", (exitCode) => done(exitCode ?? 1));
  });
  await read;
  return code;
}

/** Match actual offers against the local setup. A model mentioned in diagnostics is not an offer. */
function checkedModels(config: JsonRecord, reports: unknown): string[] {
  const plugins = readArray(config.plugins, "plugins", 32);
  const checks = readArray(reports, "plugins", 32);
  if (checks.length !== plugins.length) return [];
  const models = new Set<string>();
  for (const [index, value] of checks.entries()) {
    const plugin = readRecord(plugins[index], "plugin");
    const report = readRecord(value, "plugin report");
    if (report.plugin !== plugin.plugin || readRecord(report.health, "health").ok !== true) return [];
    const expected = new Map(readArray(plugin.offerings ?? [], "configured offers", 64)
      .map(item => readRecord(item, "configured offer")).map(offer => [offer.service_id, offer]));
    for (const row of readArray(report.offerings, "offers", 64)) {
      const offer = readRecord(row, "offer");
      const id = readString(offer.service_id, "service_id", 128);
      if (!SERVICE_ID.test(id) || safeModel(id) !== id || models.has(id)) return [];
      if (plugin.plugin !== "external-http") {
        const saved = expected.get(id);
        if (!saved || !isDeepStrictEqual(readPricing(saved.pricing_nusd), readPricing(offer.pricing_nusd)) ||
            saved.context_length != null && saved.context_length !== offer.context_length ||
            saved.max_output_tokens != null && saved.max_output_tokens !== offer.max_output_tokens ||
            (saved.supports_tools === true) !== (offer.supports_tools === true)) return [];
      }
      models.add(id);
    }
  }
  return [...models];
}

async function checkNode(program: string, configPath: string, env: NodeJS.ProcessEnv, config: JsonRecord, seller: string) {
  const lines: string[] = [];
  const checked = await runToEnd(spawn(process.execPath, [program, "--config", configPath, "--check", "--json"],
    { env, stdio: ["ignore", "pipe", "inherit"] }), (line) => lines.push(line));
  const failed = { models: [] as string[], recovery: false };
  if (checked !== 0 || lines.length !== 1) return failed;
  try {
    const report = readRecord(JSON.parse(lines[0]!), "seller check");
    if (report.version !== 1 || report.seller !== seller || report.chain !== (config.chain ?? "stellar-testnet") ||
        report.channels_contract !== config.channels_contract) return failed;
    if (report.operation === "seller_recovery") return { models: [], recovery: true };
    if (report.operation !== "seller_check") return failed;
    return { models: checkedModels(config, report.plugins), recovery: false };
  } catch {
    return failed;
  }
}

async function runNode(
  program: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  chain: SettlementChain,
  recovery: boolean,
  log: Log,
): Promise<number> {
  const start = (...args: string[]) =>
    spawn(process.execPath, [program, "--config", configPath, ...args], { env, stdio: ["ignore", "pipe", "inherit"] });
  const node = start("--publish", "--confirm-rights", ...(recovery ? ["--require-state"] : []));
  // The node settles its channels before it stops, so this waits for it.
  const passOn = (signal: NodeJS.Signals) => void node.kill(signal);
  process.on("SIGINT", passOn).on("SIGTERM", passOn);
  try {
    return await runToEnd(node, (line) => {
      log(line);
      const listed = /^\S+ (.+) is listed in the directory$/.exec(line);
      if (listed) log(`Listed! Buyers can now use ${listed[1]} on ${chain}.`);
    });
  } finally {
    process.off("SIGINT", passOn).off("SIGTERM", passOn);
  }
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** These do not change what the config says. */
const RUN_FLAGS = ["config-out", "secret-out", "dry-run", "write-only", "non-interactive", "no-color",
  "publish", "confirm-rights", "discover", "json", "test-local"];
const CONFIG_FLAGS = [
  ...PLAN_FLAGS, "tools",
  "backend",
  "base-url",
  "api-key-env",
  "model",
  "price-in",
  "price-out",
  "context-length",
  "chain",
  "directory",
  "channels-contract",
  "deposits-contract",
  "rpc-url",
];

export async function cmdSell(flags: Flags, positionals: string[], log: Log, options: SellOptions = {}): Promise<number> {
  checkFlags(flags, [...RUN_FLAGS, ...CONFIG_FLAGS], "sell");
  if (positionals.length > 0) {
    // Not repeated, as people paste their secret key by mistake.
    throw new Error('Unexpected argument. "starcast sell" takes only options, which start with "--".');
  }
  const json = isOn(flags, "json");
  const emit = json ? options.writeReport ?? log : log;
  const publish = isOn(flags, "publish");
  const testing = isOn(flags, "test-local");
  const writeOnly = isOn(flags, "write-only");
  if ([isOn(flags, "dry-run"), writeOnly, testing, isOn(flags, "discover"), publish].filter(Boolean).length > 1 ||
      (json && (writeOnly || publish))) throw new Error("Choose one seller operation");
  if ((publish || testing) && !isOn(flags, "confirm-rights")) {
    throw new Error("Review the model source, costs and distribution terms before adding --confirm-rights.");
  }
  if (isOn(flags, "discover")) {
    const inventory = localInventory(await detectLocalServers(options.probe));
    emit(JSON.stringify(inventory, null, 2));
    if (!inventory.servers.length && !json) log("Start Ollama, LM Studio, vLLM or SGLang and retry.");
    return 0;
  }
  const ask = isOn(flags, "non-interactive") || json ? null : (options.ask ?? null);
  const nodeDir = path.join(resolveStateRootDir(), "node");
  const configPath = path.resolve(text(flags, "config-out") ?? path.join(nodeDir, "config.json"));
  if (testing) {
    const program = options.nodeProgram === undefined ? findNodeProgram() : options.nodeProgram;
    if (!program) throw new Error("Build the seller node before testing locally.");
    const args = [...flags].filter(([name]) => !["no-color", "config-out"].includes(name))
      .flatMap(([key, value]) => typeof value === "string" ? [`--${key}`, value] : value ? [`--${key}`] : []);
    return runToEnd(spawn(process.execPath, [program, "sell", "--config-out", configPath, ...args],
      { env: nodeEnv(null), stdio: ["ignore", "pipe", "inherit"] }), emit);
  }

  const wantedChain = flags.has("chain") ? readOneOf(text(flags, "chain"), "--chain", CHAINS) : undefined;
  const isShaped = CONFIG_FLAGS.some((name) => name !== "chain" && flags.has(name));
  const saved = !isShaped && fs.existsSync(configPath) ? readConfigFile(configPath) : null;
  // Another chain than that of the last run takes a new config.
  const reuses = saved !== null && (!wantedChain || (saved.chain ?? "stellar-testnet") === wantedChain);
  const config = reuses ? saved : await makeConfig(flags, json ? () => {} : log, options, ask);
  // Before a key is made, so that a refused config leaves nothing behind.
  const { chain, directoryUrl } = checkNodeConfig(config);
  const isMainnet = chain === "stellar-mainnet";
  if (isMainnet && !wantedChain) await confirmMainnet(configPath, ask);
  const testnetSecretPath = path.join(nodeDir, "seller.secret");
  const givenSecretPath = text(flags, "secret-out", "STARCAST_NODE_SECRET_FILE");
  const secretPath = path.resolve(
    givenSecretPath ?? (isMainnet ? path.join(nodeDir, "seller-mainnet.secret") : testnetSecretPath),
  );

  if (!writeOnly && !publish) {
    emit(JSON.stringify(publicPlan(config), null, 2));
    if (!json) log("Dry run: no key, payment, test inference or listing was created.");
    return 0;
  }
  if (publish && readRecord(config.onboarding, "seller onboarding").source === "hosted") {
    throw new Error("Hosted API drafts cannot publish. Review the private pilot instructions.");
  }

  const fromEnv = flags.has("secret-out") ? undefined : process.env.STARCAST_NODE_SECRET?.trim();
  if (fromEnv && !StrKey.isValidEd25519SecretSeed(fromEnv)) {
    throw new Error("STARCAST_NODE_SECRET does not hold a Stellar secret key (S...)");
  }
  const { secret, created } = fromEnv ? { secret: fromEnv, created: false } : loadOrCreateKeyFile(secretPath);
  const seller = Keypair.fromSecret(secret);
  const address = seller.publicKey();
  const wanted = readRecord(config.onboarding ?? {}, "onboarding").seller_address;
  if (wanted && wanted !== address) throw new Error("The seller key does not match the reviewed settlement address.");
  const keySource = fromEnv ? "STARCAST_NODE_SECRET" : secretPath;
  log(`Seller:  ${address} (${created ? "new key, saved in" : "key from"} ${keySource})`);
  if (created && isMainnet && givenSecretPath === undefined && fs.existsSync(testnetSecretPath)) {
    const old = shellQuote(testnetSecretPath);
    log(`         Mainnet has a key of its own now. If you sold there with the old one, pass --secret-out ${old}`);
  }
  if (reuses) {
    log(`Config:  ${configPath}, as it was. Pass --backend or --model to make a new one.`);
  } else {
    const backup = writeConfig(configPath, config);
    log(`Config:  ${configPath}${backup ? ` (the old one is now ${backup})` : ""}`);
  }

  const program = writeOnly ? null : options.nodeProgram === undefined ? findNodeProgram() : options.nodeProgram;
  const env = nodeEnv(fromEnv ? null : secretPath);
  if (!writeOnly && !program) {
    log("Not started: the seller node (@starcast/node) is not installed on this machine.");
    log("The config and key are ready. Install the node and run this command again to prepare the account.");
    const key = fromEnv ? "" : `STARCAST_NODE_SECRET_FILE=${shellQuote(secretPath)} `;
    log(`  ${key}${nodeCommand()} --config ${shellQuote(configPath)} --check`);
    return 1;
  }
  const report = program ? await checkNode(program, configPath, env, config, address) : null;
  // Only an explicit account setup or a successful local check may reach Horizon.
  if (report && !report.recovery && !report.models.length) {
    log("The local node check failed or found nothing to sell. Account setup and publication were skipped.");
    log("Check the node version, settlement account, saved rates and model server before retrying.");
    return 1;
  }
  if (report?.recovery) {
    log("Restoring seller controls and channels. Check seller status before expecting new traffic.");
  } else if (!isMainnet) {
    try {
      const network = createNetworkConfig();
      await prepareTestnetAccount(seller, {
        network,
        seller: true,
        log: (step) => log(`Account: ${step}`),
        ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
      });
      log("Account: ready to be paid in Testnet USDC");
    } catch (err) {
      log(`Account: not ready to be paid yet: ${errorText(err)}`);
      if (!writeOnly) {
        log("Nothing was started. Run the same command again in a moment.");
        return 1;
      }
    }
  } else {
    log(`Account: ${address} needs XLM for fees and a USDC trustline. On Mainnet that is up to you.`);
  }

  if (!program || !report) {
    const custom = [
      ...(isMainnet ? [`--chain ${chain}`] : []),
      ...(flags.has("config-out") ? [`--config-out ${shellQuote(configPath)}`] : []),
      ...(flags.has("secret-out") ? [`--secret-out ${shellQuote(secretPath)}`] : []),
    ];
    log(`Start it with: ${[`${options.program ?? "starcast"} sell`, ...custom, "--publish", "--confirm-rights"].join(" ")}`);
    return 0;
  }

  if (!report.recovery) {
    log(`Seller ${address} | Chain ${chain} | Model ${report.models.join(", ")} | E2EE active | Directory: ${directoryUrl} | Waiting for Secret-Shopper probe...`);
  }
  return runNode(program, configPath, env, chain, report.recovery, log);
}
