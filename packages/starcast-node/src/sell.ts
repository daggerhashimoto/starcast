/**
 * `starcast-node sell`: from a running model server to a seller that buyers can find, in one command.
 *
 * `cli/src/v2_sell.ts` does the same for `starcast sell` and writes the same files. Both packages'
 * tests compare their config with one fixed example, so change the two together.
 */

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { cpus, homedir, platform, totalmem } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { type ParseArgsConfig, parseArgs, promisify } from "node:util";
import {
  Ed25519Signer,
  type HardwareHint,
  type JsonRecord,
  type OfferingSpec,
  SETTLEMENT_CHAINS,
  type SettlementChain,
  classifyHost,
  readArray,
  readBaseUrl,
  readOffering,
  readOneOf,
  readRecord,
  redactSecrets,
  shellQuote,
} from "@starcast/protocol";
import { Account, Asset, Keypair, Networks, Operation, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { readNodeConfig, readSellerSecret } from "./config.js";
import type { StarcastNodeOptions } from "./node.js";
import type { SellerPlugin } from "./plugin.js";
import type { PluginName } from "./plugins/index.js";

export const SELL_USAGE = `Usage: starcast-node sell [options]     Set up a seller and start it
       starcast-node init [options]     The same as sell --write-only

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
--chain stellar-mainnet, so that nobody sells for real money by accident.
`;

// ---------------------------------------------------------------------------
// Model servers
// ---------------------------------------------------------------------------

const LOCAL_BACKENDS = ["ollama", "lmstudio", "vllm", "sglang"] as const;
export type LocalBackend = (typeof LOCAL_BACKENDS)[number];
export const BACKENDS = [...LOCAL_BACKENDS, "openai-compat", "anthropic-compat"] as const;
export type Backend = (typeof BACKENDS)[number];

const LABELS: Record<Backend, string> = {
  ollama: "Ollama",
  lmstudio: "LM Studio",
  vllm: "vLLM",
  sglang: "SGLang",
  "openai-compat": "OpenAI-compatible API",
  "anthropic-compat": "Anthropic-compatible API",
};

export const LOCAL_BASE_URLS: Readonly<Record<LocalBackend, string>> = {
  ollama: "http://127.0.0.1:11434/v1",
  lmstudio: "http://127.0.0.1:1234/v1",
  vllm: "http://127.0.0.1:8000/v1",
  sglang: "http://127.0.0.1:30000/v1",
};

const PROBE_TIMEOUT_MS = 1_500;
/** Ollama and LM Studio load a model with this much unless told otherwise, whatever it could take. */
const DEFAULT_CONTEXT_LENGTH = 4_096;
/** These answer lists of models too, but not chats. */
const NOT_A_CHAT_MODEL = /embed|rerank/i;

export interface ServedModel {
  id: string;
  /** Only where the plugin reads it from the server as well. */
  contextLength?: number;
}

export interface ModelServer {
  backend: Backend;
  baseUrl: string;
  models: ServedModel[];
}

export interface ProbeOptions {
  timeoutMs?: number;
  /** Where to look for each server. */
  baseUrls?: Partial<Record<LocalBackend, string>>;
}

async function getJson(url: string | URL, timeoutMs: number, init: RequestInit = {}): Promise<JsonRecord> {
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeoutMs), ...init });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readRecord(await response.json(), "reply");
}

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0;

export async function probeServer(
  backend: Backend,
  baseUrl: string,
  { timeoutMs = PROBE_TIMEOUT_MS, headers = {} }: { timeoutMs?: number; headers?: Record<string, string> } = {},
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
    LOCAL_BACKENDS.map((backend) =>
      probeServer(backend, options.baseUrls?.[backend] ?? LOCAL_BASE_URLS[backend], options).catch(() => null),
    ),
  );
  return found.filter((server) => server !== null);
}

interface ModelDetails {
  contextLength?: number;
  supportsTools?: boolean;
}

/** What the plugin cannot find out by itself. A server that does not tell gets the safe answer. */
async function readModelDetails({ backend, baseUrl, models }: ModelServer, model: string): Promise<ModelDetails> {
  const ask = (path: string, init?: RequestInit) =>
    getJson(new URL(path, baseUrl), PROBE_TIMEOUT_MS, init).catch((): JsonRecord => ({}));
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
  const readsItself = backend === "vllm" || backend === "sglang";
  const reported = models.find(({ id }) => id === model)?.contextLength;
  if (reported && readsItself) return {};
  return { contextLength: reported ?? DEFAULT_CONTEXT_LENGTH };
}

// ---------------------------------------------------------------------------
// Hardware
// ---------------------------------------------------------------------------

export interface Machine {
  platform: string;
  cpuModel: string;
  memoryBytes: number;
  /** Runs a program and returns what it prints. */
  run(command: string, args: string[]): Promise<string>;
}

const thisMachine = (): Machine => ({
  platform: platform(),
  cpuModel: cpus()[0]?.model ?? "",
  memoryBytes: totalmem(),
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

export interface SellerNetwork {
  chain: SettlementChain;
  directoryUrl: string;
  channelsContract: string;
  depositsContract: string;
  rpcUrl: string;
}

export const TESTNET: Readonly<SellerNetwork> = {
  chain: "stellar-testnet",
  directoryUrl: "https://directory.0ai.run",
  channelsContract: "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S",
  depositsContract: "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO",
  rpcUrl: "https://soroban-testnet.stellar.org",
};

export interface SellConfig {
  network: SellerNetwork;
  backend: Backend;
  baseUrl: string;
  apiKeyEnv?: string;
  /** What the server calls the model. */
  model: string;
  /** Nanodollars per token. */
  priceIn: number;
  priceOut: number;
  contextLength?: number;
  supportsTools?: boolean;
  hardware?: HardwareHint | null;
}

const isLocal = (url: string) => classifyHost(new URL(url).hostname) === "local";
const isThisMachine = (url: string) => /^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(url).hostname);

/** A name that a manifest can hold. Servers may use a file path, which is nobody else's business. */
function serviceIdFor(model: string): string {
  if (/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,127}$/.test(model)) return model;
  const name = model.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  const id = name.replace(/[^A-Za-z0-9._:@+-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 128);
  if (!id) throw new Error("The model's name has no characters that a listing can use; pass another --model.");
  return id;
}

/** The config file as `readNodeConfig` takes it. It never holds a key. */
export function buildNodeConfig(sell: SellConfig): JsonRecord {
  const { network, backend, baseUrl, model, priceIn, priceOut } = sell;
  const plugin: PluginName = backend === "lmstudio" ? "openai-compat" : backend;
  const serviceId = serviceIdFor(model);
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
        ...(sell.apiKeyEnv ? { api_key_env: sell.apiKeyEnv } : {}),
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
            ...(sell.contextLength ? { context_length: sell.contextLength } : {}),
            ...(sell.supportsTools === false ? { supports_tools: false } : {}),
            ...(sell.hardware ? { hardware_hint: sell.hardware } : {}),
          },
        ],
      },
    ],
  };
}

export interface PluginReport {
  name: string;
  ok: boolean;
  offerings: OfferingSpec[];
}

/** Asks each model server what it serves, as the directory will see it. */
export async function checkPlugins(plugins: readonly SellerPlugin[]): Promise<PluginReport[]> {
  return Promise.all(
    plugins.map(async (plugin) => {
      const { ok } = await plugin.health();
      const offerings = ok ? (await plugin.offerings()).map((offering) => readOffering(offering)) : [];
      return { name: plugin.name, ok, offerings };
    }),
  );
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

const starcastDir = () => join(homedir(), ".starcast");

/** New folders are private. An existing one is only changed if it is Starcast's own. */
function makePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const isOurs = dir === starcastDir() || dir.startsWith(starcastDir() + sep);
  if (isOurs && (statSync(dir).mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

export interface SellerKey {
  secret: string;
  address: string;
  created: boolean;
}

function readKey(env: NodeJS.ProcessEnv, source: string): SellerKey {
  const secret = readSellerSecret(env).trim();
  try {
    return { secret, address: Ed25519Signer.fromStellarSecret(secret).stellarAddress, created: false };
  } catch {
    throw new Error(`${source} does not hold a Stellar secret key (S...)`);
  }
}

/** Reads the seller's key from a private file, or makes one there. */
export function loadOrCreateSellerKey(path: string): SellerKey {
  const read = () => readKey({ STARCAST_NODE_SECRET_FILE: path }, path);
  if (existsSync(path)) return read();
  makePrivateDir(dirname(path));
  // Fails if another process has just made it, so no key is ever overwritten.
  writeFileSync(path, `${Keypair.random().secret()}\n`, { mode: 0o600, flag: "wx" });
  return { ...read(), created: true };
}

export function readConfigFile(path: string): JsonRecord {
  let text: string;
  let value: unknown;
  try {
    text = readFileSync(path, "utf8");
  } catch (err) {
    // The system's own message repeats the path, which may be the key instead.
    throw new Error(`The config file cannot be read (${(err as NodeJS.ErrnoException).code}).`);
  }
  try {
    value = JSON.parse(text);
  } catch {
    // The parser's own message quotes the file, which may be the key instead of the config.
    throw new Error(`${path} is not a JSON file.`);
  }
  return readRecord(value, path);
}

/**
 * Puts the new file in place at once, and keeps a copy of an old one. There is a whole config under the
 * name at any time, also if this is interrupted.
 */
export function writeConfig(
  path: string,
  config: JsonRecord,
  suffix = randomBytes(8).toString("hex"),
): string | null {
  makePrivateDir(dirname(path));
  const next = `${path}.${suffix}.tmp`;
  // Fails if something is there already, and so never writes through a link that somebody else has put there.
  const file = openSync(next, "wx", 0o600);
  try {
    try {
      writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
    } finally {
      closeSync(file);
    }
    const stamp = new Date().toISOString().replace(/\D/g, "").slice(0, 17);
    const backup = existsSync(path) ? `${path}.bak-${stamp}` : null;
    if (backup) copyFileSync(path, backup, constants.COPYFILE_EXCL);
    renameSync(next, path);
    return backup;
  } catch (err) {
    rmSync(next, { force: true });
    throw err;
  }
}

/** A config for Mainnet is not used only because it is there. Whoever forgot about it would sell for real money. */
async function confirmMainnet(configPath: string, ask: Ask | undefined): Promise<void> {
  const what = `${configPath} is for stellar-mainnet, where payments are real.`;
  const answer = ask ? await ask(`${what} Use it (yes or no)?`, "no") : "no";
  if (!/^y(es)?$/i.test(answer.trim())) {
    throw new Error(`${what} Nothing was started. Pass --chain stellar-mainnet to use it.`);
  }
}

// ---------------------------------------------------------------------------
// Testnet account
// ---------------------------------------------------------------------------

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** The most to pay for one operation, in stroops. The network takes less unless it is busy. */
const MAX_FEE = "100000";
const LEDGER_TIMEOUT_MS = 30_000;

export interface TestnetOptions {
  horizonUrl: string;
  friendbotUrl: string;
  log: (line: string) => void;
  /** Wait before the ledger is read again. */
  waitMs?: number;
}

/** Gives a Testnet account what a seller needs: XLM for fees, and a trustline to be paid in USDC. */
export async function prepareTestnetAccount(secret: string, options: TestnetOptions): Promise<void> {
  const { horizonUrl, friendbotUrl, log, waitMs = 1_500 } = options;
  const signer = Keypair.fromSecret(secret);
  const address = signer.publicKey();

  const read = async () => {
    const response = await fetch(`${horizonUrl}/accounts/${address}`, {
      redirect: "error",
      signal: AbortSignal.timeout(LEDGER_TIMEOUT_MS),
    });
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Horizon answered HTTP ${response.status}`);
    const account = readRecord(await response.json(), "account");
    return {
      sequence: String(account.sequence),
      trustsUsdc: readArray(account.balances, "balances", 1_000).some((entry) => {
        const { asset_code, asset_issuer } = readRecord(entry, "balance");
        return asset_code === "USDC" && asset_issuer === USDC_ISSUER;
      }),
    };
  };
  const readUntil = async (isReady: (account: Awaited<ReturnType<typeof read>>) => boolean) => {
    for (let attempt = 1; ; attempt += 1) {
      const account = await read();
      if (isReady(account) || attempt === 10) return account;
      await new Promise((done) => setTimeout(done, waitMs));
    }
  };

  let account = await read();
  if (!account) {
    const response = await fetch(`${friendbotUrl}/?addr=${address}`, {
      redirect: "error",
      signal: AbortSignal.timeout(LEDGER_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`Friendbot answered HTTP ${response.status}`);
    await response.body?.cancel();
    account = await readUntil((found) => found !== null);
    if (!account) throw new Error(`Friendbot paid ${address}, but Horizon does not show the account yet`);
    log("Account: got test XLM from Friendbot");
  }
  if (account.trustsUsdc) return;

  const tx = new TransactionBuilder(new Account(address, account.sequence), {
    fee: MAX_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.changeTrust({ asset: new Asset("USDC", USDC_ISSUER) }))
    .setTimeout(60)
    .build();
  tx.sign(signer);
  const sent = await fetch(`${horizonUrl}/transactions`, {
    method: "POST",
    body: new URLSearchParams({ tx: tx.toXDR() }),
    redirect: "error",
    signal: AbortSignal.timeout(LEDGER_TIMEOUT_MS),
  });
  // Horizon can give up waiting for a transaction that still goes through, so the ledger decides.
  const accepted = sent.ok || sent.status === 504;
  await sent.body?.cancel();
  if (!accepted) throw new Error(`Horizon refused the USDC trustline (HTTP ${sent.status})`);
  if (!(await readUntil((found) => found?.trustsUsdc === true))?.trustsUsdc) {
    throw new Error("The USDC trustline is not on the ledger yet");
  }
  log("Account: added the USDC trustline");
}

// ---------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------

/** Asks the person at the terminal. An empty answer means the fallback. */
export type Ask = (question: string, fallback: string) => Promise<string>;

export const askTerminal: Ask = async (question, fallback) => {
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await terminal.question(`${question} [${fallback}] `)).trim() || fallback;
  } finally {
    terminal.close();
  }
};

export interface SellOptions {
  env: NodeJS.ProcessEnv;
  log: (line: string) => void;
  /** Runs the node. Returns once it is started. */
  serve: (options: StarcastNodeOptions) => Promise<void>;
  /** Left out when nobody is there to answer. */
  ask?: Ask;
  probe?: ProbeOptions;
  hardware?: () => Promise<HardwareHint | null>;
  waitMs?: number;
}

const FLAGS = {
  backend: { type: "string" },
  "base-url": { type: "string" },
  "api-key-env": { type: "string" },
  model: { type: "string" },
  "price-in": { type: "string" },
  "price-out": { type: "string" },
  "context-length": { type: "string" },
  chain: { type: "string" },
  directory: { type: "string" },
  "channels-contract": { type: "string" },
  "deposits-contract": { type: "string" },
  "rpc-url": { type: "string" },
  "config-out": { type: "string" },
  "secret-out": { type: "string" },
  "dry-run": { type: "boolean" },
  "write-only": { type: "boolean" },
  "non-interactive": { type: "boolean" },
  help: { type: "boolean" },
} as const;
/** These do not change what the config says. */
const RUN_FLAGS = ["config-out", "secret-out", "dry-run", "write-only", "non-interactive", "help"];

type Values = ReturnType<typeof parseArgs<{ options: typeof FLAGS }>>["values"];

/**
 * `parseArgs` without its habit to repeat what it does not understand, which may be a secret key that
 * was pasted by mistake. `unexpected` is the message for an argument that is no option.
 */
export function readArgs<T extends NonNullable<ParseArgsConfig["options"]>>(
  args: string[],
  options: T,
  unexpected: string,
) {
  try {
    const { values, positionals } = parseArgs({ args, options, allowPositionals: true });
    if (positionals.length > 0) throw new Error(unexpected);
    return values;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") throw err;
    const name = /^Unknown option '(--[a-z][a-z0-9-]{0,39})'/.exec((err as Error).message)?.[1];
    throw new Error(name ? `Unknown option '${name}'` : "Unknown option");
  }
}

function readCount(raw: string, name: string, min: number, max: number): number {
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || value < min || value > max) {
    throw new Error(`${name} must be a whole number from ${min} to ${max}.`);
  }
  return value;
}

function readNetwork(values: Values): SellerNetwork {
  const chain = readOneOf(values.chain ?? TESTNET.chain, "--chain", SETTLEMENT_CHAINS);
  const defaults: Partial<SellerNetwork> = chain === "stellar-testnet" ? TESTNET : {};
  const read = (name: "directory" | "channels-contract" | "deposits-contract" | "rpc-url", fallback?: string) => {
    const value = values[name] ?? fallback;
    if (!value) throw new Error(`--chain ${chain} has no default for --${name}, so pass it.`);
    return value;
  };
  const contract = (name: "channels-contract" | "deposits-contract", fallback?: string) => {
    const id = read(name, fallback);
    if (!StrKey.isValidContract(id)) throw new Error(`--${name} must be a contract ID (C...).`);
    return id;
  };
  return {
    chain,
    directoryUrl: readBaseUrl(read("directory", defaults.directoryUrl), "--directory", { allowLocal: true }),
    channelsContract: contract("channels-contract", defaults.channelsContract),
    depositsContract: contract("deposits-contract", defaults.depositsContract),
    rpcUrl: readBaseUrl(read("rpc-url", defaults.rpcUrl), "--rpc-url", { allowLocal: true }),
  };
}

async function choose<T>(ask: Ask | undefined, what: string, from: T[], name: (item: T) => string): Promise<T> {
  if (!ask || from.length < 2) return from[0]!;
  const list = from.map((item, i) => `  ${i + 1}. ${name(item)}`).join("\n");
  const answer = await ask(`${list}\n${what} (1-${from.length})?`, "1");
  return from[readCount(answer, "The answer", 1, from.length) - 1]!;
}

async function findServer(values: Values, options: SellOptions, ask: Ask | undefined): Promise<ModelServer> {
  const apiKeyEnv = values["api-key-env"];
  if (apiKeyEnv !== undefined && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv)) {
    // The value is left out of the message, because it may be the key itself.
    throw new Error("--api-key-env takes the name of an environment variable, not the key.");
  }
  if (values.backend === undefined && values["base-url"] === undefined) {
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
      options.log(`Found:   ${LABELS[backend]} at ${baseUrl} (${models.map(({ id }) => id).slice(0, 5).join(", ")})`);
    }
    return choose(ask, "Which server sells", ready, ({ backend, baseUrl }) => `${LABELS[backend]} at ${baseUrl}`);
  }

  const backend = readOneOf(values.backend ?? "openai-compat", "--backend", BACKENDS);
  const standard = (LOCAL_BACKENDS as readonly string[]).includes(backend)
    ? (options.probe?.baseUrls?.[backend as LocalBackend] ?? LOCAL_BASE_URLS[backend as LocalBackend])
    : undefined;
  const raw = values["base-url"] ?? standard;
  if (!raw) throw new Error(`--backend ${backend} needs --base-url.`);
  const baseUrl = readBaseUrl(raw, "--base-url", { allowLocal: true });
  const key = apiKeyEnv ? options.env[apiKeyEnv]?.trim() : undefined;
  if (apiKeyEnv && !key) throw new Error("The variable named by --api-key-env is not set.");
  try {
    return await probeServer(backend, baseUrl, {
      timeoutMs: standard ? options.probe?.timeoutMs : 10_000,
      headers: key ? { authorization: `Bearer ${key}` } : {},
    });
  } catch (err) {
    // An API may not list its models. A named one can be sold all the same.
    if (values.model && !standard) return { backend, baseUrl, models: [] };
    throw new Error(`${LABELS[backend]} at ${baseUrl} did not list its models (${errorText(err)}).`);
  }
}

async function chooseModel(values: Values, server: ModelServer, ask: Ask | undefined): Promise<string> {
  const { backend, models } = server;
  if (values.model) {
    const listsAll = (LOCAL_BACKENDS as readonly string[]).includes(backend);
    if (listsAll && !models.some(({ id }) => id === values.model)) {
      const names = models.map(({ id }) => id).join(", ") || "none";
      throw new Error(`${LABELS[backend]} does not serve the model in --model. It has: ${names}.`);
    }
    // Everybody could read it in the directory.
    if (redactSecrets(values.model) !== values.model) throw new Error("--model holds a secret key (S...).");
    return values.model;
  }
  if (models.length === 0) throw new Error(`${LABELS[backend]} has no chat model. Load one, or pass --model.`);
  return (await choose(ask, "Which model", models, ({ id }) => id)).id;
}

const MAX_PRICE_NUSD = 1_000_000_000;

async function choosePrice(
  values: Values,
  name: "price-in" | "price-out",
  fallback: number,
  server: ModelServer,
  ask: Ask | undefined,
): Promise<number> {
  const given = values[name];
  if (given !== undefined) return readCount(given, `--${name}`, 0, MAX_PRICE_NUSD);
  if (!isLocal(server.baseUrl) && !ask) {
    // An API bills the seller, so a guess could sell below cost.
    throw new Error(`Pass --price-in and --price-out: nobody else knows what ${server.baseUrl} costs you.`);
  }
  if (!ask) return fallback;
  const what = name === "price-in" ? "input" : "output";
  const answer = await ask(`Price per ${what} token in nanodollars (100 is $0.10 per million)?`, String(fallback));
  return readCount(answer, `The ${what} price`, 0, MAX_PRICE_NUSD);
}

async function makeConfig(values: Values, options: SellOptions, ask: Ask | undefined): Promise<JsonRecord> {
  const network = readNetwork(values);
  const server = await findServer(values, options, ask);
  const model = await chooseModel(values, server, ask);
  const details = await readModelDetails(server, model);
  const contextLength = values["context-length"]
    ? readCount(values["context-length"], "--context-length", 1, 100_000_000)
    : details.contextLength;
  if (contextLength && !values["context-length"]) {
    options.log(`Context: ${contextLength} tokens. If the server takes more, pass --context-length.`);
  }
  const hardware = isThisMachine(server.baseUrl) ? await (options.hardware ?? detectHardware)() : null;
  if (hardware) options.log(`GPU:     ${hardware.gpu}, ${hardware.vram_gb} GB`);
  const priceIn = await choosePrice(values, "price-in", 100, server, ask);
  const priceOut = await choosePrice(values, "price-out", 400, server, ask);
  options.log(`Price:   $${priceIn / 1000} in, $${priceOut / 1000} out per million tokens`);
  return buildNodeConfig({
    network,
    backend: server.backend,
    baseUrl: server.baseUrl,
    model,
    priceIn,
    priceOut,
    hardware,
    ...(values["api-key-env"] ? { apiKeyEnv: values["api-key-env"] } : {}),
    ...(contextLength ? { contextLength } : {}),
    ...(details.supportsTools === undefined ? {} : { supportsTools: details.supportsTools }),
  });
}

const errorText = (err: unknown) => redactSecrets(err instanceof Error ? err.message : String(err));

/** Runs `starcast-node sell`. Returns the exit code, or 0 once the node is started. */
export async function runSell(args: string[], options: SellOptions): Promise<number> {
  const unexpected = 'Unexpected argument. "starcast-node sell" takes only options, which start with "--".';
  const values = readArgs(args, FLAGS, unexpected);
  const { env, log } = options;
  if (values.help) {
    log(SELL_USAGE.trimEnd());
    return 0;
  }
  const ask = values["non-interactive"] ? undefined : options.ask;
  const nodeDir = join(starcastDir(), "node");
  const configPath = resolve(values["config-out"] ?? join(nodeDir, "config.json"));

  const wantedChain =
    values.chain === undefined ? undefined : readOneOf(values.chain, "--chain", SETTLEMENT_CHAINS);
  const isShaped = Object.keys(values).some((name) => name !== "chain" && !RUN_FLAGS.includes(name));
  const saved = !isShaped && existsSync(configPath) ? readConfigFile(configPath) : null;
  // Another chain than that of the last run takes a new config.
  const reuses = saved !== null && (!wantedChain || (saved.chain ?? TESTNET.chain) === wantedChain);
  const config = reuses ? saved : await makeConfig(values, options, ask);
  // Before a key is made, so that a refused config leaves nothing behind.
  const { chain } = readNodeConfig(config, Keypair.random().secret()).settlement;
  const isMainnet = chain === "stellar-mainnet";
  if (isMainnet && !wantedChain) await confirmMainnet(configPath, ask);
  const testnetSecretPath = join(nodeDir, "seller.secret");
  const givenSecretPath = values["secret-out"] ?? env.STARCAST_NODE_SECRET_FILE;
  const secretPath = resolve(
    givenSecretPath ?? (isMainnet ? join(nodeDir, "seller-mainnet.secret") : testnetSecretPath),
  );

  if (values["dry-run"]) {
    log(JSON.stringify(config, null, 2));
    log("Dry run: nothing was written, sent or started.");
    return 0;
  }

  const fromEnv = values["secret-out"] === undefined && Boolean(env.STARCAST_NODE_SECRET);
  const key = fromEnv ? readKey(env, "STARCAST_NODE_SECRET") : loadOrCreateSellerKey(secretPath);
  const nodeOptions = readNodeConfig(config, key.secret);
  const keySource = fromEnv ? "STARCAST_NODE_SECRET" : secretPath;
  log(`Seller:  ${key.address} (${key.created ? "new key, saved in" : "key from"} ${keySource})`);
  if (key.created && isMainnet && givenSecretPath === undefined && existsSync(testnetSecretPath)) {
    const old = shellQuote(testnetSecretPath);
    log(`         Mainnet has a key of its own now. If you sold there with the old one, pass --secret-out ${old}`);
  }
  if (reuses) {
    log(`Config:  ${configPath}, as it was. Pass --backend or --model to make a new one.`);
  } else {
    const backup = writeConfig(configPath, config);
    log(`Config:  ${configPath}${backup ? ` (the old one is now ${backup})` : ""}`);
  }

  if (!isMainnet) {
    try {
      await prepareTestnetAccount(key.secret, {
        horizonUrl: env.STARCAST_HORIZON_URL ?? "https://horizon-testnet.stellar.org",
        friendbotUrl: env.STARCAST_FRIENDBOT_URL ?? "https://friendbot.stellar.org",
        log,
        ...(options.waitMs === undefined ? {} : { waitMs: options.waitMs }),
      });
      log("Account: ready to be paid in Testnet USDC");
    } catch (err) {
      log(`Account: not ready to be paid yet: ${errorText(err)}`);
      if (!values["write-only"]) {
        log("Nothing was started. Run the same command again in a moment.");
        return 1;
      }
    }
  } else {
    log(`Account: ${key.address} needs XLM for fees and a USDC trustline. On Mainnet that is up to you.`);
  }

  if (values["write-only"]) {
    const custom = [
      ...(isMainnet ? [`--chain ${chain}`] : []),
      ...(values["config-out"] ? [`--config-out ${shellQuote(configPath)}`] : []),
      ...(values["secret-out"] ? [`--secret-out ${shellQuote(secretPath)}`] : []),
    ];
    log(`Start it with: ${["starcast-node sell", ...custom].join(" ")}`);
    return 0;
  }

  const reports = await checkPlugins(nodeOptions.plugins);
  const offered = reports.flatMap(({ offerings }) => offerings);
  for (const { name } of reports.filter(({ ok }) => !ok)) log(`Check:   the ${name} server does not answer`);
  if (offered.length === 0) {
    log("There is nothing to sell. Start the model server, or pass --backend or --model for another one.");
    return 1;
  }
  const directoryUrl = nodeOptions.directoryUrl ?? "none";
  const models = offered.map(({ service_id }) => service_id).join(", ");
  log(
    `Seller ${key.address} | Chain ${chain} | Model ${models} | E2EE active | Directory: ${directoryUrl} | Waiting for Secret-Shopper probe...`,
  );
  await options.serve({
    ...nodeOptions,
    log: (message) => {
      log(`${new Date().toISOString()} ${message}`);
      const listed = /^(.+) is listed in the directory$/.exec(message);
      if (listed) log(`Listed! Buyers can now use ${listed[1]} on ${chain}.`);
    },
  });
  return 0;
}
