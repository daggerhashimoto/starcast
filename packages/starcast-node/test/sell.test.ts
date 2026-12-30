/** `starcast-node sell` against copies of the servers it talks to: model servers, Horizon and Friendbot. */

import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import nodeFs, {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { type IncomingMessage, createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DirectoryServer } from "@starcast/directory";
import { redactSecrets } from "@starcast/protocol";
import { Keypair, Networks, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";
import { StarcastNode, type StarcastNodeOptions, readNodeConfig } from "../src/index.js";
import { manage } from "../src/manage.js";
import {
  type Ask,
  type Machine,
  type SellOptions,
  checkPlugins,
  detectHardware,
  detectLocalServers,
  loadOrCreateSellerKey,
  prepareTestnetAccount,
  runSell,
  writeConfig,
} from "../src/sell.js";
import { waitFor } from "./support.js";

const USDC_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const CHANNELS = "CDOZEQTPNEVHP4STVYXHUEN7K2WRNS7UQFJ6I2OIVYR4P7DCKDGRLX4S";
const DEPOSITS = "CBLJACTFZRF45MKTIQADFEMRZZS33RSIHTQCBHLJOPKU467DNNC55ZZO";
const DEAD = "http://127.0.0.1:1/v1";

// Nothing here may touch the real ~/.starcast of whoever runs the tests.
const home = mkdtempSync(join(tmpdir(), "starcast-sell-home-"));
const realHome = process.env.HOME;
process.env.HOME = home;
after(() => {
  process.env.HOME = realHome;
  rmSync(home, { recursive: true, force: true });
});

function tempDir(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "starcast-sell-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

type Handler = (path: string, body: string, request: IncomingMessage) => unknown;

/** Answers with the JSON that `handler` returns, 404 for undefined, or the status of a `[status]`. */
async function startServer(t: TestContext, handler: Handler): Promise<string> {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const reply = await handler(request.url!, body, request);
    const [status, json] = Array.isArray(reply) ? [reply[0] as number, {}] : [reply === undefined ? 404 : 200, reply];
    if (request.url === "/v1/chat/completions" && reply === undefined) {
      const text = body.includes("fee(14)") ? "28" : "ORBIT";
      const chunks = [{ choices: [{ delta: { content: text }, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 1 } }];
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(chunks.map((item) => `data: ${JSON.stringify(item)}\n\n`).join("") + "data: [DONE]\n\n");
      return;
    }
    response.writeHead(status, { "content-type": "application/json" });
    response.end(typeof json === "string" ? json : JSON.stringify(json ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const ollama: Handler = (path) =>
  ({
    "/api/tags": { models: [{ name: "nomic-embed-text:latest" }, { name: "qwen3:8b" }, { name: "llama3.2:3b" }] },
    "/api/ps": { models: [] },
    "/api/show": { parameters: "stop  \"<|im_end|>\"\nnum_ctx   16384", capabilities: ["completion", "tools"] },
    "/api/version": { version: "0.15.0" },
    "/v1/models": { data: [{ id: "qwen3:8b" }, { id: "llama3.2:3b" }] },
  })[path];
const lmstudio: Handler = (path) =>
  ({
    "/v1/models": { data: [{ id: "text-embedding-nomic" }, { id: "qwen/qwen3-8b" }] },
    "/api/v0/models": { data: [{ id: "qwen/qwen3-8b", loaded_context_length: 8_192, max_context_length: 40_960 }] },
  })[path];
const vllm: Handler = (path) =>
  ({ "/health": {}, "/v1/models": { data: [{ id: "/srv/models/Qwen3 8B", max_model_len: 32_768 }] } })[path];
const sglang: Handler = (path) =>
  ({ "/health": {}, "/v1/models": { data: [{ id: "Qwen/Qwen3-8B", max_model_len: 24_576 }] } })[path];
const api: Handler = (path) => ({ "/v1/models": { data: [{ id: "gpt-oss-120b" }] } })[path];

/** Horizon and Friendbot, for one ledger. */
async function startLedger(t: TestContext) {
  const accounts = new Map<string, { trusts: boolean }>();
  const calls: string[] = [];
  const transactions: Transaction[] = [];
  const url = await startServer(t, (path, body) => {
    calls.push(path);
    const funded = /^\/\?addr=(G\w+)$/.exec(path)?.[1];
    if (funded) {
      accounts.set(funded, { trusts: false });
      return {};
    }
    if (path === "/transactions") {
      const tx = TransactionBuilder.fromXDR(new URLSearchParams(body).get("tx")!, Networks.TESTNET) as Transaction;
      transactions.push(tx);
      accounts.get(tx.source)!.trusts = true;
      return {};
    }
    const account = accounts.get(path.replace("/accounts/", ""));
    if (!account) return undefined;
    const usdc = { balance: "0.0000000", asset_code: "USDC", asset_issuer: USDC_ISSUER };
    return {
      sequence: "41",
      balances: [...(account.trusts ? [usdc] : []), { balance: "10000.0000000", asset_type: "native" }],
    };
  });
  return { url, accounts, calls, transactions };
}

const nobody = { ollama: DEAD, lmstudio: DEAD, vllm: DEAD, sglang: DEAD };

async function sell(t: TestContext, args: string[], change: Partial<SellOptions> = {}, dir = tempDir(t)) {
  const ledger = await startLedger(t);
  const lines: string[] = [];
  const served: StarcastNodeOptions[] = [];
  const paths = { config: join(dir, "node", "config.json"), secret: join(dir, "node", "seller.secret") };
  const code = await runSell(["--config-out", paths.config, "--secret-out", paths.secret, ...args], {
    env: { STARCAST_HORIZON_URL: ledger.url, STARCAST_FRIENDBOT_URL: ledger.url },
    log: (line) => lines.push(line),
    serve: async (options) => void served.push(options),
    probe: { baseUrls: nobody },
    hardware: async () => null,
    waitMs: 1,
    ...change,
  });
  const config = existsSync(paths.config) ? JSON.parse(readFileSync(paths.config, "utf8")) : null;
  return { code, out: lines.join("\n"), config, served, ledger, paths, dir };
}

/** `cli/src/v2_tests/init_sell.test.ts` holds the same example, so both commands write the same file. */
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
const pricing_nusd = { input: 100, cache_read: 20, cache_write: 100, output: 400 };

test("finds every model server that answers, and waits for none that does not", async (t) => {
  const stalled = await startServer(t, () => new Promise((resolve) => setTimeout(resolve, 5_000).unref()));
  const [a, b, c, website] = await Promise.all([
    startServer(t, ollama),
    startServer(t, lmstudio),
    startServer(t, sglang),
    startServer(t, () => "<html>Not a model server</html>"),
  ]);
  const found = await detectLocalServers({
    baseUrls: { ollama: `${a}/v1`, lmstudio: `${b}/v1`, vllm: `${website}/v1`, sglang: `${c}/v1` },
  });
  assert.deepEqual(
    found.map(({ backend, models }) => [backend, models.map(({ id }) => id)]),
    [
      ["ollama", ["qwen3:8b", "llama3.2:3b"]],
      ["lmstudio", ["qwen/qwen3-8b"]],
      ["sglang", ["Qwen/Qwen3-8B"]],
    ],
  );
  const start = Date.now();
  const none = await detectLocalServers({ timeoutMs: 100, baseUrls: { ...nobody, vllm: `${stalled}/v1` } });
  assert.deepEqual(none, []);
  assert.ok(Date.now() - start < 2_000);
});

const cases = {
  ollama: {
    handler: ollama,
    plugin: { plugin: "ollama", offerings: [{ service_id: "qwen3:8b", pricing_nusd, context_length: 16_384 }] },
    context: 16_384,
  },
  lmstudio: {
    handler: lmstudio,
    plugin: {
      plugin: "openai-compat",
      allow_local: true,
      offerings: [{ service_id: "qwen/qwen3-8b", pricing_nusd, context_length: 8_192 }],
    },
    context: 8_192,
  },
  vllm: {
    handler: vllm,
    // The plugin reads the context length itself. A path is not shown to buyers.
    plugin: {
      plugin: "vllm",
      offerings: [{ service_id: "Qwen3-8B", upstream_model: "/srv/models/Qwen3 8B", pricing_nusd }],
    },
    context: 32_768,
  },
  sglang: {
    handler: sglang,
    plugin: { plugin: "sglang", offerings: [{ service_id: "Qwen/Qwen3-8B", pricing_nusd }] },
    context: 24_576,
  },
};

for (const backend of ["ollama", "lmstudio"] as const) {
  test(`${backend}: loaded context bounds drafts, qualification and the returning seller`, async (t) => {
    const { handler, plugin } = cases[backend];
    const model = plugin.offerings[0]!.service_id;
    let loaded = 2048, inference = 0;
    const base = await startServer(t, (path, body, request) => {
      if (path === "/api/ps") return { models: [{ name: "other", context_length: 512 }, { name: model, context_length: loaded }] };
      if (path === "/api/v0/models") return { data: [{ id: model, loaded_context_length: loaded, max_context_length: 40_960 }] };
      if (path === "/v1/chat/completions") inference++;
      return handler(path, body, request);
    }) + "/v1";
    const probe = { baseUrls: { ...nobody, [backend]: base } };
    const found = await sell(t, ["--discover", "--json"], { probe });
    assert.equal(JSON.parse(found.out).servers[0].models[0].reported_context, 2048);
    const args = ["--backend", backend, "--model", model, "--base-url", base, "--max-output", "512"];
    for (const action of [["--dry-run"], ["--test-local", "--confirm-rights"]]) {
      await assert.rejects(sell(t, [...args, "--context-length", "4096", ...action]), /reported limit of 2048/);
    }
    const draft = await sell(t, [...args, "--context-length", "1024", "--json"]);
    assert.equal(JSON.parse(draft.out).reported_context, 2048);
    assert.equal(JSON.parse(draft.out).offer.context_length, 1024);
    const saved = await sell(t, [...args, "--context-length", "1024", "--write-only"]);
    const options = readNodeConfig(saved.config, Keypair.random().secret());
    const offers = () => options.plugins[0]!.offerings();
    assert.equal((await offers())[0]?.context_length, 1024);
    loaded = 768;
    assert.deepEqual(await offers(), [], "do not resume an oversized offer or silently change its terms");
    loaded = 2048;
    assert.equal((await offers())[0]?.context_length, 1024);
    assert.equal(inference, 0);
  });
}

for (const [backend, { handler, plugin, context }] of Object.entries(cases)) {
  test(`${backend}: writes a config that the node accepts and can sell from`, async (t) => {
    const base_url = `${await startServer(t, handler)}/v1`;
    const result = await sell(t, ["--write-only"], { probe: { baseUrls: { ...nobody, [backend]: base_url } } });
    assert.equal(result.code, 0, result.out);
    assert.deepEqual(result.config, goldenConfig({ ...plugin, base_url }, backend));
    assert.equal(result.served.length, 0);

    const options = readNodeConfig(result.config, Keypair.random().secret());
    assert.deepEqual(options.endpoint, { mode: "tunnel" });
    const [report] = await checkPlugins(options.plugins);
    assert.equal(report!.ok, true);
    assert.deepEqual(
      report!.offerings.map((offering) => [offering.service_id, offering.context_length]),
      [[plugin.offerings[0]!.service_id, context]],
    );
  });
}

test("an API is sold with its key in the environment, and never at a guessed price", async (t) => {
  const seen: (string | undefined)[] = [];
  const base = await startServer(t, (path, body, request) => {
    seen.push(request.headers.authorization);
    return api(path, body, request);
  });
  t.after(() => delete process.env.SELL_TEST_API_KEY);
  process.env.SELL_TEST_API_KEY = "upstream-key-1234567890";
  const env = { ...process.env, STARCAST_HORIZON_URL: DEAD, STARCAST_FRIENDBOT_URL: DEAD };
  const args = ["--backend", "openai-compat", "--base-url", `${base}/v1`, "--api-key-env", "SELL_TEST_API_KEY"];
  const result = await sell(
    t,
    [...args, "--price-in", "150", "--price-out", "600", "--context-length", "131072", "--write-only"],
    { env },
  );
  assert.equal(result.code, 0, result.out);
  assert.deepEqual(result.config.plugins, [
    {
      plugin: "openai-compat",
      base_url: `${base}/v1`,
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
  assert.deepEqual([...new Set(seen)], ["Bearer upstream-key-1234567890"]);
  assert.ok(!`${result.out}${JSON.stringify(result.config)}`.includes("upstream-key"));

  const remote = ["--backend", "anthropic-compat", "--base-url", "https://starcast.invalid/v1", "--model", "m"];
  await assert.rejects(sell(t, remote), /Pass --price-in and --price-out/);
});

test("refuses what cannot work, before it writes or sends anything", async (t) => {
  const base = `${await startServer(t, ollama)}/v1`;
  const empty = `${await startServer(t, () => ({ models: [] }))}/v1`;
  const dir = tempDir(t);
  const refuse = (args: string[], message: RegExp, probe = nobody) =>
    assert.rejects(sell(t, args, { probe: { baseUrls: probe } }, dir), message);
  await refuse([], /No model server answers on this machine/);
  await refuse([], /Ollama is running but has no chat model yet/, { ...nobody, ollama: empty });
  await refuse(["--backend", "ollama"], /Ollama at .* did not list its models/);
  await refuse(["--backend", "ollama", "--base-url", base, "--model", "gpt-5"], /does not serve the model in --model\. It has: qwen3:8b/);
  await refuse(["--backend", "llamafile"], /--backend must be one of/);
  await refuse(["--backend", "openai-compat"], /needs --base-url/);
  await refuse(["--backend", "ollama", "--base-url", "http://169.254.169.254/v1"], /metadata or link-local/);
  await refuse(["--backend", "ollama", "--base-url", base, "--price-in", "0.1"], /--price-in must be a whole number/);
  await refuse(["--backend", "ollama", "--base-url", base, "--channels-contract", "CABC"], /must be a contract ID/);
  await refuse(["--budget", "5"], /^Error: Unknown option '--budget'$/);
  await refuse(["ollama"], /Unexpected argument\. "starcast-node sell" takes only options/);
  const pasted = ["--backend", "openai-compat", "--base-url", base, "--api-key-env", "sk-proj-abcdef"];
  await refuse(pasted, /takes the name of an environment variable, not the key\.$/);
  await refuse(["--backend", "ollama", "--base-url", base, "--api-key-env", "SELL_TEST_UNSET"], /The variable named by --api-key-env is not set/);
  assert.deepEqual(readdirSync(dir), []);
});

test("--dry-run prints the config and leaves no trace", async (t) => {
  const base = `${await startServer(t, sglang)}/v1`;
  const result = await sell(t, ["--dry-run"], { probe: { baseUrls: { ...nobody, sglang: base } } });
  assert.equal(result.code, 0);
  assert.match(result.out, /"service_id": "Qwen\/Qwen3-8B"/);
  assert.deepEqual([readdirSync(result.dir), result.ledger.calls, result.served], [[], [], []]);
});

test("asks a person which server, which model and what price", async (t) => {
  const baseUrls = {
    ...nobody,
    ollama: `${await startServer(t, ollama)}/v1`,
    sglang: `${await startServer(t, sglang)}/v1`,
  };
  const answers = ["1", "2", "50", ""];
  const questions: string[] = [];
  const ask = async (question: string, fallback: string) => {
    questions.push(question);
    return answers.shift() || fallback;
  };
  const { config } = await sell(t, ["--write-only"], { ask, probe: { baseUrls } });
  assert.equal(questions.length, 4);
  assert.match(questions[0]!, /1\. Ollama at .*\n +2\. SGLang at/);
  const [offering] = config.plugins[0].offerings;
  assert.deepEqual([offering.service_id, offering.pricing_nusd.input, offering.pricing_nusd.output], ["llama3.2:3b", 50, 400]);

  const unasked = async () => assert.fail("--non-interactive asks nothing");
  await sell(t, ["--write-only", "--non-interactive"], { ask: unasked, probe: { baseUrls } });
});

test("a second run uses the same key and config, and a new config keeps the old one", async (t) => {
  const base = `${await startServer(t, ollama)}/v1`;
  const probe = { baseUrls: { ...nobody, ollama: base } };
  const first = await sell(t, ["--write-only"], { probe });
  const secret = readFileSync(first.paths.secret, "utf8");

  const edited = structuredClone(first.config);
  edited.policy = { max_concurrent_turns: 2 };
  writeFileSync(first.paths.config, JSON.stringify(edited));
  const again = await sell(t, ["--write-only"], {}, first.dir);
  assert.equal(again.code, 0, again.out);
  assert.match(again.out, /as it was/);
  assert.deepEqual(again.config, edited, "what the seller changed by hand is still there");

  const changed = await sell(t, ["--write-only", "--backend", "ollama", "--price-in", "70"], { probe }, first.dir);
  assert.equal(changed.config.plugins[0].offerings[0].pricing_nusd.input, 70);
  const backup = readdirSync(join(first.dir, "node")).find((name) => name.startsWith("config.json.bak-"));
  assert.deepEqual(JSON.parse(readFileSync(join(first.dir, "node", backup!), "utf8")), edited);
  assert.equal(readFileSync(first.paths.secret, "utf8"), secret);
});

test("the seller's key is private, and a file that others can read is refused", async (t) => {
  const path = join(tempDir(t), "new", "seller.secret");
  const made = loadOrCreateSellerKey(path);
  assert.equal(made.created, true);
  assert.deepEqual([statSync(path).mode & 0o777, statSync(join(path, "..")).mode & 0o777], [0o600, 0o700]);
  assert.deepEqual(loadOrCreateSellerKey(path), { ...made, created: false });

  const open = join(tempDir(t), "seller.secret");
  writeFileSync(open, Keypair.random().secret(), { mode: 0o644 });
  assert.throws(() => loadOrCreateSellerKey(open), /can be read by other users/);
  writeFileSync(path, "SNOTAKEY");
  assert.throws(() => loadOrCreateSellerKey(path), (err: Error) => /does not hold/.test(err.message) && !/SNOTAKEY/.test(err.message));

  // What counts is the file that is read, and not a link to it or its folder.
  const link = join(tempDir(t), "link.secret");
  symlinkSync(open, link);
  assert.throws(() => loadOrCreateSellerKey(link), /can be read by other users/);
  assert.throws(() => loadOrCreateSellerKey(tempDir(t)), /is not a file/);
  const pipe = join(tempDir(t), "pipe.secret");
  execFileSync("mkfifo", ["-m", "600", pipe]);
  assert.throws(() => loadOrCreateSellerKey(pipe), /is not a file/, "does not wait for somebody to write to it");
});

/** Puts one function of `node:fs` in place of another, also for modules that have it imported already. */
function replaceFs<K extends "fstatSync" | "renameSync">(t: TestContext, name: K, make: (real: (typeof nodeFs)[K]) => unknown) {
  const real = nodeFs[name];
  const restore = () => {
    nodeFs[name] = real;
    syncBuiltinESMExports();
  };
  t.after(restore);
  nodeFs[name] = make(real) as (typeof nodeFs)[K];
  syncBuiltinESMExports();
  return restore;
}

test("a key file that is swapped between the check and the read is not read", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "seller.secret");
  const { secret } = loadOrCreateSellerKey(path);
  const other = join(dir, "other.secret");
  writeFileSync(other, Keypair.random().secret(), { mode: 0o644 });
  replaceFs(t, "fstatSync", (real) => (file: number) => {
    const stat = real(file);
    renameSync(other, path);
    return stat;
  });
  assert.equal(loadOrCreateSellerKey(path).secret, secret, "the file that was checked");
  assert.ok(!existsSync(other), "it was swapped in between");
});

test("a new config is put in place at once, and the old one is copied first", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "config.json");
  const read = (file: string) => JSON.parse(readFileSync(file, "utf8"));
  assert.equal(writeConfig(path, { n: 1 }), null);
  const backup = writeConfig(path, { n: 2 })!;
  assert.deepEqual([read(path), read(backup)], [{ n: 2 }, { n: 1 }]);
  assert.deepEqual([statSync(path).mode & 0o777, statSync(backup).mode & 0o777], [0o600, 0o600]);

  // Somebody else's link is not written through, and stays.
  const victim = join(dir, "victim");
  writeFileSync(victim, "untouched");
  symlinkSync(victim, `${path}.planted.tmp`);
  assert.throws(() => writeConfig(path, { n: 3 }, "planted"), /EEXIST/);
  assert.deepEqual([readFileSync(victim, "utf8"), read(path)], ["untouched", { n: 2 }]);
  rmSync(`${path}.planted.tmp`);

  // Interrupted at the last step: the old config is still under its name.
  const restore = replaceFs(t, "renameSync", () => () => {
    throw new Error("interrupted");
  });
  assert.throws(() => writeConfig(path, { n: 4 }), /interrupted/);
  restore();
  assert.deepEqual(read(path), { n: 2 });
  assert.deepEqual(readdirSync(dir).filter((name) => name.endsWith(".tmp")), []);
});

test("a Testnet account gets XLM and a USDC trustline, each only if it is missing", async (t) => {
  const seller = Keypair.random();
  const ledger = await startLedger(t);
  const lines: string[] = [];
  const prepare = (url = ledger.url) =>
    prepareTestnetAccount(seller.secret(), {
      horizonUrl: url,
      friendbotUrl: url,
      waitMs: 1,
      log: (line) => lines.push(line),
    });
  const friendbotCalls = () => ledger.calls.filter((path) => path.startsWith("/?addr=")).length;

  await prepare();
  const [tx] = ledger.transactions;
  assert.equal(tx!.source, seller.publicKey());
  assert.equal(tx!.sequence, "42");
  assert.ok(seller.verify(tx!.hash(), tx!.signatures[0]!.signature.value));
  assert.equal(tx!.operations.length, 1);
  const [operation] = tx!.operations;
  assert.ok(operation!.type === "changeTrust" && "code" in operation.line);
  assert.deepEqual([operation.line.code, operation.line.issuer], ["USDC", USDC_ISSUER]);
  assert.deepEqual([friendbotCalls(), ledger.transactions.length], [1, 1]);

  await prepare();
  assert.deepEqual([friendbotCalls(), ledger.transactions.length], [1, 1], "nothing was missing");
  ledger.accounts.get(seller.publicKey())!.trusts = false;
  await prepare();
  assert.deepEqual([friendbotCalls(), ledger.transactions.length], [1, 2]);
  assert.ok(!lines.join("\n").includes(seller.secret()));

  const down = await startServer(t, (path) => (path.startsWith("/accounts/") ? undefined : [503]));
  await assert.rejects(prepare(down), /Friendbot answered HTTP 503/);
  const blocked = await startServer(t, () => ({ sequence: "4", balances: [
    { asset_type: "native", balance: "20.0" },
    { asset_code: "USDC", asset_issuer: USDC_ISSUER, is_authorized: false },
  ] }));
  await assert.rejects(prepare(blocked), /not authorized/);
  await assert.rejects(prepare(await startServer(t, () => ({ balances: [{ asset_type: "native", balance: "0.0000000" }] }))), /XLM/);
  await assert.rejects(prepare(await startServer(t, () => ({ account_id: Keypair.random().publicKey() }))), /another settlement account/);
});

test("an account that cannot be paid stops the start, but not --write-only", async (t) => {
  const probe = { baseUrls: { ...nobody, ollama: `${await startServer(t, ollama)}/v1` } };
  const down = await startServer(t, () => [500]);
  const env = { STARCAST_HORIZON_URL: down, STARCAST_FRIENDBOT_URL: down };
  const started = await sell(t, ["--publish", "--confirm-rights"], { probe, env });
  assert.deepEqual([started.code, started.served.length], [1, 0]);
  assert.match(started.out, /not ready to be paid yet: Horizon answered HTTP 500[^]*Nothing was started/);
  assert.equal((await sell(t, ["--write-only"], { probe, env })).code, 0);
});

test("Mainnet needs its own contracts, and is never funded", async (t) => {
  const probe = { baseUrls: { ...nobody, ollama: `${await startServer(t, ollama)}/v1` } };
  const chain = ["--chain", "stellar-mainnet", "--write-only"];
  await assert.rejects(sell(t, chain, { probe }), /has no default for --directory/);
  const network = [
    ...["--directory", "https://directory.example.com", "--channels-contract", CHANNELS],
    ...["--deposits-contract", DEPOSITS, "--rpc-url", "https://rpc.example.com"],
  ];
  const { code, out, config, ledger } = await sell(t, [...chain, ...network], { probe });
  assert.equal(code, 0, out);
  assert.equal(config.chain, "stellar-mainnet");
  assert.deepEqual(ledger.calls, []);
  assert.match(out, /needs XLM for fees and a USDC trustline/);
});

test("Mainnet is kept apart: its own key, and never by accident", async (t) => {
  const probe = { baseUrls: { ...nobody, ollama: `${await startServer(t, ollama)}/v1` } };
  const ledger = await startLedger(t);
  const dir = tempDir(t);
  // The default paths, below a home folder of its own.
  const before = process.env.HOME;
  process.env.HOME = dir;
  t.after(() => {
    process.env.HOME = before;
  });
  const node = join(dir, ".starcast", "node");
  const run = async (args: string[], change: Partial<SellOptions> = {}) => {
    const lines: string[] = [];
    const served: StarcastNodeOptions[] = [];
    const code = await runSell(args, {
      env: { STARCAST_HORIZON_URL: ledger.url, STARCAST_FRIENDBOT_URL: ledger.url },
      log: (line) => lines.push(line),
      serve: async (options) => void served.push(options),
      probe,
      hardware: async () => null,
      waitMs: 1,
      ...change,
    });
    return { code, out: lines.join("\n"), served };
  };
  const key = (name: string) => readFileSync(join(node, name), "utf8").trim();
  const config = () => readFileSync(join(node, "config.json"), "utf8");
  const testnet = await run(["--write-only"]);
  assert.match(testnet.out, /^Start it with: starcast-node sell --publish --confirm-rights$/m);
  const testnetKey = key("seller.secret");

  const mainnet = ["--chain", "stellar-mainnet"];
  // The chain alone does not turn a Testnet config into one for Mainnet.
  await assert.rejects(run(mainnet), /--chain stellar-mainnet has no default for --directory/);
  const network = [
    ...["--directory", "https://directory.example.com", "--channels-contract", CHANNELS],
    ...["--deposits-contract", DEPOSITS, "--rpc-url", "https://rpc.example.com"],
  ];
  const made = await run([...mainnet, ...network, "--write-only"]);
  assert.match(made.out, /^Start it with: starcast-node sell --chain stellar-mainnet --publish --confirm-rights$/m);
  assert.match(made.out, /Mainnet has a key of its own now\..*--secret-out .*seller\.secret$/m);
  assert.notEqual(key("seller-mainnet.secret"), testnetKey);
  assert.equal(key("seller.secret"), testnetKey);
  assert.ok(made.out.includes(Keypair.fromSecret(key("seller-mainnet.secret")).publicKey()));

  const refusal = /is for stellar-mainnet, where payments are real\..*Pass --chain stellar-mainnet to use it/;
  const questions: string[] = [];
  const answer = (reply?: string): Ask => async (question, fallback) => {
    questions.push(question);
    return reply ?? fallback;
  };
  const written = config();
  await assert.rejects(run([]), refusal);
  await assert.rejects(run(["--write-only"]), refusal);
  for (const reply of [undefined, "no", "yesterday"]) await assert.rejects(run([], { ask: answer(reply) }), refusal);
  await assert.rejects(run(["--non-interactive"], { ask: answer("yes") }), refusal);
  assert.equal(questions.length, 3);
  assert.equal(config(), written);

  for (const [args, change] of [[[], { ask: answer("yes") }], [mainnet, {}]] as [string[], Partial<SellOptions>][]) {
    const started = await run([...args, "--publish", "--confirm-rights"], change);
    assert.deepEqual([started.code, started.served.length], [0, 1], started.out);
    assert.match(started.out, /key from .*seller-mainnet\.secret\)[^]*as it was[^]*\| Chain stellar-mainnet \| Model qwen3:8b \|/);
    assert.equal(started.served[0]!.settlement.chain, "stellar-mainnet");
  }
  assert.equal(config(), written);

  // Back to Testnet, with the key from before.
  const back = await run(["--chain", "stellar-testnet", "--write-only"]);
  assert.match(back.out, /key from .*seller\.secret\)[^]*the old one is now/);
  assert.equal(JSON.parse(config()).chain, "stellar-testnet");
});

test("the commands that sell prints work with any path", async (t) => {
  const dir = join(tempDir(t), "my node's $HOME");
  mkdirSync(dir);
  const probe = { baseUrls: { ...nobody, ollama: `${await startServer(t, ollama)}/v1` } };
  const { out, paths } = await sell(t, ["--write-only"], { probe }, dir);
  const command = /^Start it with: (.+)$/m.exec(out)![1]!;
  const words = execFileSync("sh", ["-c", `for word in ${command}; do printf '%s\\n' "$word"; done`], { encoding: "utf8" });
  const expected = ["starcast-node", "sell", "--config-out", paths.config, "--secret-out", paths.secret, "--publish", "--confirm-rights"];
  assert.deepEqual(words.trimEnd().split("\n"), expected);
});

test("GPU names come from nvidia-smi or Apple Silicon, and their absence is fine", async () => {
  const machine = (change: Partial<Machine>): Machine => ({
    platform: "linux",
    cpuModel: "",
    memoryBytes: 64 * 2 ** 30,
    run: async () => assert.fail("not installed"),
    ...change,
  });
  assert.equal(await detectHardware(machine({})), null);
  const one = machine({ run: async () => "NVIDIA L4, 23034\n" });
  assert.deepEqual(await detectHardware(one), { gpu: "NVIDIA L4", vram_gb: 22 });
  const two = machine({ platform: "win32", run: async () => "NVIDIA A100, 40960\r\nNVIDIA A100, 40960\r\n" });
  assert.deepEqual(await detectHardware(two), { gpu: "2x NVIDIA A100", vram_gb: 80 });
  assert.equal(await detectHardware(machine({ run: async () => "No devices were found" })), null);
  assert.deepEqual(await detectHardware(machine({ platform: "darwin", run: async () => "Apple M3 Max\n" })), {
    gpu: "Apple M3 Max",
    vram_gb: 64,
  });
  const noSysctl = machine({ platform: "darwin", cpuModel: "Apple M1" });
  assert.deepEqual(await detectHardware(noSysctl), { gpu: "Apple M1", vram_gb: 64 });
  assert.equal(await detectHardware(machine({ platform: "darwin", cpuModel: "Intel(R) Core(TM) i7" })), null);
});

test("sell starts the node and says when the directory lists it", async (t) => {
  const directory = new DirectoryServer({
    chain: "stellar-testnet",
    allowUnprobed: true,
    allowLocalEndpoints: true,
    probeTickMs: 0,
  });
  const directoryUrl = await directory.listen();
  const lines: string[] = [];
  let node: StarcastNode | undefined;
  t.after(async () => {
    await node?.stop({ settle: false, drainMs: 0 });
    await directory.close();
  });
  const base = `${await startServer(t, ollama)}/v1`;
  const result = await sell(t, ["--backend", "ollama", "--base-url", base, "--directory", directoryUrl, "--publish", "--confirm-rights"], {
    log: (line) => lines.push(line),
    serve: async (options) => {
      node = new StarcastNode(options);
      await node.start();
    },
  });
  assert.equal(result.code, 0, lines.join("\n"));
  assert.equal(result.config.allow_local_directory, true);
  await waitFor(() => lines.some((line) => line.startsWith("Listed!")), "the directory lists the model");
  assert.ok(lines.includes("Listed! Buyers can now use qwen3:8b on stellar-testnet."), lines.join("\n"));
  const banner = lines.find((line) => line.startsWith("Seller G"));
  assert.equal(
    banner,
    `Seller ${node!.sellerAddress} | Chain stellar-testnet | Model qwen3:8b | E2EE active | Directory: ${directoryUrl} | Waiting for Secret-Shopper probe...`,
  );
  const { offerings } = (await (await fetch(`${directoryUrl}/v1/offerings`)).json()) as { offerings: any[] };
  assert.equal(offerings[0].offering.service_id, "qwen3:8b");
  assert.match(offerings[0].manifest.encryption_x25519_pk, /^[0-9a-f]{64}$/);

  const gone = await sell(t, ["--backend", "ollama", "--base-url", base, "--publish", "--confirm-rights"], { log: (line) => lines.push(line) });
  assert.equal(gone.served.length, 1);
});

test("a model server that went away since the last run is not started", async (t) => {
  let isUp = true;
  const base = `${await startServer(t, (...args) => (isUp ? ollama(...args) : [503]))}/v1`;
  const first = await sell(t, ["--write-only", "--backend", "ollama", "--base-url", base]);
  isUp = false;
  const second = await sell(t, ["--publish", "--confirm-rights"], {}, first.dir);
  assert.deepEqual([second.code, second.served.length], [1, 0]);
  assert.deepEqual(second.ledger.calls, []);
  assert.match(second.out, /the ollama server does not answer[^]*nothing to sell/);
});

test("saved long-context prices must agree before local checks, account setup or publication", async (t) => {
  let modelCalls = 0;
  const base = await startServer(t, (...args) => { modelCalls++; return ollama(...args); });
  const first = await sell(t, ["--backend", "ollama", "--base-url", base + "/v1", "--write-only",
    "--context-length", "4096", "--long-threshold", "2048", "--long-in", "200", "--long-out", "800",
    "--long-read", "40", "--long-write", "200"]);
  const offer = first.config.plugins[0].offerings[0];
  const reviewed = offer.pricing_nusd;
  const rates = join(first.dir, "rates.json");
  const ledger = await startLedger(t);
  const env = { HOME: home, STARCAST_NODE_SECRET_FILE: first.paths.secret,
    STARCAST_HORIZON_URL: ledger.url, STARCAST_FRIENDBOT_URL: ledger.url };
  const run = async (action: string, ...args: string[]) => {
    const lines: string[] = [];
    await manage([action, "--config", first.paths.config, ...args], env, line => lines.push(line));
    return JSON.parse(lines[0]!);
  };
  const check = (...args: string[]) => new Promise<{ code: number; text: string }>(resolve => {
    const entry = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    execFile(process.execPath, [entry, "--config", first.paths.config, "--check", ...args], { env }, (err, stdout, stderr) =>
      resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }));
  });
  const apply = ["--service", offer.service_id, "--rates", rates, "--apply"];
  writeFileSync(rates, JSON.stringify({ ...reviewed, long_context: { ...reviewed.long_context, cache_write: 201 } }));
  await run("price", ...apply);
  assert.deepEqual((await run("status")).price_conflicts, [offer.service_id]);
  modelCalls = 0;
  const denied = await check();
  assert.equal(denied.code, 1);
  assert.match(denied.text, /Saved rates differ.*manage price/);
  await assert.rejects(sell(t, ["--publish", "--confirm-rights"], { env }, first.dir), /Saved rates differ/);
  assert.equal(modelCalls, 0);
  assert.deepEqual(ledger.calls, []);
  writeFileSync(rates, JSON.stringify(reviewed));
  await run("price", ...apply);
  assert.deepEqual((await run("status")).price_conflicts, []);
  assert.equal((await check()).code, 0);
  const result = await check("--json");
  assert.equal(result.code, 0);
  const report = JSON.parse(result.text);
  assert.equal(report.operation, "seller_check");
  assert.equal(report.version, 1);
  assert.equal(report.chain, first.config.chain);
  assert.equal(report.channels_contract, first.config.channels_contract);
  assert.equal(report.seller, Keypair.fromSecret(readFileSync(first.paths.secret, "utf8").trim()).publicKey());
  assert.equal(report.plugins[0].health.ok, true);
  assert.deepEqual(report.plugins[0].offerings[0].pricing_nusd, reviewed);
  assert.deepEqual(ledger.calls, []);
  const started = await sell(t, ["--publish", "--confirm-rights"], { env }, first.dir);
  assert.equal(started.code, 0);
  assert.equal(started.served.length, 1);
  assert.deepEqual(started.served[0]!.reviewedPrices?.get(offer.service_id), reviewed);
  assert.equal(ledger.transactions.length, 1);
});

test("the command line: sell --write-only, init, and the old options", async (t) => {
  const entry = join(fileURLToPath(import.meta.url), "..", "..", "src", "cli.js");
  const ledger = await startLedger(t);
  const base = `${await startServer(t, vllm)}/v1`;
  const dir = tempDir(t);
  const { STARCAST_NODE_SECRET: _secret, STARCAST_NODE_SECRET_FILE: _file, ...rest } = process.env;
  const env = { ...rest, HOME: dir, STARCAST_HORIZON_URL: ledger.url, STARCAST_FRIENDBOT_URL: ledger.url };
  const run = (...args: string[]) =>
    new Promise<{ code: number; text: string }>((resolve) => {
      execFile(process.execPath, [entry, ...args], { env }, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
      );
    });
  const sold = await run("sell", "--write-only", "--non-interactive", "--backend", "vllm", "--base-url", base);
  assert.equal(sold.code, 0, sold.text);
  const files = join(dir, ".starcast", "node");
  const secret = readFileSync(join(files, "seller.secret"), "utf8").trim();
  const config = readFileSync(join(files, "config.json"), "utf8");
  const address = Keypair.fromSecret(secret).publicKey();
  assert.ok(sold.text.includes(address));
  assert.ok(!sold.text.includes(secret) && !config.includes(secret));
  assert.deepEqual(
    [files, join(files, "seller.secret"), join(files, "config.json")].map((path) => statSync(path).mode & 0o777),
    [0o700, 0o600, 0o600],
  );
  assert.equal(ledger.accounts.get(address)?.trusts, true);

  const [init, help, usage, noConfig, unknown, check] = await Promise.all([
    run("init", "--non-interactive"),
    run("sell", "--help"),
    run("--help"),
    run(),
    run("buy"),
    // What `sell` wrote is a config file like any other.
    new Promise<{ code: number; text: string }>((resolve) => {
      const args = [entry, "--config", join(files, "config.json"), "--check"];
      const options = { env: { ...env, STARCAST_NODE_SECRET_FILE: join(files, "seller.secret") } };
      execFile(process.execPath, args, options, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
      );
    }),
  ]);
  assert.deepEqual([init.code, /key from .*as it was/s.test(init.text)], [0, true], init.text);
  assert.deepEqual([help.code, /--api-key-env/.test(help.text)], [0, true]);
  assert.deepEqual([usage.code, /--config <file>/.test(usage.text)], [0, true]);
  assert.deepEqual([noConfig.code, unknown.code], [2, 1]);
  assert.equal(check.code, 0, check.text);
  assert.match(check.text, /"service_id": "Qwen3-8B"/);
});

test("secret keys are taken out of any text, and nothing else is", () => {
  const secret = Keypair.random().secret();
  const address = Keypair.random().publicKey();
  for (const [before, after] of [["", ""], ["'", "'"], ["--key=", "."], ["https://", "/v1"], ["KEY_", "_"], ["\u001b[31m", "\u001b[0m"]]) {
    assert.equal(redactSecrets(`${before}${secret}${after} ${address}`), `${before}S…${after} ${address}`);
    assert.equal(redactSecrets(`${before}${secret.toLowerCase()}${after}`), `${before}S…${after}`);
  }
  // Pasted twice, or with letters and digits around it, which an address next to it survives.
  const other = Keypair.random().secret();
  for (const key of [secret, secret.toLowerCase()]) {
    assert.equal(redactSecrets(`'${key}${key}'`), "'S…'");
    for (const [before, after] of [["", "X"], ["", "9"], ["pass", ""], ["0", "0"], ["keys", "SS"], [address, ""], ["", address], ["x", `${other}y`]]) {
      const shown = redactSecrets(`${before}${key}${after}`);
      assert.equal(shown, `${before}S…${after.replace(other, "S…")}`);
    }
  }
  for (const kept of [address, CHANNELS, "ab".repeat(32), "s".repeat(57)]) assert.equal(redactSecrets(kept), kept);
});

test("no command repeats a secret key that was pasted in the wrong place", async (t) => {
  const entry = join(fileURLToPath(import.meta.url), "..", "..", "src", "cli.js");
  const dir = tempDir(t);
  const base = `${await startServer(t, ollama)}/v1`;
  const { STARCAST_NODE_SECRET: _secret, STARCAST_NODE_SECRET_FILE: _file, ...rest } = process.env;
  // Nothing listens there, so none of this can reach a real service.
  const env = { ...rest, HOME: dir, STARCAST_HORIZON_URL: "http://127.0.0.1:1", STARCAST_FRIENDBOT_URL: "http://127.0.0.1:1" };
  const run = (args: string[]) =>
    new Promise<{ code: number; text: string }>((resolve) => {
      execFile(process.execPath, [entry, ...args], { env, cwd: dir }, (err, stdout, stderr) =>
        resolve({ code: err ? Number(err.code) : 0, text: stdout + stderr }),
      );
    });
  const secret = Keypair.random().secret();
  const assertNoSecret = (text: string, what: string) => {
    for (let i = 0; i + 8 <= secret.length; i++) {
      const part = secret.slice(i, i + 8).toLowerCase();
      assert.ok(!text.toLowerCase().includes(part), `${what} shows a part of the key`);
    }
  };
  const keyFile = join(dir, "some.key");
  writeFileSync(keyFile, secret, { mode: 0o600 });
  const api = ["--backend", "ollama", "--base-url", base, "--non-interactive"];
  const cases = (key: string): [string[], RegExp][] => [
    [["sell", key], /Unexpected argument\. "starcast-node sell" takes only options/],
    [["sell", "--dry-run", key], /Unexpected argument/],
    [["init", key], /Unexpected argument/],
    [["sell", ...api, "--api-key-env", key], /The variable named by --api-key-env is not set/],
    [["sell", ...api, `--api-key-env=${key}`], /The variable named by --api-key-env is not set/],
    [["sell", ...api, "--model", key], /does not serve the model in --model/],
    [["sell", ...api, "--price-in", key], /--price-in must be a whole number/],
    [["sell", "--backend", key], /--backend must be one of/],
    [["sell", "--chain", key], /--chain must be one of/],
    [["sell", `--${key}`], /^Unknown option$/m],
    [["sell", `-${key}`], /^Unknown option$/m],
    [["sell", "--config-out", keyFile], /is not a JSON file/],
    [[key], /Unknown command\. Run "starcast-node --help"/],
    [["--config", "config.json", key], /Unknown command/],
    [[`--${key}`], /^Unknown option$/m],
    [["--config", keyFile], /is not a JSON file/],
    [["--config", key], /The config file cannot be read \(ENOENT\)/],
  ];
  // Without its last character it is no key that a filter could find, but still most of one. That is
  // for the messages themselves, so each kind of them once.
  const once = new Map(cases(secret.slice(0, -1)).map((entry) => [String(entry[1]), entry]));
  // This server does not list its models, so any name would do.
  const unlisted = ["--backend", "openai-compat", "--base-url", "http://127.0.0.1:1/v1", "--price-in", "1", "--price-out", "1"];
  const published = [secret, `${secret}${secret}`].map((key): [string[], RegExp] => [
    ["sell", ...unlisted, "--dry-run", "--non-interactive", "--model", key],
    /--model holds a secret key/,
  ]);
  const next = [...cases(secret), ...once.values(), ...published].entries();
  const work = async () => {
    for (const [, [args, message]] of next) {
      const what = args.join(" ").replaceAll(secret.slice(0, -1), "S…");
      const { code, text } = await run(args);
      assertNoSecret(text, what);
      assert.match(text, message, what);
      assert.equal(code, 1, what);
    }
  };
  // Not more at once: other tests that run next to this one measure time.
  await Promise.all([work(), work()]);
  assert.deepEqual(readdirSync(dir), ["some.key"], "and nothing is written");

  // Where the system makes the message, the key is taken out of it.
  for (const name of [secret, `${secret}${secret}`]) {
    writeFileSync(join(dir, name), "");
    const system = await run(["sell", ...api, "--write-only", "--secret-out", join(dir, name, "x")]);
    assert.match(system.text, /S…/);
    assertNoSecret(system.text, "a system error");
  }
});

test("a draft and discovery never start inference, publish, touch a wallet or include private settings", async (t) => {
  const calls: string[] = [];
  const url = await startServer(t, (...args) => { calls.push(args[0]); return ollama(...args); });
  const base = url + "/v1";
  const probe = { baseUrls: { ...nobody, ollama: base } };
  const listing = await sell(t, ["--discover", "--json"], { probe });
  assert.equal(JSON.parse(listing.out).servers[0].models[0].service_id, "qwen3:8b");
  const options = ["--chain", "stellar-testnet", "--backend", "ollama", "--source", "local", "--base-url", base,
    "--model", "qwen3:8b", "--price-in", "80", "--price-out", "240", "--cache-read", "16", "--cache-write", "80",
    "--long-threshold", "2048", "--long-in", "160", "--long-out", "480", "--long-read", "32", "--long-write", "160",
    "--context-length", "4096", "--max-output", "512", "--concurrency", "2", "--max-channels", "8",
    "--min-reserve", "120000", "--tools", "--json"];
  const draft = await sell(t, options, { probe });
  const row = JSON.parse(draft.out);
  assert.equal(row.kind, "seller_plan");
  assert.equal(row.offer.pricing_nusd.long_context.output, 480);
  assert.equal(row.offer.max_output_tokens, 512);
  assert.deepEqual(row.policy, { max_open_channels: 8, max_concurrent_turns: 2, min_reserve_stroops: "120000" });
  assert.deepEqual([row.published, row.paid_probe, row.tests.length], [false, false, 0]);
  assert.equal(calls.filter(path => path.endsWith("chat/completions")).length, 0);
  for (const result of [listing, draft]) {
    assert.doesNotMatch(result.out, /base_url|127\.0\.0\.1|secret|headers|api_key|data_dir/);
    assert.equal(result.config, null);
    assert.equal(existsSync(result.paths.secret), false);
    assert.equal(result.served.length, 0);
    assert.deepEqual(result.ledger.calls, []);
  }
  await assert.rejects(sell(t, [...options, "--test-local"]), /--confirm-rights/);
  await assert.rejects(sell(t, ["--publish"]), /--confirm-rights/);
  await assert.rejects(sell(t, ["--publish", "--dry-run", "--confirm-rights"]), /one seller operation/);
  const local = await sell(t, [...options, "--test-local", "--confirm-rights"], { probe });
  const result = JSON.parse(local.out);
  assert.deepEqual(result.offer, row.offer);
  assert.equal(result.tests[0].passed, true);
  assert.equal(result.tests[0].tools, "failed");
  assert.equal(local.served.length, 0);
  assert.equal(local.config, null);
  assert.equal(existsSync(local.paths.secret), false);
  assert.deepEqual(local.ledger.calls, []);
});

test("a hosted plan makes no remote discovery requests and cannot start a public or operator-paid local test", async (t) => {
  const args = ["--backend", "openai-compat", "--source", "hosted", "--provider", "example",
    "--base-url", "https://api.example.com/v1", "--model", "Example-1", "--context-length", "8192",
    "--price-in", "200", "--price-out", "600", "--api-key-env", "UNSET_OPERATOR_TEST_KEY"];
  const draft = await sell(t, [...args, "--json"]);
  assert.equal(JSON.parse(draft.out).offer.processor, "example");
  assert.doesNotMatch(draft.out, /example\.com|UNSET_OPERATOR_TEST_KEY/);
  const base = (await startServer(t, api)) + "/v1";
  const local = ["--backend", "openai-compat", "--source", "hosted", "--base-url", base,
    "--model", "Example-1", "--context-length", "8192", "--price-in", "200", "--price-out", "600", "--confirm-rights"];
  await assert.rejects(sell(t, [...local, "--publish"]), /Hosted API/);
  await assert.rejects(sell(t, [...local, "--test-local"]), /Hosted API/);
});
