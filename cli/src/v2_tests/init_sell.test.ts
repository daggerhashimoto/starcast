/** `starcast init` and `starcast sell`, against copies of everything they talk to. */

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import nodeFs, * as fs from "node:fs";
import * as http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { type TestContext, after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Keypair, Networks, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { createNetworkConfig } from "../shared/config.js";
import { programCommand, redactSecrets, shellQuote } from "../shared/safe_text.js";
import { type Ask, clientKeyPath, loadOrCreateKeyFile, prepareTestnetAccount, readKeyFile } from "../v2_account.js";
import { type Flags, cmdV2Vault, openV2Proxy } from "../v2_cli.js";
import { cmdInit } from "../v2_init.js";
import {
  type LocalBackend,
  type SellOptions,
  checkNodeConfig,
  cmdSell,
  detectHardware,
  detectLocalServers,
  nodeCommand,
  writeConfig,
} from "../v2_sell.js";
import { fakeContracts } from "./fake_contracts.js";
import { Market } from "./market.js";

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const CHANNELS = "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S";
const DEPOSITS = "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO";
const ENTRY = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");
const DEAD = "http://127.0.0.1:1/v1";

const ENV_NAMES = [
  "STARCAST_STATE_DIR",
  "STARCAST_HORIZON_URL",
  "STARCAST_WALLET_SECRET",
  "STARCAST_NODE_SECRET",
  "STARCAST_NODE_SECRET_FILE",
  "STARCAST_DIRECTORY_URL",
  "STARCAST_V2_CHANNELS_CONTRACT_ID",
  "STARCAST_V2_DEPOSITS_CONTRACT_ID",
];
const previousEnv = new Map(ENV_NAMES.map((name) => [name, process.env[name]]));
let restoreContracts = () => {};
let market: Market;

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

before(async () => {
  for (const name of ENV_NAMES) delete process.env[name];
  market = await Market.open(0n, [{ e2ee: true }, {}]);
  restoreContracts = fakeContracts(market.ledger);
});

after(async () => {
  restoreContracts();
  for (const [name, value] of previousEnv) setEnv(name, value);
  await market.close();
});

/** A state folder of its own, so that nothing here touches the real ~/.starcast. */
function newStateDir(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "starcast-init-"));
  process.env.STARCAST_STATE_DIR = dir;
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Handler = (route: string, body: string) => unknown;

/** Answers with the JSON that `handler` returns, or 404 for undefined, or the status of a number. */
async function startServer(t: TestContext, handler: Handler): Promise<string> {
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const reply = handler(req.url!, body);
    res.writeHead(typeof reply === "number" ? reply : reply === undefined ? 404 : 200, { "content-type": "application/json" });
    res.end(JSON.stringify(reply ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Horizon and Friendbot for one ledger. */
async function startLedger(t: TestContext) {
  const usdc = new Map<string, string | null>();
  const transactions: Transaction[] = [];
  const funded: string[] = [];
  const url = await startServer(t, (route, body) => {
    const address = /^\/\?addr=(G\w+)$/.exec(route)?.[1];
    if (address) {
      funded.push(address);
      usdc.set(address, null);
      return {};
    }
    if (route === "/transactions") {
      const tx = TransactionBuilder.fromXDR(new URLSearchParams(body).get("tx")!, Networks.TESTNET) as Transaction;
      transactions.push(tx);
      usdc.set(tx.source, "0.0000000");
      return {};
    }
    const balance = usdc.get(route.replace("/accounts/", ""));
    if (balance === undefined) return undefined;
    const line = { balance, asset_code: "USDC", asset_issuer: USDC_ISSUER };
    return { sequence: "41", balances: [...(balance === null ? [] : [line]), { balance: "10000.0", asset_type: "native" }] };
  });
  process.env.STARCAST_HORIZON_URL = url;
  return { url, usdc, transactions, funded };
}

/** `config.ts` reads Friendbot's address once, at the start. So Friendbot is caught on its way out. */
function catchFriendbot(t: TestContext, url: string): void {
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (input: string | URL, init?: RequestInit) =>
    real(String(input).replace("https://friendbot.stellar.org", url), init),
  );
}

async function init(more: Record<string, string | boolean> = {}, ask?: Ask) {
  const lines: string[] = [];
  const flags: Flags = new Map(
    Object.entries({
      directory: market.directory.url,
      "channels-contract": market.ledger.domain.channelsContractId,
      ...(ask ? {} : { "non-interactive": true }),
      ...more,
    }),
  );
  const code = await cmdInit(flags, [], (line = "") => lines.push(line), { waitMs: 1, ...(ask ? { ask } : {}) });
  const out = lines.join("\n");
  return { code, out, address: /Wallet: +(G\w{55})/.exec(out)?.[1] ?? "" };
}

/** The options in the proxy command that `init` prints. */
function printedProxyArgs(out: string): string[] {
  const line = /^ {2}(?:starcast|node \S+) (proxy .+)$/m.exec(out)?.[1];
  assert.ok(line, out);
  return line.split(" ");
}

function runProgram(env: NodeJS.ProcessEnv, program: string, args: string[]): Promise<{
  code: number; text: string; stdout: string; stderr: string;
}> {
  return new Promise((resolve) => {
    // Not in the repository, where a path that was meant as something else could leave a file.
    const options = { env: { ...env, NO_COLOR: "1" }, cwd: env.STARCAST_STATE_DIR };
    execFile(program, args, options, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr, stdout, stderr }),
    );
  });
}

const run = (env: NodeJS.ProcessEnv, ...args: string[]) => runProgram(env, process.execPath, [ENTRY, ...args]);

/** Neither the key nor any longer part of it, in upper or lower case. */
function assertNoSecret(text: string, secret: string, what: string): void {
  for (let i = 0; i + 8 <= secret.length; i++) {
    const part = secret.slice(i, i + 8).toLowerCase();
    assert.ok(!text.toLowerCase().includes(part), `${what} shows a part of the key`);
  }
}

/** The words of a printed command, as a shell reads them. */
const shellWords = (command: string) =>
  execFileSync("sh", ["-c", `for word in ${command}; do printf '%s\\n' "$word"; done`], { encoding: "utf8" })
    .trimEnd()
    .split("\n");

const mode = (file: string) => fs.statSync(file).mode & 0o777;

// ---------------------------------------------------------------------------
// init
// ---------------------------------------------------------------------------

test("init makes a wallet, funds it, deposits, and prints a proxy command that serves requests", async (t) => {
  const dir = newStateDir(t);
  const ledger = await startLedger(t);
  catchFriendbot(t, ledger.url);
  const faucet: string[] = [];
  market.directory.faucet = (address) => {
    faucet.push(address);
    ledger.usdc.set(address, "20.0000000");
    return 200;
  };
  t.after(() => {
    market.directory.faucet = null;
  });

  const first = await init();
  assert.equal(first.code, 0, first.out);
  const keyFile = path.join(dir, "client.key");
  assert.equal(Keypair.fromSecret(readKeyFile(keyFile)!).publicKey(), first.address);
  assert.equal(mode(keyFile), 0o600);
  assert.deepEqual([ledger.funded, faucet, ledger.transactions.length], [[first.address], [first.address], 1]);
  assert.match(first.out, /qwen.*\$[\d.]+ in, \$[\d.]+ out per 1M tokens \(2 sellers, E2EE at 1\)/i);
  assert.match(first.out, /got 20 USDC from the directory's faucet[^]*Added 5 USDC[^]*Approved channels contract/);
  assert.match(first.out, /^ +ANTHROPIC_BASE_URL=http:\/\/127\.0\.0\.1:8787 ANTHROPIC_AUTH_TOKEN=local claude$/m);
  assert.match(first.out, /^ +OPENAI_BASE_URL=http:\/\/127\.0\.0\.1:8787\/v1 OPENAI_API_KEY=local$/m);
  assert.ok(!first.out.includes(readKeyFile(keyFile)!));

  const again = await init();
  assert.equal(again.address, first.address);
  assert.match(again.out, /Deposit: +5 USDC free, 0 USDC reserved\nApproval: done/);
  assert.equal(market.ledger.getBuyer(first.address)?.availableStroops, 50_000_000n, "nothing is deposited twice");
  assert.deepEqual([ledger.funded.length, faucet.length, ledger.transactions.length], [1, 1, 1]);

  // The printed options, as they are, start a proxy that pays from this deposit.
  const args = printedProxyArgs(first.out);
  assert.deepEqual(args.slice(0, 6), ["proxy", "--directory", market.directory.url, "--require-e2ee", "--port", "8787"]);
  const flags: Flags = new Map<string, string | boolean>([
    ["directory", args[2]],
    ["require-e2ee", true],
    ["channels-contract", args[args.indexOf("--channels-contract") + 1]],
    ["allow-local-sellers", true],
  ]);
  const proxy = await openV2Proxy(flags, { host: "127.0.0.1", port: 0 }, () => {});
  const reply = await fetch(`${proxy.baseUrl}/v1/messages`, {
    method: "POST",
    body: JSON.stringify({ model: "qwen", max_tokens: 50, messages: [{ role: "user", content: "Hi" }] }),
  });
  assert.equal(reply.status, 200, await reply.clone().text());
  assert.match(await reply.text(), /Hello there/);
  await proxy.shutdown();
});

test("init goes on with the wallet of earlier commands, which vault uses as well", async (t) => {
  const dir = newStateDir(t);
  const ledger = await startLedger(t);
  const saved = Keypair.random();
  ledger.usdc.set(saved.publicKey(), "3.0000000");
  fs.writeFileSync(path.join(dir, "testnet-wallet.json"), JSON.stringify({ secret: saved.secret() }), { mode: 0o600 });
  const { code, out, address } = await init();
  assert.equal(code, 0, out);
  assert.equal(address, saved.publicKey());
  assert.ok(!fs.existsSync(path.join(dir, "client.key")));
  assert.match(out, /3 USDC in the wallet[^]*Added 3 USDC/, "no more than there is");
  assert.deepEqual([ledger.funded, ledger.transactions], [[], []]);
  // Unlike a new one, this wallet can swap test XLM for what a deposit needs.
  ledger.usdc.set(address, "0.0000000");
  assert.match((await init({ deposit: "1" })).out, /Added 1 USDC/);

  // The other way round: the wallet that init makes is the one that vault finds.
  newStateDir(t);
  const { secret } = loadOrCreateKeyFile(clientKeyPath());
  const lines: string[] = [];
  const flags: Flags = new Map([["channels-contract", market.ledger.domain.channelsContractId]]);
  await cmdV2Vault(flags, ["status"], (line = "") => lines.push(line));
  assert.ok(lines[0].includes(Keypair.fromSecret(secret).publicKey()));
});

test("init without USDC, without a faucet, or without a directory still ends with the commands", async (t) => {
  newStateDir(t);
  const ledger = await startLedger(t);
  catchFriendbot(t, ledger.url);
  const none = await init();
  assert.equal(none.code, 0, none.out);
  assert.match(none.out, new RegExp(`https://faucet\\.circle\\.com \\(choose Stellar Testnet, address ${none.address}\\)`));
  assert.ok(printedProxyArgs(none.out));
  const asked = await init({ deposit: "5" });
  assert.equal(asked.code, 1, "there is nothing to deposit yet");
  assert.match(asked.out, /https:\/\/faucet\.circle\.com[^]*starcast proxy/);
  assert.doesNotMatch(asked.out, /Look before you repeat it/);
  assert.equal(market.ledger.getBuyer(none.address), null);

  // Money is not put down for a directory that does not answer, unless it is asked for.
  ledger.usdc.set(none.address, "5.0000000");
  market.directory.isDown = true;
  t.after(() => {
    market.directory.isDown = false;
    market.directory.chain = "stellar-testnet";
  });
  const down = await init();
  assert.equal(down.code, 0, down.out);
  assert.match(down.out, /cannot be used right now: HTTP 500[^]*Deposit: +none made/);
  market.directory.isDown = false;
  market.directory.chain = "stellar-mainnet";
  assert.match((await init()).out, /is for stellar-mainnet, not stellar-testnet[^]*Deposit: +none made/);
  assert.equal(market.ledger.getBuyer(none.address), null);
  market.directory.chain = "stellar-testnet";
  assert.match((await init({ deposit: "1.5" })).out, /Added 1\.5 USDC/);

  process.env.STARCAST_HORIZON_URL = "http://127.0.0.1:1";
  const offline = await init();
  assert.equal(offline.code, 0);
  assert.match(offline.out, /Payment: +not set up yet[^]*starcast proxy/);
  const failed = await init({ deposit: "1" });
  assert.equal(failed.code, 1, "a deposit that was asked for and not made is an error");
  assert.match(failed.out, /Look before you repeat it[^]*starcast proxy/);
});

test("init asks a person how much to deposit, and takes none for an answer", async (t) => {
  newStateDir(t);
  const ledger = await startLedger(t);
  const wallet = Keypair.random();
  ledger.usdc.set(wallet.publicKey(), "50.0000000");
  const asked: string[] = [];
  const answer = (reply: string): Ask => async (question, fallback) => {
    asked.push(`${question} ${fallback}`);
    return reply;
  };
  const passed = { wallet: wallet.secret() };
  const none = await init(passed, answer("0"));
  assert.match(asked[0], /Deposit how much USDC.* 5$/);
  assert.match(none.out, /Deposit: +none\./);
  assert.equal(market.ledger.getBuyer(wallet.publicKey()), null);

  // What is pasted here by mistake is not repeated, whole or not.
  const pasted = Keypair.random().secret();
  for (const text of [pasted, pasted.slice(0, -1), `${pasted}X`]) {
    const refused = await init(passed, answer(text));
    assert.match(refused.out, /Payment: +not set up yet: Invalid USDC amount/);
    assertNoSecret(refused.out, pasted, "the deposit question");
  }
  assert.equal(market.ledger.getBuyer(wallet.publicKey()), null);
  const two = await init(passed, answer("2"));
  assert.match(two.out, /Added 2 USDC/);
  assert.match(two.out, /--wallet is not saved\. Set STARCAST_WALLET_SECRET/);
  assert.ok(!`${none.out}${two.out}`.includes(wallet.secret()));
});

test("init on Mainnet sends nothing and prints no command that would run on Testnet", async (t) => {
  const dir = newStateDir(t);
  const ledger = await startLedger(t);
  market.directory.chain = "stellar-mainnet";
  t.after(() => {
    market.directory.chain = "stellar-testnet";
  });
  const { code, out, address } = await init({ chain: "stellar-mainnet" });
  assert.equal(code, 0, out);
  assert.deepEqual([ledger.funded, ledger.transactions, market.ledger.getBuyer(address)], [[], [], null]);
  assert.doesNotMatch(out, /starcast proxy --/);
  // A key of its own, so that the Testnet commands never pick it up.
  assert.deepEqual(fs.readdirSync(dir), ["client-mainnet.key"]);
  await assert.rejects(init({ chain: "stellar-mainnet", deposit: "1" }), /--deposit works only on stellar-testnet/);
  await assert.rejects(cmdInit(new Map([["chain", "stellar-mainnet"]]), [], () => {}), /no default directory/);
});

test("init refuses what it does not know before it makes a wallet", async (t) => {
  const dir = newStateDir(t);
  await assert.rejects(init({ budget: "5" }), /"starcast init" has no option --budget/);
  await assert.rejects(init({ deposit: "0" }), /--deposit must be above 0/);
  await assert.rejects(init({ chain: "stellar" }), /--chain must be one of/);
  await assert.rejects(cmdInit(new Map(), ["5"], () => {}), /Unexpected argument\. "starcast init" takes only options/);
  const bad = Keypair.random().secret().slice(0, -1);
  await assert.rejects(init({ wallet: bad }), (err: Error) => /not a Stellar secret key/.test(err.message) && !err.message.includes(bad));
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ---------------------------------------------------------------------------
// The account and key helpers
// ---------------------------------------------------------------------------

test("the account helper sends only what is missing, and only on Testnet", async (t) => {
  const ledger = await startLedger(t);
  const seller = Keypair.random();
  const lines: string[] = [];
  const network = createNetworkConfig({ friendbotUrl: ledger.url });
  const prepare = (change = {}) =>
    prepareTestnetAccount(seller, { network: { ...network, ...change }, log: (line) => lines.push(line), waitMs: 1 });
  assert.equal(await prepare(), 0n);
  const [tx] = ledger.transactions;
  assert.deepEqual([tx.source, tx.sequence, tx.operations.length], [seller.publicKey(), "42", 1]);
  assert.ok(seller.verify(tx.hash(), tx.signatures[0].signature.value));
  const [operation] = tx.operations;
  assert.ok(operation.type === "changeTrust" && "code" in operation.line);
  assert.deepEqual([operation.line.code, operation.line.issuer], ["USDC", USDC_ISSUER]);

  ledger.usdc.set(seller.publicKey(), "1.2500000");
  assert.equal(await prepare(), 12_500_000n);
  assert.deepEqual([ledger.funded.length, ledger.transactions.length], [1, 1]);
  await assert.rejects(prepare({ networkPassphrase: Networks.PUBLIC }), /only set up on Stellar Testnet/);
  assert.ok(!lines.join("\n").includes(seller.secret()));
});

test("a key file is private, and one that others can read is refused", (t) => {
  const dir = newStateDir(t);
  const file = path.join(dir, "deep", "er.key");
  const { secret, created } = loadOrCreateKeyFile(file);
  assert.ok(created);
  assert.deepEqual([mode(file), mode(path.dirname(file))], [0o600, 0o700]);
  assert.deepEqual(loadOrCreateKeyFile(file), { secret, created: false });
  fs.chmodSync(file, 0o640);
  assert.throws(() => readKeyFile(file), /can be read by other users; run: chmod 600/);
  fs.writeFileSync(path.join(dir, "bad.key"), "SNOTAKEY", { mode: 0o600 });
  assert.throws(() => readKeyFile(path.join(dir, "bad.key")), (err: Error) => !err.message.includes("SNOTAKEY"));
  assert.equal(readKeyFile(path.join(dir, "none.key")), null);

  // What counts is the file that is read, and not a link to it or its folder.
  const link = path.join(dir, "link.key");
  fs.symlinkSync(file, link);
  assert.throws(() => readKeyFile(link), /can be read by other users/);
  assert.throws(() => readKeyFile(dir), /is not a file/);
  const pipe = path.join(dir, "pipe.key");
  execFileSync("mkfifo", ["-m", "600", pipe]);
  assert.throws(() => readKeyFile(pipe), /is not a file/, "does not wait for somebody to write to it");
  const spaced = path.join(dir, "my key");
  fs.writeFileSync(spaced, secret, { mode: 0o644 });
  assert.throws(() => readKeyFile(spaced), (err: Error) => err.message.endsWith(`chmod 600 '${spaced}'`));
});

test("a key file that is swapped between the check and the read is not read", (t) => {
  const dir = newStateDir(t);
  const file = path.join(dir, "client.key");
  const { secret } = loadOrCreateKeyFile(file);
  const other = path.join(dir, "other.key");
  fs.writeFileSync(other, Keypair.random().secret(), { mode: 0o644 });
  const { fstatSync } = nodeFs;
  t.after(() => {
    nodeFs.fstatSync = fstatSync;
    syncBuiltinESMExports();
  });
  nodeFs.fstatSync = ((fd: number) => {
    const stat = fstatSync(fd);
    fs.renameSync(other, file);
    return stat;
  }) as typeof fstatSync;
  syncBuiltinESMExports();
  assert.equal(readKeyFile(file), secret, "the file that was checked");
  assert.ok(!fs.existsSync(other), "it was swapped in between");
});

// ---------------------------------------------------------------------------
// sell
// ---------------------------------------------------------------------------

const pricing_nusd = { input: 100, cache_read: 20, cache_write: 100, output: 400 };
const nobody = { ollama: DEAD, lmstudio: DEAD, vllm: DEAD, sglang: DEAD };

/**
 * What each server answers, and the plugin that comes of it. `packages/starcast-node/test/sell.test.ts`
 * holds the same examples and checks that the node accepts them.
 */
const BACKENDS: Record<LocalBackend, { routes: Record<string, unknown>; plugin: object; model: string }> = {
  ollama: {
    routes: {
      "/api/tags": { models: [{ name: "nomic-embed-text:latest" }, { name: "qwen3:8b" }, { name: "llama3.2:3b" }] },
      "/api/ps": { models: [] },
      "/api/show": { parameters: "stop  \"<|im_end|>\"\nnum_ctx   16384", capabilities: ["completion", "tools"] },
    },
    plugin: { plugin: "ollama", offerings: [{ service_id: "qwen3:8b", pricing_nusd, context_length: 16_384 }] },
    model: "qwen3:8b",
  },
  lmstudio: {
    routes: {
      "/v1/models": { data: [{ id: "text-embedding-nomic" }, { id: "qwen/qwen3-8b" }] },
      "/api/v0/models": { data: [{ id: "qwen/qwen3-8b", loaded_context_length: 8_192, max_context_length: 40_960 }] },
    },
    plugin: {
      plugin: "openai-compat",
      allow_local: true,
      offerings: [{ service_id: "qwen/qwen3-8b", pricing_nusd, context_length: 8_192 }],
    },
    model: "qwen/qwen3-8b",
  },
  vllm: {
    routes: { "/v1/models": { data: [{ id: "/srv/models/Qwen3 8B", max_model_len: 32_768 }] } },
    plugin: {
      plugin: "vllm",
      offerings: [{ service_id: "Qwen3-8B", upstream_model: "/srv/models/Qwen3 8B", pricing_nusd }],
    },
    model: "/srv/models/Qwen3 8B",
  },
  sglang: {
    routes: { "/v1/models": { data: [{ id: "Qwen/Qwen3-8B", max_model_len: 24_576 }] } },
    plugin: { plugin: "sglang", offerings: [{ service_id: "Qwen/Qwen3-8B", pricing_nusd }] },
    model: "Qwen/Qwen3-8B",
  },
};

const goldenConfig = (plugin: object, backend = "ollama") => {
  const { offerings: [first] } = plugin as { offerings: { service_id: string; context_length?: number }[] };
  const reported = backend === "vllm" ? 32_768 : backend === "sglang" ? 24_576 : backend === "lmstudio" ? 8_192 : null;
  return {
  directory_url: "https://directory.0ai.run",
  chain: "stellar-testnet",
  channels_contract: CHANNELS,
  deposits_contract: DEPOSITS,
  rpc_url: "https://soroban-testnet.stellar.org",
  endpoint: { mode: "tunnel" },
  policy: { max_concurrent_turns: 1, max_open_channels: 12, min_reserve_stroops: "100000" },
  onboarding: { version: 1, source: "local", backend, seller_address: null, reported_context: reported },
  plugins: [{ ...plugin, offerings: [{ ...first, aliases: [`starcast/local/${first!.service_id}`],
    supports_tools: false, context_length: first!.context_length ?? reported, max_output_tokens: 4096 }] }],
  };
};

const startBackend = async (t: TestContext, backend: LocalBackend) =>
  `${await startServer(t, (route) => BACKENDS[backend].routes[route])}/v1`;

async function sell(more: Record<string, string | boolean>, options: SellOptions = {}) {
  const lines: string[] = [];
  const code = await cmdSell(new Map(Object.entries(more)), [], (line = "") => lines.push(line), {
    probe: { baseUrls: nobody },
    hardware: async () => null,
    waitMs: 1,
    nodeProgram: null,
    ...options,
  });
  const dir = path.join(process.env.STARCAST_STATE_DIR!, "node");
  const configFile = path.join(dir, "config.json");
  const config = fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, "utf8")) : null;
  return { code, out: lines.join("\n"), config, configFile, secretFile: path.join(dir, "seller.secret") };
}

test("sell finds the model servers that answer, all at once", async (t) => {
  const names: LocalBackend[] = ["ollama", "lmstudio", "vllm", "sglang"];
  const urls = await Promise.all(names.map((name) => startBackend(t, name)));
  const baseUrls = Object.fromEntries(names.map((name, i) => [name, urls[i]]));
  const found = await detectLocalServers({ baseUrls });
  assert.deepEqual(found.map(({ backend, models }) => [backend, models[0].id]), names.map((name) => [name, BACKENDS[name].model]));
  assert.deepEqual(await detectLocalServers({ baseUrls: nobody, timeoutMs: 200 }), []);
});

for (const backend of ["ollama", "lmstudio"] as const) {
  test(`sell uses the loaded ${backend} context for discovery and refuses to advertise more`, async (t) => {
    newStateDir(t);
    const { model, routes } = BACKENDS[backend];
    const base = await startServer(t, (route) => {
      if (route === "/api/ps") return { models: [{ name: "other", context_length: 512 }, { name: model, context_length: 2048 }] };
      if (route === "/api/v0/models") return { data: [{ id: model, loaded_context_length: 2048, max_context_length: 40_960 }] };
      return routes[route];
    }) + "/v1";
    const probe = { baseUrls: { ...nobody, [backend]: base } };
    const found = await sell({ discover: true, json: true }, { probe });
    assert.equal(JSON.parse(found.out).servers[0].models[0].reported_context, 2048);
    const args = { backend, model, "base-url": base, "context-length": "4096", "max-output": "512", json: true };
    await assert.rejects(sell(args), /reported limit of 2048/);
    const draft = await sell({ ...args, "context-length": "1024" });
    const report = JSON.parse(draft.out);
    assert.equal(report.reported_context, 2048);
    assert.equal(report.offer.context_length, 1024);
    assert.equal(draft.config, null);
    assert.equal(fs.existsSync(draft.secretFile), false);
  });
}

for (const [backend, { plugin }] of Object.entries(BACKENDS)) {
  test(`sell --write-only writes the config for ${backend}, and keeps the key to itself`, async (t) => {
    const dir = newStateDir(t);
    const ledger = await startLedger(t);
    catchFriendbot(t, ledger.url);
    const base_url = await startBackend(t, backend as LocalBackend);
    const sold = await sell({ "write-only": true }, { probe: { baseUrls: { ...nobody, [backend]: base_url } } });
    assert.equal(sold.code, 0, sold.out);
    assert.deepEqual(sold.config, goldenConfig({ ...plugin, base_url }, backend));
    checkNodeConfig(sold.config);

    const secret = fs.readFileSync(sold.secretFile, "utf8").trim();
    assert.deepEqual([path.join(dir, "node"), sold.secretFile, sold.configFile].map(mode), [0o700, 0o600, 0o600]);
    assert.ok(sold.out.includes(Keypair.fromSecret(secret).publicKey()));
    assert.ok(!`${sold.out}${JSON.stringify(sold.config)}`.includes(secret));
    assert.deepEqual([ledger.funded.length, ledger.transactions.length], [1, 1]);
  });
}

test("sell takes an API with its key in the environment, and refuses to guess its price", async (t) => {
  newStateDir(t);
  await startLedger(t).then(({ url }) => catchFriendbot(t, url));
  const base = `${await startServer(t, (route) => (route === "/v1/models" ? { data: [{ id: "gpt-oss-120b" }] } : undefined))}/v1`;
  t.after(() => delete process.env.SELL_TEST_API_KEY);
  process.env.SELL_TEST_API_KEY = "upstream-key-1234567890";
  const api = { backend: "openai-compat", "base-url": base, "api-key-env": "SELL_TEST_API_KEY" };
  const sold = await sell({ ...api, "price-in": "150", "price-out": "600", "context-length": "131072", "write-only": true });
  assert.deepEqual(sold.config.plugins, [
    {
      plugin: "openai-compat",
      base_url: base,
      allow_local: true,
      api_key_env: "SELL_TEST_API_KEY",
      offerings: [
        {
          service_id: "gpt-oss-120b",
          aliases: [], supports_tools: false, max_output_tokens: 4096,
          pricing_nusd: { input: 150, cache_read: 30, cache_write: 150, output: 600 },
          context_length: 131_072,
        },
      ],
    },
  ]);
  assert.ok(!`${sold.out}${JSON.stringify(sold.config)}`.includes("upstream-key"));
  const remote = { backend: "anthropic-compat", "base-url": "https://starcast.invalid/v1", model: "m" };
  await assert.rejects(sell(remote), /Pass --price-in and --price-out/);
});

test("sell refuses what cannot work before it writes anything", async (t) => {
  const dir = newStateDir(t);
  const base = await startBackend(t, "ollama");
  const ollama = { backend: "ollama", "base-url": base };
  await assert.rejects(sell({}), /No model server answers on this machine/);
  await assert.rejects(sell({ ...ollama, model: "gpt-5" }), /does not serve the model in --model\. It has: qwen3:8b/);
  await assert.rejects(sell({ ...ollama, "price-in": "0.1" }), /whole number/);
  await assert.rejects(sell({ ...ollama, budget: "5" }), /"starcast sell" has no option --budget/);
  await assert.rejects(sell({ backend: "ollama", "base-url": "http://169.254.169.254/v1" }), /metadata or link-local/);
  await assert.rejects(sell({ ...ollama, chain: "stellar-mainnet" }), /no default for --directory/);
  await assert.rejects(sell({ ...ollama, "api-key-env": "sk-proj-abcdef" }), (err: Error) => !err.message.includes("sk-proj"));
  await assert.rejects(sell({ ...ollama, "api-key-env": "SELL_TEST_UNSET" }), /The variable named by --api-key-env is not set/);
  await assert.rejects(cmdSell(new Map(), ["ollama"], () => {}), /Unexpected argument\. "starcast sell" takes only options/);
  const dry = await sell({ ...ollama, "dry-run": true });
  assert.match(dry.out, /"service_id": "qwen3:8b"[^]*Dry run/);
  assert.deepEqual(fs.readdirSync(dir), []);

  const good = goldenConfig({ ...BACKENDS.ollama.plugin, base_url: base });
  assert.throws(() => checkNodeConfig({ ...good, seller_secret: "S" }), /must not hold a secret/);
  assert.throws(() => checkNodeConfig({ ...good, channels_contract: "CABC" }), /contract ID/);
  assert.throws(() => checkNodeConfig({ ...good, plugins: [{ ...good.plugins[0], api_key: "k" }] }), /api_key_env/);
});

test("sell checks the installed node, starts it with the seller's key alone, and says when it is listed", async (t) => {
  const dir = newStateDir(t);
  await startLedger(t).then(({ url }) => catchFriendbot(t, url));
  const seen = path.join(dir, "seen.jsonl");
  const program = path.join(dir, "node.mjs");
  fs.writeFileSync(
    program,
    `import { appendFileSync, readFileSync } from "node:fs";
     const { STARCAST_NODE_SECRET_FILE: file, STARCAST_NODE_SECRET: own, STARCAST_WALLET_SECRET: buyer } = process.env;
     const args = process.argv.slice(2);
     appendFileSync(${JSON.stringify(seen)}, JSON.stringify({ args, file, own, buyer }) + "\\n");
     import { Keypair } from ${JSON.stringify(import.meta.resolve("@stellar/stellar-sdk"))};
     const { plugins: [{ plugin, offerings }], chain, channels_contract } = JSON.parse(readFileSync(args[1], "utf8"));
     const seller = Keypair.fromSecret(readFileSync(file, "utf8").trim()).publicKey();
     if (args.includes("--check")) console.log(JSON.stringify({ version: 1, operation: "seller_check", seller, chain,
       channels_contract, plugins: [{ plugin, health: { ok: true }, offerings }] }));
     else for (const status of ["pending", "listed"]) console.log("2026-12-26T00:00:00Z " + offerings[0].service_id + " is " + status + " in the directory");`,
  );
  process.env.STARCAST_WALLET_SECRET = Keypair.random().secret();
  t.after(() => delete process.env.STARCAST_WALLET_SECRET);
  const ollama = { backend: "ollama", "base-url": await startBackend(t, "ollama") };
  const approved = { publish: true, "confirm-rights": true };
  const sold = await sell({ ...ollama, ...approved }, { nodeProgram: program });
  assert.equal(sold.code, 0, sold.out);
  const address = Keypair.fromSecret(readKeyFile(sold.secretFile)!).publicKey();
  const banner = `Seller ${address} | Chain stellar-testnet | Model qwen3:8b | E2EE active | Directory: https://directory.0ai.run | Waiting for Secret-Shopper probe...`;
  assert.ok(sold.out.includes(banner), sold.out);
  assert.match(sold.out, /is pending in the directory\n.* is listed in the directory\nListed! Buyers can now use qwen3:8b on stellar-testnet\.$/);
  const calls = fs.readFileSync(seen, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls, [
    { args: ["--config", sold.configFile, "--check", "--json"], file: sold.secretFile },
    { args: ["--config", sold.configFile, "--publish", "--confirm-rights"], file: sold.secretFile },
  ]);

  const missing = await sell(approved, { nodeProgram: null });
  assert.equal(missing.code, 1, "it was asked to start, and did not");
  assert.match(missing.out, /as it was[^]*not installed on this machine[^]*STARCAST_NODE_SECRET_FILE=.* starcast-node --config/);

  fs.writeFileSync(program, "process.exit(1);");
  const broken = await sell(approved, { nodeProgram: program });
  assert.equal(broken.code, 1);
  assert.match(broken.out, /nothing to sell/);

  // Recovery must run without an upstream or account setup. It must also fail
  // closed if the seller's existing state disappears between these two calls.
  fs.writeFileSync(program, `
    if (process.argv.includes("--check")) {
      console.log(JSON.stringify({ operation: "seller_recovery", version: 1, seller: "${address}", chain: "stellar-testnet",
        channels_contract: "${CHANNELS}", mode: "draining", open_channels: 1, pending_openings: 0 }));
    } else {
      const required = ["--publish", "--confirm-rights", "--require-state"];
      if (!required.every((flag) => process.argv.includes(flag))) process.exit(1);
    }`);
  const restored = await sell(approved, { nodeProgram: program });
  assert.equal(restored.code, 0, restored.out);
  assert.match(restored.out, /Restoring seller controls and channels/);
  assert.doesNotMatch(restored.out, /Account:|Waiting for Secret-Shopper|Listed!/);
});

test("publication requires a matching local report before Testnet account setup", async t => {
  const dir = newStateDir(t);
  const calls: string[] = [];
  const url = await startServer(t, route => { calls.push(route); return 503; });
  process.env.STARCAST_HORIZON_URL = url;
  catchFriendbot(t, url);
  const plan = { backend: "ollama", "base-url": await startBackend(t, "ollama"), publish: true, "confirm-rights": true };
  const missing = await sell(plan);
  assert.equal(missing.code, 1);
  assert.match(missing.out, /not installed on this machine/);
  assert.doesNotMatch(missing.out, /Account:|--publish/);
  const program = path.join(dir, "check.mjs");
  const { plugins: [plugin], chain, channels_contract } = JSON.parse(fs.readFileSync(missing.configFile, "utf8"));
  const [offer] = plugin.offerings;
  const report = { version: 1, operation: "seller_check", chain, channels_contract,
    seller: Keypair.fromSecret(readKeyFile(missing.secretFile)!).publicKey() };
  const healthy = { plugin: plugin.plugin, health: { ok: true }, offerings: [offer] };
  const good = { ...report, plugins: [healthy] };
  const rejected = [
    { ...good, seller: Keypair.random().publicKey() },
    { ...good, chain: "stellar-mainnet" },
    { ...good, channels_contract: DEPOSITS },
    { ...report, plugins: [{ ...healthy, health: { ok: false } }] },
    { ...report, plugins: [{ ...healthy, offerings: [], diagnostic: offer }] },
    { ...report, plugins: [{ ...healthy, offerings: [{ ...offer, service_id: "different" }] }] },
    { ...report, plugins: [{ ...healthy, offerings: [{ ...offer, max_output_tokens: 1 }] }] },
    { ...report, plugins: [{ ...healthy, offerings: [{ ...offer, pricing_nusd: { ...offer.pricing_nusd, input: 999 } }] }] },
    { ...report, plugins: [{ ...healthy, offerings: [offer, offer] }] },
  ];
  for (const reply of ["process.exit(1)", 'console.log(\'{"service_id": "misleading"}\')',
    ...rejected.map(row => `console.log(JSON.stringify(${JSON.stringify(row)}))`)]) {
    fs.writeFileSync(program, reply);
    const result = await sell(plan, { nodeProgram: program });
    assert.equal(result.code, 1);
    assert.match(result.out, /Account setup and publication were skipped/);
    assert.deepEqual(calls, []);
  }
});

test("sell puts a new config in place at once, and copies the old one first", (t) => {
  const dir = newStateDir(t);
  const file = path.join(dir, "node", "config.json");
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, "node", name), "utf8"));
  assert.equal(writeConfig(file, { n: 1 }), null);
  const backup = writeConfig(file, { n: 2 })!;
  assert.deepEqual([read("config.json"), read(path.basename(backup))], [{ n: 2 }, { n: 1 }]);
  assert.match(backup, /config\.json\.bak-\d{17}$/);
  assert.deepEqual([mode(file), mode(backup)], [0o600, 0o600]);
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), ["config.json", path.basename(backup)]);

  // Somebody else's link is not written through, and stays.
  const victim = path.join(dir, "victim");
  fs.writeFileSync(victim, "untouched");
  fs.symlinkSync(victim, `${file}.planted.tmp`);
  assert.throws(() => writeConfig(file, { n: 3 }, "planted"), /EEXIST/);
  assert.deepEqual([fs.readFileSync(victim, "utf8"), read("config.json")], ["untouched", { n: 2 }]);
  fs.rmSync(`${file}.planted.tmp`);

  // Interrupted at the last step: the old config is still under its name.
  const { renameSync } = nodeFs;
  const restore = () => {
    nodeFs.renameSync = renameSync;
    syncBuiltinESMExports();
  };
  t.after(restore);
  nodeFs.renameSync = () => {
    throw new Error("interrupted");
  };
  syncBuiltinESMExports();
  assert.throws(() => writeConfig(file, { n: 4 }), /interrupted/);
  restore();
  assert.deepEqual(read("config.json"), { n: 2 });
  assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((name) => name.endsWith(".tmp")), []);
});

test("sell prints commands that work with any path", async (t) => {
  const dir = newStateDir(t);
  await startLedger(t).then(({ url }) => catchFriendbot(t, url));
  const configPath = path.join(dir, "my node", "it's.json");
  const secretPath = path.join(dir, "my node", "$HOME.secret");
  const paths = { "config-out": configPath, "secret-out": secretPath };
  const ollama = { backend: "ollama", "base-url": await startBackend(t, "ollama") };
  const written = await sell({ ...ollama, ...paths, "write-only": true });
  const start = /^Start it with: (.+)$/m.exec(written.out)![1];
  assert.deepEqual(shellWords(start), ["starcast", "sell", "--config-out", configPath, "--secret-out", secretPath, "--publish", "--confirm-rights"]);
  const missing = await sell({ ...paths, publish: true, "confirm-rights": true }, { nodeProgram: null });
  const node = /^ {2}(STARCAST_NODE_SECRET_FILE=.+)$/m.exec(missing.out)![1];
  assert.deepEqual(shellWords(node), [`STARCAST_NODE_SECRET_FILE=${secretPath}`, "starcast-node", "--config", configPath, "--check"]);
  assert.equal(shellQuote("/plain/path-1.json"), "/plain/path-1.json");

  // In a checkout, the node is not on the PATH either.
  const checkout = path.join(dir, "my checkout");
  assert.equal(nodeCommand(checkout), "starcast-node");
  fs.mkdirSync(checkout);
  fs.writeFileSync(path.join(checkout, "package.json"), "{}");
  assert.deepEqual(shellWords(nodeCommand(checkout)), ["node", path.join(checkout, "dist", "cli.js")]);
});

test("printed commands start the program as it was started", () => {
  const PATH = ["/usr/bin", "/opt/bin/", "/repo/cli/node_modules/.bin"].join(path.delimiter);
  const cases: [string | undefined, string][] = [
    ["/opt/bin/starcast", "starcast"],
    ["/home/me/starcast", "node /home/me/starcast"],
    // npm and npx find these, but a shell does not.
    ["/repo/cli/node_modules/.bin/starcast", "node node_modules/.bin/starcast"],
    ["/repo/cli/dist/index.js", "node dist/index.js"],
    ["/repo/cli/my dist/index.js", "node 'my dist/index.js'"],
    ["/repo/cli/-x/index.js", "node /repo/cli/-x/index.js"],
    ["/repo/other/index.js", "node /repo/other/index.js"],
    ["/usr/bin/index.js", "node /usr/bin/index.js"],
    [undefined, "starcast"],
  ];
  for (const [script, command] of cases) {
    // An argument that is undefined would stand for this process.
    assert.equal(programCommand(script ?? "", "/repo/cli", PATH), command);
  }
  assert.equal(programCommand("/repo/cli/starcast", "/repo/cli", ""), "node starcast");
});

test("sell keeps Mainnet apart: its own key, and never by accident", async (t) => {
  const dir = newStateDir(t);
  const ledger = await startLedger(t);
  catchFriendbot(t, ledger.url);
  const keys = () => fs.readdirSync(path.join(dir, "node")).filter((name) => name.endsWith(".secret")).sort();
  const ollama = { backend: "ollama", "base-url": await startBackend(t, "ollama") };
  const testnet = await sell({ ...ollama, "write-only": true });
  assert.match(testnet.out, /^Start it with: starcast sell --publish --confirm-rights$/m);
  const testnetKey = readKeyFile(testnet.secretFile);
  assert.deepEqual(keys(), ["seller.secret"]);

  // The chain alone does not turn a Testnet config into one for Mainnet.
  const mainnet = { chain: "stellar-mainnet", "write-only": true };
  await assert.rejects(sell(mainnet), /--chain stellar-mainnet has no default for --directory|No model server/);
  const network = {
    directory: "https://directory.example.com",
    "channels-contract": CHANNELS,
    "deposits-contract": DEPOSITS,
    "rpc-url": "https://rpc.example.com",
  };
  const made = await sell({ ...ollama, ...mainnet, ...network });
  assert.equal(made.code, 0, made.out);
  assert.match(made.out, /^Start it with: starcast sell --chain stellar-mainnet --publish --confirm-rights$/m);
  assert.match(made.out, /Mainnet has a key of its own now\..*--secret-out .*seller\.secret$/m);
  assert.deepEqual(keys(), ["seller-mainnet.secret", "seller.secret"]);
  const mainnetKey = readKeyFile(path.join(dir, "node", "seller-mainnet.secret"))!;
  assert.notEqual(mainnetKey, testnetKey);
  assert.equal(readKeyFile(testnet.secretFile), testnetKey);
  assert.ok(made.out.includes(Keypair.fromSecret(mainnetKey).publicKey()));

  const refusal = /is for stellar-mainnet, where payments are real\..*Pass --chain stellar-mainnet to use it/;
  await assert.rejects(sell({ "write-only": true }), refusal);
  await assert.rejects(sell({}, { nodeProgram: null }), refusal);
  const questions: string[] = [];
  const answer = (reply?: string): Ask => async (question, fallback) => {
    questions.push(question);
    return reply ?? fallback;
  };
  for (const reply of [undefined, "no", "n", "yesterday"]) {
    await assert.rejects(sell({ "write-only": true }, { ask: answer(reply) }), refusal);
  }
  await assert.rejects(sell({ "write-only": true, "non-interactive": true }, { ask: answer("yes") }), refusal);
  assert.equal(questions.length, 4);
  const confirmed = await sell({ "write-only": true }, { ask: answer("yes") });
  assert.match(confirmed.out, /as it was/);
  const named = await sell(mainnet);
  assert.match(named.out, /key from .*seller-mainnet\.secret\)[^]*as it was/);
  assert.deepEqual(named.config, made.config);
  assert.equal(ledger.funded.length, 1, "nothing is sent on Mainnet");

  // Back to Testnet, with the key from before.
  const back = await sell({ chain: "stellar-testnet", "write-only": true }, { probe: { baseUrls: { ...nobody, ollama: ollama["base-url"] } } });
  assert.equal(back.config.chain, "stellar-testnet");
  assert.match(back.out, /key from .*seller\.secret\)[^]*the old one is now/);
  assert.match((await sell({ chain: "stellar-testnet", "write-only": true })).out, /as it was/);
});

test("sell reads the GPU's name where there is one", async () => {
  const machine = { platform: "linux", cpuModel: "", memoryBytes: 16 * 2 ** 30 };
  assert.deepEqual(await detectHardware({ ...machine, run: async () => "NVIDIA L4, 23034\n" }), { gpu: "NVIDIA L4", vram_gb: 22 });
  assert.equal(await detectHardware({ ...machine, run: () => Promise.reject(new Error("ENOENT")) }), null);
  const apple = { ...machine, platform: "darwin", cpuModel: "Apple M1", run: () => Promise.reject(new Error("ENOENT")) };
  assert.deepEqual(await detectHardware(apple), { gpu: "Apple M1", vram_gb: 16 });
});

// ---------------------------------------------------------------------------
// The command line
// ---------------------------------------------------------------------------

test("the command line: init, the proxy command it prints, and sell", async (t) => {
  const dir = newStateDir(t);
  const ledger = await startLedger(t);
  const base = await startBackend(t, "vllm");
  const env: NodeJS.ProcessEnv = { ...process.env, STARCAST_FRIENDBOT_URL: ledger.url };
  // Nothing listens on port 1, so no contract is reached. The rest of the setup works.
  const rpc = ["--rpc-url", "https://127.0.0.1:1"];
  const made = await run(env, "init", "--non-interactive", "--directory", market.directory.url, ...rpc);
  assert.equal(made.code, 0, made.text);
  const secret = readKeyFile(path.join(dir, "client.key"))!;
  const address = Keypair.fromSecret(secret).publicKey();
  assert.ok(made.text.includes(address) && !made.text.includes(secret));
  const args = printedProxyArgs(made.text);
  assert.ok(args.includes(CHANNELS) && args.includes(DEPOSITS));
  const start = /^ {2}(.+ proxy .+)$/m.exec(made.text)![1];
  assert.deepEqual(shellWords(start).slice(0, 3), ["node", ENTRY, "proxy"], "there is no starcast on the PATH");
  assert.doesNotMatch(made.text, /npx|starcast proxy/);

  // As npm installs it.
  const bin = path.join(dir, "bin");
  fs.mkdirSync(bin);
  fs.symlinkSync(ENTRY, path.join(bin, "starcast"));
  const installed = { ...env, PATH: `${bin}${path.delimiter}${env.PATH}` };
  const linked = await runProgram(installed, process.execPath, [path.join(bin, "starcast"), "init", "--non-interactive", "--directory", market.directory.url, ...rpc]);
  assert.match(linked.text, /^ {2}starcast proxy /m);

  const [proxy, status, sold, sellHelp, help, stray] = await Promise.all([
    // As a shell takes it, and nothing added.
    runProgram(env, "sh", ["-c", start]),
    run(env, "vault", "status", "--channels-contract", CHANNELS, ...rpc),
    run(env, "sell", "--write-only", "--non-interactive", "--backend", "vllm", "--base-url", base),
    run(env, "sell", "--help"),
    run(env, "--help"),
    // Takes no value, so what follows is not swallowed.
    run(env, "init", "--non-interactive", "5"),
  ]);
  assert.equal(proxy.code, 1);
  assert.match(proxy.text, /ledger|RPC|fetch|connect/i, "it got as far as the network");
  assert.doesNotMatch(proxy.text, /no option|must be|Pass --|no wallet/);
  assert.ok(status.text.includes(address), "vault uses the wallet that init made");
  assert.equal(sold.code, 0, sold.text);
  assert.ok(sold.text.includes(`Start it with: node ${ENTRY} sell --publish --confirm-rights\n`), sold.text);
  const sellerSecret = readKeyFile(path.join(dir, "node", "seller.secret"))!;
  assert.ok(!sold.text.includes(sellerSecret));
  assert.match(sellHelp.text, /Usage: starcast sell/);
  for (const word of ["starcast init", "starcast sell", "--non-interactive", "proxy"]) assert.ok(help.text.includes(word), word);
  assert.match(stray.text, /Unexpected argument\. "starcast init" takes only options/);
});

test("secret keys are taken out of any text, and nothing else is", () => {
  const secret = Keypair.random().secret();
  const address = Keypair.random().publicKey();
  for (const [before, after] of [["", ""], ["'", "'"], ["--key=", "."], ["https://", "/v1"], ["KEY_", "_"], ["\u001b[31m", "\u001b[0m"]]) {
    assert.equal(redactSecrets(`${before}${secret}${after} ${address}`), `${before}S…${after} ${address}`);
    assert.equal(redactSecrets(`${before}${secret.toLowerCase()}${after}`), `${before}S…${after}`);
  }
  assert.equal(redactSecrets(`${secret} ${secret}`), "S… S…");
  // Pasted twice, or with letters and digits around it, which an address next to it survives.
  const other = Keypair.random().secret();
  for (const key of [secret, secret.toLowerCase()]) {
    assert.equal(redactSecrets(`'${key}${key}'`), "'S…'");
    for (const [before, after] of [["", "X"], ["", "9"], ["pass", ""], ["0", "0"], ["keys", "SS"], [address, ""], ["", address], ["x", `${other}y`]]) {
      const shown = redactSecrets(`${before}${key}${after}`);
      assert.equal(shown, `${before}S…${after.replace(other, "S…")}`);
    }
  }
  for (const kept of [address, CHANNELS, "ab".repeat(32), "s".repeat(57), "stellar-testnet"]) assert.equal(redactSecrets(kept), kept);
});

test("no command repeats a secret key that was pasted in the wrong place", async (t) => {
  const dir = newStateDir(t);
  const base = await startBackend(t, "ollama");
  // Nothing listens there, so none of this can reach a real service.
  const env = { ...process.env, STARCAST_HORIZON_URL: "http://127.0.0.1:1", STARCAST_FRIENDBOT_URL: "http://127.0.0.1:1" };
  const secret = Keypair.random().secret();
  const keyFile = path.join(dir, "some.key");
  fs.writeFileSync(keyFile, secret, { mode: 0o600 });
  const api = ["--backend", "ollama", "--base-url", base, "--non-interactive"];
  const wallet = ["--wallet", Keypair.random().secret()];
  const cases = (key: string): [string[], RegExp][] => [
    [["init", key], /Unexpected argument\. "starcast init" takes only options/],
    [["init", "--deposit", key], /Invalid USDC amount/],
    [["init", `--${key}`, "x"], /has no such option/],
    [["init", `--${key}`], /Missing value for an option/],
    [["init", "--chain", key], /--chain must be one of/],
    [["init", "--directory", key], /--directory is not a valid URL/],
    [["init", "--channels-contract", key], /Invalid starcast-channels contract ID/],
    [["init", "--deposits-contract", key], /Invalid starcast-deposits contract ID/],
    [["init", "--rpc-url", key], /--rpc-url is not a valid URL/],
    [["init", "--token-contract", key], /--token-contract must be a contract ID/],
    [["sell", key], /Unexpected argument\. "starcast sell" takes only options/],
    [["sell", ...api, "--api-key-env", key], /The variable named by --api-key-env is not set/],
    [["sell", ...api, `--api-key-env=${key}`], /The variable named by --api-key-env is not set/],
    [["sell", ...api, "--model", key], /does not serve the model in --model/],
    [["sell", ...api, "--price-in", key], /--price-in must be a whole number/],
    [["sell", "--backend", key], /--backend must be one of/],
    [["sell", "--config-out", keyFile], /is not a JSON file/],
    [["vault", "deposit", key], /Invalid USDC amount/],
    [["vault", "deposit", "5", key], /Unexpected argument/],
    [["vault", key], /Unknown vault command/],
    [["vault", key, "5"], /takes no amount/],
    [["vault", "status", key], /takes no amount/],
    [["vault", "status", ...wallet, "--rpc-url", key], /Error: --rpc-url is not a valid URL/],
    [["vault", "status", ...wallet, "--token-contract", key], /Error: --token-contract must be a contract ID/],
    [["proxy", key], /Unexpected argument\. "starcast proxy" takes only options/],
    [["proxy", "--port", key], /--port/],
    [["proxy", "--directory", "http://127.0.0.1:1", "--reserve-usdc", key], /Invalid USDC amount/],
    [[key], /Unknown command\. Run "starcast --help"/],
    [[key, "--require-e2ee"], /has no option --require-e2ee/],
    [["v2-vault", key], /Unknown vault command/],
    [["v2-proxy", key], /Unexpected argument\. "starcast proxy" takes only options/],
    [["proxy", "--provider", key], /"starcast proxy" has no option --provider/],
    [["v1-vault", "topup", key], /Unknown command\. .* tag v1-final/],
  ];
  // Without its last character it is no key that a filter could find, but still most of one. That is
  // for the messages themselves, so each kind of them once.
  const once = new Map(cases(secret.slice(0, -1)).map((entry) => [String(entry[1]), entry]));
  // This server does not list its models, so any name would do.
  const unlisted = ["--backend", "openai-compat", "--base-url", DEAD, "--price-in", "1", "--price-out", "1", "--dry-run"];
  const published = [secret, `${secret}${secret}`, `x${secret}`].map((key): [string[], RegExp] => [
    ["sell", ...unlisted, "--model", key],
    /--model holds a secret key/,
  ]);
  const next = [...cases(secret), ...once.values(), ...published].entries();
  const work = async () => {
    for (const [, [args, message]] of next) {
      const what = args.join(" ").replaceAll(secret.slice(0, -1), "S…");
      const { code, text } = await run(env, ...args);
      assertNoSecret(text, secret, what);
      assert.match(text, message, what);
      assert.equal(code, 1, what);
    }
  };
  // Not more at once: other tests that run next to this one measure time.
  await Promise.all([work(), work()]);
  assert.deepEqual(fs.readdirSync(dir), ["some.key"], "and nothing is written");

  // Where the system makes the message, the key is taken out of it.
  for (const name of [secret, `${secret}${secret}`]) {
    fs.writeFileSync(path.join(dir, name), "");
    const system = await run(env, "sell", ...api, "--write-only", "--secret-out", path.join(dir, name, "x"));
    assert.match(system.text, /S…/);
    assertNoSecret(system.text, secret, "a system error");
  }
});

test("the Sell page can redirect discovery, plans and local checks without capturing diagnostics", async (t) => {
  const dir = newStateDir(t);
  // Supply the default Ollama discovery endpoint without probing anything on the host.
  const preload = path.join(dir, "discovery.mjs");
  fs.writeFileSync(preload, `
    const routes = ${JSON.stringify(BACKENDS.ollama.routes)};
    globalThis.fetch = async input => {
      const url = new URL(input);
      const reply = url.origin === "http://127.0.0.1:11434" && routes[url.pathname];
      return reply ? Response.json(reply) : new Response(null, { status: 404 });
    };
  `);
  const env = { HOME: dir, PATH: dir, STARCAST_STATE_DIR: dir, NODE_OPTIONS: "--import=" + pathToFileURL(preload).href };
  const discovery = await run(env, "sell", "--discover", "--json");
  assert.equal(discovery.code, 0);
  assert.equal(JSON.parse(discovery.stdout).servers[0].models[0].service_id, "qwen3:8b");
  assert.doesNotMatch(discovery.stderr, /seller_discovery/);

  const draft = [
    "sell", "--chain", "stellar-testnet", "--source", "local", "--backend", "ollama", "--model", "qwen3:8b",
    "--context-length", "4096", "--max-output", "512", "--concurrency", "1", "--max-channels", "12",
    "--min-reserve", "100000", "--price-in", "80", "--price-out", "240", "--cache-read", "16", "--cache-write", "80",
  ];
  const plan = await run(env, ...draft, "--dry-run", "--json");
  assert.equal(plan.code, 0);
  const report = JSON.parse(plan.stdout);
  assert.equal(report.kind, "seller_plan");
  assert.equal(report.offer.service_id, "qwen3:8b");
  assert.deepEqual(report.tests, []);
  assert.doesNotMatch(plan.stderr, /seller_plan/);

  // The node can return a useful report with a failing exit status. Only its stdout belongs in the file.
  fs.writeFileSync(path.join(dir, "starcast-node"), `
    if (!["sell", "--test-local", "--json", "--confirm-rights"].every(arg => process.argv.includes(arg))) process.exit(2);
    const report = ${JSON.stringify(report)};
    const passed = !process.argv.includes("--tools");
    report.offer.supports_tools = !passed;
    report.tests.push({
      service_id: "qwen3:8b", source: "local_test", passed, checked_at: new Date().toISOString(),
      encrypted: passed, streaming: passed, meter: passed, repository: passed, repeated: passed, cancelled: passed,
      tools: passed ? "not_requested" : "failed", measured_requests: passed ? 3 : 0,
      output_tokens_per_second: null, simulated_stroops: "0"
    });
    console.error("local check diagnostic");
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = passed ? 0 : 1;
  `);
  for (const tools of [false, true]) {
    const checked = await run(env, ...draft, ...(tools ? ["--tools"] : []), "--test-local", "--confirm-rights", "--json");
    assert.equal(checked.code, tools ? 1 : 0);
    const data = JSON.parse(checked.stdout);
    assert.equal(data.kind, "seller_plan");
    assert.equal(data.tests[0].passed, !tools);
    assert.equal(data.offer.supports_tools, tools);
    assert.match(checked.stderr, /local check diagnostic/);
    assert.doesNotMatch(checked.stderr, /seller_plan/);
  }
  const rejected = await run(env, ...draft, "--test-local", "--json");
  assert.equal(rejected.code, 1);
  assert.equal(rejected.stdout, "");
  assert.match(rejected.stderr, /--confirm-rights/);
  assert.equal(fs.existsSync(path.join(dir, "node")), false);
});

test("seller discovery and a matching advanced plan are sanitized previews and require explicit release", async (t) => {
  const dir = newStateDir(t);
  const base = await startBackend(t, "ollama");
  const probe = { baseUrls: { ...nobody, ollama: base } };
  const inventory = await sell({ discover: true, json: true }, { probe });
  assert.equal(JSON.parse(inventory.out).servers[0].models[0].service_id, "qwen3:8b");
  const plan = await sell({
    backend: "ollama", source: "local", model: "qwen3:8b", "price-in": "80", "price-out": "240",
    "cache-read": "16", "cache-write": "80", "long-threshold": "2048", "long-in": "160",
    "long-out": "480", "long-read": "32", "long-write": "160", "context-length": "4096", "max-output": "512",
    concurrency: "2", "max-channels": "8", "min-reserve": "120000", tools: true, json: true,
  }, { probe });
  const data = JSON.parse(plan.out);
  assert.equal(data.kind, "seller_plan");
  assert.deepEqual(data.policy, { max_open_channels: 8, max_concurrent_turns: 2, min_reserve_stroops: "120000" });
  assert.equal(data.offer.max_output_tokens, 512);
  assert.equal(data.offer.pricing_nusd.long_context.output, 480);
  assert.equal(data.offer.supports_tools, true);
  assert.deepEqual([data.published, data.paid_probe, data.tests.length], [false, false, 0]);
  assert.doesNotMatch(plan.out, /base_url|127\.0\.0\.1|secret|api_key|data_dir/);
  await assert.rejects(sell({ publish: true }), /--confirm-rights/);
  await assert.rejects(sell({ "test-local": true }), /--confirm-rights/);
  await assert.rejects(sell({ publish: true, "confirm-rights": true, "dry-run": true }), /one seller operation/);
  await assert.rejects(sell({ backend: "ollama", "long-in": "10" }, { probe }), /threshold/);
  await assert.rejects(sell({ backend: "ollama", "seller-address": "wrong" }, { probe }), /settlement address/);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("seller readiness checks fee balance, account binding and trustline authorization independently from buyer setup", async (t) => {
  newStateDir(t);
  const seller = Keypair.random();
  const line = { asset_code: "USDC", asset_issuer: USDC_ISSUER, balance: "0.0000000", is_authorized: true };
  const native = { asset_type: "native", balance: "0.0000000" };
  const body = { account_id: seller.publicKey(), sequence: "1", balances: [native, line] };
  process.env.STARCAST_HORIZON_URL = await startServer(t, () => body);
  const check = (publishing: boolean) => prepareTestnetAccount(seller, {
    network: createNetworkConfig(), log: () => {}, seller: publishing,
  });
  assert.equal(await check(false), 0n);
  await assert.rejects(check(true), /needs XLM/);
  native.balance = "100.0";
  line.is_authorized = false;
  await assert.rejects(check(true), /not authorized/);
  line.is_authorized = true;
  assert.equal(await check(true), 0n);
  body.account_id = Keypair.random().publicKey();
  await assert.rejects(check(true), /another settlement account/);
});
