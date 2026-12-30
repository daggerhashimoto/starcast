// A private loopback directory, two real seller nodes, a scoped CLI proxy and disposable
// wallets. Only the vLLM services and ledger are synthetic. Keep out of deployed code.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DirectoryServer } from "../packages/starcast-directory/dist/index.js";
import { Ed25519Signer, InMemoryLedger, createWireDomain } from "../packages/starcast-protocol/dist/index.js";
import { StarcastNode, buildNodeConfig, readNodeConfig } from "../packages/starcast-node/dist/index.js";
import { manage } from "../packages/starcast-node/dist/manage.js";
import { qualifyGenerated } from "../packages/starcast-node/dist/qualify.js";
import { TESTNET } from "../packages/starcast-node/dist/sell.js";
import { BuyerChannels, channelStoreKey } from "../cli/dist/v2_channel.js";
import { BudgetJournal } from "../cli/dist/v2_journal.js";
import { sellerTerms } from "../cli/dist/v2_market.js";
import { MarketStore } from "../cli/dist/v2_market_store.js";
import { SellerConnection, verifyReceipt } from "../cli/dist/v2_protocol.js";
import { startV2Proxy } from "../cli/dist/v2_proxy.js";
import { DirectoryDiscoveryAdapter, V2Router } from "../cli/dist/v2_router.js";
import { InMemoryV2SettlementAdapter, refundLedger } from "../cli/dist/v2_settlement.js";
import { localOperator } from "../cli/dist/v2_workspace.js";

const { Keypair } = createRequire(new URL("../packages/starcast-node/package.json", import.meta.url))("@stellar/stellar-sdk");
const model = "Fixture/Tool-8B@r42";
const silent = () => {};
const domain = createWireDomain("Test SDF Network ; September 2015", TESTNET.channelsContract);
const config = { maxSessionTtlLedgers: 17_280, closeTimeoutLedgers: 180, protocolFeeBps: 250 };
const funding = 50_000_000n;

function fund(ledger) {
  const signer = Ed25519Signer.random();
  ledger.deposit(signer.stellarAddress, signer.publicKeyHex, funding);
  return signer;
}

export async function until(check, what) {
  const deadline = Date.now() + 5_000;
  while (!await check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await delay(10);
  }
}

// Match the local qualification pack and the directory's synthetic shopper. Only the
// local model is simulated here. The plugin still parses the real HTTP/SSE protocol.
function completion(body, prompt) {
  if (prompt === "Reply with the word ready.") return { content: "ready" };
  if (body.messages.some(message => message.role === "tool" && message.tool_call_id === "call_ready")) {
    assert.equal(prompt, "ready");
    return { content: "ready" };
  }
  if (body.tools?.[0]?.function.name === "starcast_check") {
    assert.equal(prompt, "Call starcast_check once with no arguments, then reply with the result.");
    return { tool_calls: [{ index: 0, id: "call_ready", type: "function",
      function: { name: "starcast_check", arguments: "{}" } }] };
  }
  if (body.tools?.length) {
    const [, count, sku, speed] = /wants (\d+) of item (\S+) (without|with) /.exec(prompt);
    const args = JSON.stringify({ sku, quantity: Number(count), express: speed === "with" });
    return { tool_calls: [{ index: 0, id: "call_1", type: "function",
      function: { name: body.tools[0].function.name, arguments: args } }] };
  }
  if (/^Write the whole numbers|^Count down/.test(prompt)) {
    const [from, to] = [...prompt.matchAll(/\d+/g)].map(Number);
    const step = from < to ? 1 : -1;
    return { content: Array.from({ length: Math.abs(to - from) + 1 }, (_, i) => from + i * step).join(" ") };
  }
  if (prompt.startsWith("Repeat this sentence")) return { content: Array(8).fill(prompt.split("\n")[1]).join("\n") };
  if (prompt.includes("fee(14)")) return { content: "28" };
  if (body.messages.some((message) => message.role === "tool")) return { content: "ORD-314" };
  return { content: "ORBIT" };
}

async function modelServer(cleanup) {
  const calls = [];
  const busy = Promise.withResolvers();
  const server = createServer(async (request, response) => {
    if (request.url === "/v1/models") return response.end(JSON.stringify({ data: [{ id: model, max_model_len: 32768 }] }));
    if (request.url === "/health") return response.end("{}");
    if (request.url !== "/v1/chat/completions") return response.writeHead(404).end();
    let raw = "";
    for await (const bytes of request) raw += bytes;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
    const last = body.messages.at(-1).content;
    const prompt = Array.isArray(last) ? last[0].text : last;
    calls.push(prompt);
    if (prompt === "occupy") await busy.promise;
    const delta = completion(body, prompt);
    const usage = { prompt_tokens: prompt.split(/\s+/).length, completion_tokens: delta.content?.split(/\s+/).length ?? 20 };
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (data) => response.write("data: " + JSON.stringify(data) + "\n\n");
    send({ choices: [{ index: 0, delta, finish_reason: null }] });
    send({ choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? "tool_calls" : "stop" }] });
    send({ choices: [], usage });
    response.end("data: [DONE]\n\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise((resolve) => { busy.resolve(); server.close(resolve); server.closeAllConnections(); }));
  return { calls, release: busy.resolve, url: "http://127.0.0.1:" + server.address().port + "/v1" };
}

async function seller({ ledger, root, cleanup }, directoryUrl) {
  const backend = await modelServer(cleanup);
  const secret = Keypair.random().secret();
  const settings = buildNodeConfig({
    network: { ...TESTNET, directoryUrl, rpcUrl: "http://127.0.0.1:1" }, backend: "vllm",
    baseUrl: backend.url, model, priceIn: 100, priceOut: 400, contextLength: 32_768,
  });
  Object.assign(settings.plugins[0].offerings[0], {
    aliases: ["starcast/local/" + model], max_output_tokens: 1024, supports_tools: true,
  });
  settings.policy = { max_concurrent_turns: 1 };
  settings.data_dir = root;
  const options = readNodeConfig(settings, secret);
  const file = join(root, options.signer.stellarAddress + ".json");
  await writeFile(file, JSON.stringify(settings), { mode: 0o600 });
  options.settlement = ledger.adapterFor(options.signer.stellarAddress);
  const [result] = await qualifyGenerated(options);
  assert.equal(result?.passed, true, "Common encrypted task pack failed");
  assert.equal(result.tools, "passed");
  assert.equal(result.measured_requests, 5);
  assert.equal(backend.calls.length, 6);
  const start = () => new StarcastNode({ ...options, log: silent, operatorMs: 60_000, heartbeatMs: 60_000 });
  let node = start();
  await node.start();
  cleanup.push(() => node?.stop({ drainMs: 0 }));
  const id = node.sellerId;
  const status = async () => {
    const response = await fetch(directoryUrl + "/v1/sellers/" + id);
    return response.ok ? response.json() : null;
  };
  await until(async () => (await status())?.online, "seller tunnel");
  assert.equal((await status()).offerings[0].status, "pending");
  async function run(action, ...args) {
    let report;
    const target = ["--seller-address", options.signer.stellarAddress, "--chain", TESTNET.chain, "--channels-contract", TESTNET.channelsContract];
    await manage([action, "--config", file, ...target, ...args], { STARCAST_NODE_SECRET: secret }, (text) => { report = JSON.parse(text); });
    assert.equal(report.seller, options.signer.stellarAddress);
    assert.equal(report.network, TESTNET.chain);
    assert.equal(report.contract, TESTNET.channelsContract);
    if (args.includes("--apply")) await node?.checkOperations();
    return report;
  }
  async function lose() {
    await node.stop({ settle: false, drainMs: 0 });
    node = null;
    await until(async () => !(await status())?.online, "lost tunnel");
  }
  async function recover() {
    await run("pause", "--apply");
    node = start();
    await node.start();
    await node.sweep();
  }
  return { id, status, run, result, lose, recover, ...backend };
}

// Guard all HTTP calls and use one-shot transport faults on the encrypted buyer
// connection. In both faults the seller has already completed exactly one turn.
function monitor(send, control) {
  return async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "127.0.0.1" || url.protocol !== "http:") throw new Error("Loopback HTTP only");
    const id = /^\/v1\/route\/([a-f0-9]{64})\/infer$/.exec(url.pathname)?.[1];
    if (id) control.dispatches.push(id);
    const response = await send(input, { ...options, redirect: "error" });
    if (id && response.status === 429) {
      const { error } = await response.clone().json();
      control.refusals.push({ id, code: error.code, encrypted: !!error.e2ee });
    }
    if (!id || !control.fault || !response.ok) return response;
    const failure = control.fault;
    control.fault = undefined;
    const body = await response.text();
    if (failure === "ambiguous") throw new Error("Simulated lost reply");
    const delimiter = response.headers.get("content-type").includes("event-stream") ? "\n\n" : "\n";
    const frames = body.trimEnd().split(delimiter);
    assert(frames.length >= 2);
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return new Response(frames.slice(0, -1).join(delimiter) + delimiter, { headers });
  };
}

async function buyer({ ledger, root, cleanup }, discovery, profile) {
  const signer = fund(ledger);
  // Share exactly one channel map with the protocol's seller and directory adapters.
  const client = new InMemoryV2SettlementAdapter({
    domain, config, get sequence() { return ledger.sequence; },
    getBuyer: (id) => ledger.getBuyer(id), getChannel: (id) => ledger.getChannel(id),
    isModuleApproved: (id) => ledger.isModuleApproved(id),
    requestClose: (address, id) => ({ txHash: ledger.requestClose(address, id), value: ledger.getChannel(id) }),
    finalizeTimeoutClose: (id) => ({ txHash: ledger.finalizeTimeoutClose(id), value: ledger.getChannel(id) }),
  }, signer);
  const db = new MarketStore({ root: join(root, signer.stellarAddress), initializeFor: channelStoreKey(client) });
  cleanup.push(() => db.close());
  const journal = new BudgetJournal(db, profile);
  const owner = localOperator();
  const issued = journal.workspace.issue(owner, { profile, client: "curl" });
  const channels = new BuyerChannels({
    settlement: client, onChecked: (receipt) => journal.checked(receipt),
    proactiveTopUp: false, reserveStroops: 500_000n, log: silent,
  });
  const router = new V2Router({
    discovery, channels, chain: TESTNET.chain, journal, requireE2ee: true, mode: "cheapest", log: silent,
  });
  const proxy = await startV2Proxy({ router, port: 0 });
  cleanup.push(() => proxy.shutdown());
  const activity = () => journal.activity(owner);
  async function post(prompt, { pin, stream = false, status = 200 } = {}) {
    const response = await fetch(proxy.baseUrl + "/v1/chat/completions", {
      method: "POST", headers: {
        "content-type": "application/json", authorization: "Bearer " + issued.secret,
        "idempotency-key": prompt, ...(pin ? { "x-starcast-seller": pin } : {}),
      },
      body: JSON.stringify({ model, stream, max_tokens: 100, messages: [{ role: "user", content: prompt }] }),
    });
    const body = await response.text();
    assert.equal(response.status, status, "Unexpected proxy status during " + prompt + " (" + response.status + ")");
    if (status === 200) {
      assert.equal(response.headers.get("x-starcast-e2ee"), "1");
      assert.match(body, /ORBIT/);
    }
    return body;
  }
  async function close() {
    const closed = await channels.closeAll((url) => new SellerConnection(url));
    const rows = activity().filter((row) => row.billing === "checked");
    const proofs = journal.proofs(owner).receipts;
    assert.equal(proofs.length, rows.length);
    for (const { receipt } of proofs) assert(verifyReceipt(receipt));
    assert.equal(new Set(rows.map((row) => row.channel_id + "/" + row.seq)).size, rows.length);
    const expected = rows.reduce((sum, row) => sum + BigInt(row.actual_stroops), 0n);
    assert(closed.length > 0);
    assert(closed.every((item) => ["settled", "cancelled"].includes(item.outcome)));
    assert.equal(closed.reduce((sum, item) => sum + BigInt(item.spentStroops ?? 0), 0n), expected);
    const account = ledger.getBuyer(signer.stellarAddress);
    assert.equal(account.lockedStroops, 0n);
    assert.equal(funding - account.availableStroops, expected);
    return rows;
  }
  async function refund() {
    const id = activity()[0].channel_id;
    assert.equal((await journal.reconcile(owner, client, true)).still_pending, 1);
    const { value } = await client.requestClose(id);
    const first = refundLedger(value, config.closeTimeoutLedgers);
    ledger.sequence = first - 1;
    await assert.rejects(client.finalizeTimeoutClose(id), /still has time/);
    ledger.sequence = first;
    await client.finalizeTimeoutClose(id);
    assert.equal((await journal.reconcile(owner, client, true)).still_pending, 0);
    assert.equal(activity()[0].billing, "released");
    const account = await client.getBuyerAccount();
    assert.equal(account.lockedStroops, 0n);
    assert.equal(account.availableStroops, funding);
    return value.reservedStroops;
  }
  return { activity, post, close, refund };
}

// Run once per process. The loopback guard also covers discovery and requests made by
// the buyer. Restore the previous fetch after stopping every service, even on failure.
export async function withMarket(run, { ledger = new InMemoryLedger({ domain, ...config }), corsOrigins = [] } = {}) {
  const root = await mkdtemp(join(tmpdir(), "starcast-rehearsal-"));
  const probes = join(root, "probes.json");
  const cleanup = [() => rm(root, { force: true, recursive: true })];
  const context = { root, ledger, cleanup };
  const control = { dispatches: [], refusals: [], fault: undefined };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = monitor(originalFetch, control);
  try {
    const shoppers = [fund(ledger), fund(ledger)];
    const directory = new DirectoryServer({
      chain: TESTNET.chain, corsOrigins, allowLocalEndpoints: true, probeTickMs: 0, reclaimTickMs: 0,
      stateFile: join(root, "directory.json"), probeExportFile: probes,
      shopper: { identities: shoppers, ledger: ledger.adapterFor("unused") }, log: silent,
    });
    const url = await directory.listen();
    cleanup.push(() => directory.close());
    const pair = [await seller(context, url), await seller(context, url)].sort((a, b) => a.id.localeCompare(b.id));
    const [a, b] = pair;
    const discovery = new DirectoryDiscoveryAdapter(url, { allowLocalEndpoints: true });
    const offers = () => discovery.query({ model });
    assert.equal((await offers()).length, 0);
    await directory.runDueProbes();
    const candidates = await offers();
    assert.equal(candidates.length, 2, "Both sellers must pass a paid directory probe");
    assert.deepEqual(candidates.map((c) => c.seller_id).sort(), [a.id, b.id]);
    assert.deepEqual(candidates[0].offering, candidates[1].offering);
    for (const candidate of candidates) {
      assert.equal(candidate.evidence.tools, "passed");
      assert.deepEqual(sellerTerms(candidate).processors, ["seller", "local"]);
    }
    return await run({
      url, model, pair, directory, offers, candidates, control,
      connect: profile => buyer(context, discovery, profile),
      ledger, funding, config, probes, shoppers,
    });
  } finally {
    // A failed close must not leave other loopback services or temporary state alive.
    for (const release of cleanup.reverse()) {
      try { await release(); }
      catch { console.error("Rehearsal cleanup failed"); process.exitCode = 1; }
    }
    globalThis.fetch = originalFetch;
  }
}
