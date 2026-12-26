/** `starcast init` and `starcast sell`, against copies of everything they talk to. */

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { type TestContext, after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { createNetworkConfig } from "../config.js";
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
  const line = /^ {2}starcast (v2-proxy .+)$/m.exec(out)?.[1];
  assert.ok(line, out);
  return line.split(" ");
}

function run(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ code: number; text: string }> {
  return new Promise((resolve) => {
    execFile(process.execPath, [ENTRY, ...args], { env: { ...env, NO_COLOR: "1" } }, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
    );
  });
}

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
  assert.deepEqual(args.slice(0, 6), ["v2-proxy", "--directory", market.directory.url, "--require-e2ee", "--port", "8787"]);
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

test("init goes on with the wallet of earlier commands, which v2-vault uses as well", async (t) => {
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

  // The other way round: the wallet that init makes is the one that v2-vault finds.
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
  assert.match(asked.out, /https:\/\/faucet\.circle\.com[^]*starcast v2-proxy/);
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
  assert.match(offline.out, /Payment: +not set up yet[^]*starcast v2-proxy/);
  const failed = await init({ deposit: "1" });
  assert.equal(failed.code, 1, "a deposit that was asked for and not made is an error");
  assert.match(failed.out, /Look before you repeat it[^]*starcast v2-proxy/);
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
  assert.doesNotMatch(out, /starcast v2-proxy --/);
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
  await assert.rejects(cmdInit(new Map(), ["5"], () => {}), /Unexpected "5"/);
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

const goldenConfig = (plugin: object) => ({
  directory_url: "https://directory.0ai.run",
  chain: "stellar-testnet",
  channels_contract: CHANNELS,
  deposits_contract: DEPOSITS,
  rpc_url: "https://soroban-testnet.stellar.org",
  endpoint: { mode: "tunnel" },
  plugins: [plugin],
});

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

for (const [backend, { plugin }] of Object.entries(BACKENDS)) {
  test(`sell --write-only writes the config for ${backend}, and keeps the key to itself`, async (t) => {
    const dir = newStateDir(t);
    const ledger = await startLedger(t);
    catchFriendbot(t, ledger.url);
    const base_url = await startBackend(t, backend as LocalBackend);
    const sold = await sell({ "write-only": true }, { probe: { baseUrls: { ...nobody, [backend]: base_url } } });
    assert.equal(sold.code, 0, sold.out);
    assert.deepEqual(sold.config, goldenConfig({ ...plugin, base_url }));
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
  await assert.rejects(sell({ ...ollama, model: "gpt-5" }), /does not serve gpt-5/);
  await assert.rejects(sell({ ...ollama, "price-in": "0.1" }), /whole number/);
  await assert.rejects(sell({ ...ollama, budget: "5" }), /"starcast sell" has no option --budget/);
  await assert.rejects(sell({ backend: "ollama", "base-url": "http://169.254.169.254/v1" }), /metadata or link-local/);
  await assert.rejects(sell({ ...ollama, chain: "stellar-mainnet" }), /no default for --directory/);
  await assert.rejects(sell({ ...ollama, "api-key-env": "sk-proj-abcdef" }), (err: Error) => !err.message.includes("sk-proj"));
  await assert.rejects(cmdSell(new Map(), ["ollama"], () => {}), /Unexpected "ollama"/);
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
     const { offerings } = JSON.parse(readFileSync(args[1], "utf8")).plugins[0];
     if (args.includes("--check")) console.log(JSON.stringify({ offerings }, null, 2));
     else for (const status of ["pending", "listed"]) console.log("2026-12-26T00:00:00Z " + offerings[0].service_id + " is " + status + " in the directory");`,
  );
  process.env.STARCAST_WALLET_SECRET = Keypair.random().secret();
  t.after(() => delete process.env.STARCAST_WALLET_SECRET);
  const ollama = { backend: "ollama", "base-url": await startBackend(t, "ollama") };
  const sold = await sell(ollama, { nodeProgram: program });
  assert.equal(sold.code, 0, sold.out);
  const address = Keypair.fromSecret(readKeyFile(sold.secretFile)!).publicKey();
  const banner = `Seller ${address} | Model qwen3:8b | E2EE active | Directory: https://directory.0ai.run | Waiting for Secret-Shopper probe...`;
  assert.ok(sold.out.includes(banner), sold.out);
  assert.match(sold.out, /is pending in the directory\n.* is listed in the directory\nListed! Buyers can now use qwen3:8b\.$/);
  const calls = fs.readFileSync(seen, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(calls, [
    { args: ["--config", sold.configFile, "--check"], file: sold.secretFile },
    { args: ["--config", sold.configFile], file: sold.secretFile },
  ]);

  const missing = await sell({}, { nodeProgram: null });
  assert.equal(missing.code, 1, "it was asked to start, and did not");
  assert.match(missing.out, /as it was[^]*not installed on this machine[^]*STARCAST_NODE_SECRET_FILE=.* starcast-node --config/);

  fs.writeFileSync(program, "process.exit(1);");
  const broken = await sell({}, { nodeProgram: program });
  assert.equal(broken.code, 1);
  assert.match(broken.out, /nothing to sell/);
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
  const env = { ...process.env, STARCAST_FRIENDBOT_URL: ledger.url };
  // Nothing listens on port 1, so no contract is reached. The rest of the setup works.
  const rpc = ["--rpc-url", "https://127.0.0.1:1"];
  const made = await run(env, "init", "--non-interactive", "--directory", market.directory.url, ...rpc);
  assert.equal(made.code, 0, made.text);
  const secret = readKeyFile(path.join(dir, "client.key"))!;
  const address = Keypair.fromSecret(secret).publicKey();
  assert.ok(made.text.includes(address) && !made.text.includes(secret));
  const args = printedProxyArgs(made.text);
  assert.ok(args.includes(CHANNELS) && args.includes(DEPOSITS));

  const [proxy, status, sold, sellHelp, help, stray] = await Promise.all([
    run(env, ...args),
    run(env, "v2-vault", "status", "--channels-contract", CHANNELS, ...rpc),
    run(env, "sell", "--write-only", "--non-interactive", "--backend", "vllm", "--base-url", base),
    run(env, "sell", "--help"),
    run(env, "--help"),
    // Takes no value, so what follows is not swallowed.
    run(env, "init", "--non-interactive", "5"),
  ]);
  assert.equal(proxy.code, 1);
  assert.match(proxy.text, /ledger|RPC|fetch|connect/i, "it got as far as the network");
  assert.doesNotMatch(proxy.text, /no option|must be|Pass --|no wallet/);
  assert.ok(status.text.includes(address), "v2-vault uses the wallet that init made");
  assert.equal(sold.code, 0, sold.text);
  const sellerSecret = readKeyFile(path.join(dir, "node", "seller.secret"))!;
  assert.ok(!sold.text.includes(sellerSecret));
  assert.match(sellHelp.text, /Usage: starcast sell/);
  for (const word of ["starcast init", "starcast sell", "--non-interactive", "v2-proxy"]) assert.ok(help.text.includes(word), word);
  assert.match(stray.text, /Unexpected "5"/);
});
