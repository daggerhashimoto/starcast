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

Finds a model server on this machine (Ollama, LM Studio, vLLM or SGLang), makes a seller key, writes
the config file and starts selling through the directory. No port has to be open.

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
  --dry-run                 Print the config. Write, send and start nothing
  --write-only              Write the files and prepare the account, but do not start
  --non-interactive         Ask nothing

  --chain <chain>           stellar-testnet (default) or stellar-mainnet, which also needs:
  --directory <url>, --channels-contract <C...>, --deposits-contract <C...>, --rpc-url <url>

Without options, the config of the last run is used again. If that one is for Mainnet, it also takes
--chain stellar-mainnet, so that nobody sells for real money by accident.`;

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

async function probeServer(
  backend: Backend,
  baseUrl: string,
  timeoutMs: number,
  headers: Record<string, string> = {},
): Promise<ModelServer> {
  const isOllama = backend === "ollama";
  const url = isOllama ? new URL("/api/tags", baseUrl) : `${baseUrl}/models`;
  const reply = await getJson(url, timeoutMs, { headers });
  const models = readArray(isOllama ? reply.models : reply.data, "models", 10_000).flatMap((entry) => {
    const model = readRecord(entry, "model");
    const id = isOllama ? model.name : model.id;
    if (typeof id !== "string" || !id || NOT_A_CHAT_MODEL.test(id)) return [];
    return [{ id, ...(isCount(model.max_model_len) ? { contextLength: model.max_model_len } : {}) }];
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
  const named = (list: unknown, key: string) =>
    (Array.isArray(list) ? (list as JsonRecord[]) : []).find((entry) => entry?.[key] === model);

  if (backend === "ollama") {
    const [running, shown] = await Promise.all([
      ask("/api/ps"),
      ask("/api/show", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model }),
      }),
    ]);
    const loaded = named(running.models, "name")?.context_length;
    const set = Number(/^num_ctx\s+(\d+)/m.exec(String(shown.parameters ?? ""))?.[1]);
    return {
      contextLength: isCount(loaded) ? loaded : isCount(set) ? set : DEFAULT_CONTEXT_LENGTH,
      ...(Array.isArray(shown.capabilities) ? { supportsTools: shown.capabilities.includes("tools") } : {}),
    };
  }
  if (backend === "lmstudio") {
    const loaded = named((await ask("/api/v0/models")).data, "id")?.loaded_context_length;
    return { contextLength: isCount(loaded) ? loaded : DEFAULT_CONTEXT_LENGTH };
  }
  const reported = models.find(({ id }) => id === model)?.contextLength;
  if (reported && isLocalBackend(backend)) return {};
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
      log(`Found:   ${LABELS[backend]} at ${baseUrl} (${models.map(({ id }) => id).slice(0, 5).join(", ")})`);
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
      const names = models.map(({ id }) => id).join(", ") || "none";
      throw new Error(`${LABELS[backend]} does not serve the model in --model. It has: ${names}.`);
    }
    // Everybody could read it in the directory.
    if (redactSecrets(wanted) !== wanted) throw new Error("--model holds a secret key (S...).");
    return wanted;
  }
  if (models.length === 0) throw new Error(`${LABELS[backend]} has no chat model. Load one, or pass --model.`);
  return (await choose(ask, "Which model", models, ({ id }) => id)).id;
}

const MAX_PRICE_NUSD = 1_000_000_000;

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
  const details = await readModelDetails(server, model);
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
  return {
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
  };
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

async function runNode(
  program: string,
  configPath: string,
  env: NodeJS.ProcessEnv,
  chain: SettlementChain,
  banner: (models: string) => string,
  log: Log,
): Promise<number> {
  const start = (...args: string[]) =>
    spawn(process.execPath, [program, "--config", configPath, ...args], { env, stdio: ["ignore", "pipe", "inherit"] });
  const report: string[] = [];
  const checked = await runToEnd(start("--check"), (line) => report.push(line));
  const models = [...report.join("\n").matchAll(/"service_id": "([^"]+)"/g)].map(([, id]) => id);
  if (checked !== 0 || models.length === 0) {
    log("Check:   the model server does not answer or does not have the model, so there is nothing to sell.");
    log("Start it, or pass --backend or --model for another one.");
    return 1;
  }
  log(banner(models.join(", ")));
  const node = start();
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
const RUN_FLAGS = ["config-out", "secret-out", "dry-run", "write-only", "non-interactive", "no-color"];
const CONFIG_FLAGS = [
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
  const ask = isOn(flags, "non-interactive") ? null : (options.ask ?? null);
  const nodeDir = path.join(resolveStateRootDir(), "node");
  const configPath = path.resolve(text(flags, "config-out") ?? path.join(nodeDir, "config.json"));

  const wantedChain = flags.has("chain") ? readOneOf(text(flags, "chain"), "--chain", CHAINS) : undefined;
  const isShaped = CONFIG_FLAGS.some((name) => name !== "chain" && flags.has(name));
  const saved = !isShaped && fs.existsSync(configPath) ? readConfigFile(configPath) : null;
  // Another chain than that of the last run takes a new config.
  const reuses = saved !== null && (!wantedChain || (saved.chain ?? "stellar-testnet") === wantedChain);
  const config = reuses ? saved : await makeConfig(flags, log, options, ask);
  // Before a key is made, so that a refused config leaves nothing behind.
  const { chain, directoryUrl } = checkNodeConfig(config);
  const isMainnet = chain === "stellar-mainnet";
  if (isMainnet && !wantedChain) await confirmMainnet(configPath, ask);
  const testnetSecretPath = path.join(nodeDir, "seller.secret");
  const givenSecretPath = text(flags, "secret-out", "STARCAST_NODE_SECRET_FILE");
  const secretPath = path.resolve(
    givenSecretPath ?? (isMainnet ? path.join(nodeDir, "seller-mainnet.secret") : testnetSecretPath),
  );

  if (isOn(flags, "dry-run")) {
    log(JSON.stringify(config, null, 2));
    log("Dry run: nothing was written, sent or started.");
    return 0;
  }

  const fromEnv = flags.has("secret-out") ? undefined : process.env.STARCAST_NODE_SECRET?.trim();
  if (fromEnv && !StrKey.isValidEd25519SecretSeed(fromEnv)) {
    throw new Error("STARCAST_NODE_SECRET does not hold a Stellar secret key (S...)");
  }
  const { secret, created } = fromEnv ? { secret: fromEnv, created: false } : loadOrCreateKeyFile(secretPath);
  const seller = Keypair.fromSecret(secret);
  const address = seller.publicKey();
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

  const writeOnly = isOn(flags, "write-only");
  if (!isMainnet) {
    try {
      const network = createNetworkConfig();
      await prepareTestnetAccount(seller, {
        network,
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

  if (writeOnly) {
    const custom = [
      ...(isMainnet ? [`--chain ${chain}`] : []),
      ...(flags.has("config-out") ? [`--config-out ${shellQuote(configPath)}`] : []),
      ...(flags.has("secret-out") ? [`--secret-out ${shellQuote(secretPath)}`] : []),
    ];
    log(`Start it with: ${[`${options.program ?? "starcast"} sell`, ...custom].join(" ")}`);
    return 0;
  }

  const program = options.nodeProgram === undefined ? findNodeProgram() : options.nodeProgram;
  if (!program) {
    log("Not started: the seller node (@starcast/node) is not installed on this machine.");
    log("Everything else is ready. Once it is installed, run this again, or:");
    const key = fromEnv ? "" : `STARCAST_NODE_SECRET_FILE=${shellQuote(secretPath)} `;
    log(`  ${key}${nodeCommand()} --config ${shellQuote(configPath)}`);
    return 1;
  }
  const banner = (models: string) =>
    `Seller ${address} | Chain ${chain} | Model ${models} | E2EE active | Directory: ${directoryUrl} | Waiting for Secret-Shopper probe...`;
  return runNode(program, configPath, nodeEnv(fromEnv ? null : secretPath), chain, banner, log);
}
