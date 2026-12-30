/** An operator rehearsal with the compiled CLI, real loopback HTTP and one in-memory ledger.
 * No wallet is imported. The synthetic seller checks the same signed vouchers as the buyer tests. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import { createServer } from "node:http";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Keypair, xdr } from "@stellar/stellar-sdk";
import { TESTNET_DEFAULTS } from "../shared/config.js";
import { SorobanCallError } from "../shared/stellar.js";
import { V2_TESTNET } from "../v2_account.js";
import { Notifications, receiveEvent } from "../v2_events.js";
import { BudgetJournal } from "../v2_journal.js";
import { MarketStore, readPrivateFile } from "../v2_market_store.js";
import { type SignedReceipt, verifyReceipt } from "../v2_protocol.js";
import { DirectoryDiscoveryAdapter } from "../v2_router.js";
import { InMemoryV2Ledger } from "../v2_settlement.js";
import { createWireDomain } from "../v2_wire.js";
import { localOperator } from "../v2_workspace.js";
import { contractCall } from "./fake_contracts.js";
import type { Query } from "./gateway_ledger.js";
import { MockDirectory, MockSeller, say, until } from "./market.js";
import { syntheticSelection, tempRoot } from "./strict_market.js";

const cli = fileURLToPath(new URL("../index.js", import.meta.url));
const preload = new URL("./gateway_ledger.js", import.meta.url).href;
const service = fs.readFileSync(new URL("../../../examples/starcast-gateway.service", import.meta.url), "utf8");
const environment = (cwd: string) => ({
  cwd, env: { PATH: process.env.PATH, HOME: cwd, NO_COLOR: "1", NODE_COMPILE_CACHE: path.join(cwd, ".compile-cache") },
});
const state = "./buyer";
const prompt = "private rehearsal message";
const answer = "simulated reply";
const model = "test-gateway-model";

function launch(cwd: string, ledger: InMemoryV2Ledger, args: string[]) {
  const child = spawn(process.execPath, ["--import", preload, cli, ...args], {
    ...environment(cwd), stdio: ["ignore", "pipe", "pipe", "ipc"], serialization: "advanced",
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const output = { stdout: "", stderr: "" };
  child.stdout!.on("data", chunk => { output.stdout += String(chunk); });
  child.stderr!.on("data", chunk => { output.stderr += String(chunk); });
  child.on("message", ({ id, method, contract, args }: Query) => {
    try {
      assert.ok(["sequence", "get_buyer", "get_config", "is_authorized_module", "is_module_approved", "get_channel"].includes(method));
      const value = method === "sequence" ? ledger.sequence :
        contractCall(ledger, contract, method, args.map(arg => xdr.ScVal.fromXDR(arg, "base64")),
          "", TESTNET_DEFAULTS.tokenContractId, V2_TESTNET.depositsContractId);
      child.send({ id, value });
    } catch (e) { child.send({ id, error: e instanceof SorobanCallError ? e.codeName : "UnexpectedLedgerRead" }); }
  });
  return { child, closed, output };
}

async function start(cwd: string, ledger: InMemoryV2Ledger, directory: string, port = "0") {
  const line = /^ExecStart=starcast (.+)$/m.exec(service)![1];
  assert.match(service, /^User=starcast-gateway$/m);
  assert.match(service, /^NoNewPrivileges=yes$/m);
  assert.match(service, /^UMask=0077$/m);
  assert.match(service, /^KillSignal=SIGTERM$/m);
  assert.match(service, /^KillMode=mixed$/m);
  assert.match(line, /--host 127\.0\.0\.1 --port 8787 --require-e2ee --secrets block --evidence encrypted/);
  // The unit's exact start command, with an ephemeral port and the synthetic directory.
  const args = [...line.replace("--port 8787", "--port " + port).split(" "), "--directory", directory, "--allow-local-sellers"];
  const { child, closed, output } = launch(cwd, ledger, args);
  const stop = async () => {
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try { assert.equal(await closed, 0, "gateway did not exit cleanly"); }
    finally { clearTimeout(force); }
    assert.ok(output.stderr.includes("Shutting down Starcast proxy"));
    return output.stdout + output.stderr;
  };
  try {
    await until(() => output.stderr.includes("Evidence:") || child.exitCode !== null, "gateway listener is ready");
    const base = /OPENAI_BASE_URL=(http:\/\/127\.0\.0\.1:\d+)\/v1/.exec(output.stderr)?.[1];
    assert.ok(base, "gateway did not start");
    return { base, stop, crash: async () => {
      child.kill("SIGKILL");
      assert.equal(await closed, null);
      assert.equal(child.signalCode, "SIGKILL");
    } };
  } catch (error) {
    if (child.exitCode === null) child.kill("SIGKILL");
    await closed;
    throw error;
  }
}

/** The final offer refresh happens after reservation, before dispatch. No timing race. */
function pauseBeforeDispatch(directory: MockDirectory, journal: BudgetJournal, tool: string) {
  let pending = false, resume!: () => void;
  const pause = new Promise<void>(resolve => { resume = resolve; });
  directory.beforeListings = async () => {
    if (journal.activity(localOperator("beta")).some(row => row.tool_id === tool && row.billing === "held")) {
      pending = true;
      await pause;
    }
  };
  return {
    started: () => until(() => pending, "a beta reservation before dispatch"),
    release: () => { directory.beforeListings = undefined; resume(); },
  };
}

function http(base: string) {
  const request = (token: string, route: string, body?: unknown) => fetch(base + "/v1/" + route, {
    method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  const manage = async (token: string, route: string, body?: unknown, expected = 200) => {
    const response = await request(token, "workspace/" + route, body);
    assert.equal(response.status, expected, route);
    return await response.json() as Record<string, unknown>;
  };
  const chat = (token: string) => request(token, "chat/completions", {
    model, max_tokens: 100, messages: [{ role: "user", content: prompt }], stream: true, stream_options: { include_usage: true },
  });
  return { manage, chat };
}

async function stream(response: Response) {
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-starcast-e2ee"), "1");
  const body = await response.text();
  assert.ok(body.includes("simulated") && body.includes("reply") && body.includes('"completion_tokens":5'));
  assert.ok(body.trimEnd().endsWith("data: [DONE]"));
  const id = response.headers.get("x-starcast-request");
  assert.ok(id);
  return id;
}

async function refused(response: Response, status: number) {
  assert.equal(response.status, status);
  const rejected = await response.json() as { error: { code: string } };
  if (status === 429) assert.equal(rejected.error.code, "daily_budget");
}

/** The real gateway is stopped before enabling the hook. Substitute only its HTTPS transport,
 * leaving the normal public-only destination policy, signed queue, retries and receipt checks intact. */
async function deliveries(db: MarketStore, cwd: string, checkPrivate: (value: unknown) => void) {
  const inbox = new MarketStore({ root: path.join(cwd, "inbox"), initializeFor: "receiver" });
  const owner = localOperator("alpha");
  let now = Date.now(), secret = "", previous = "";
  const seen: ReturnType<typeof receiveEvent>[] = [];
  let first = true;
  const receiver = createServer(async (request, response) => {
    try {
      const signature = String(request.headers["starcast-signature"]);
      let body = "";
      for await (const part of request) body += part;
      if (first) { first = false; response.writeHead(503).end(); return; }
      seen.push(receiveEvent(inbox, secret, body, signature, now));
      if (previous) receiveEvent(inbox, previous, body, signature, now);
      response.writeHead(204).end();
    } catch { response.writeHead(400).end(); }
  });
  await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
  const address = receiver.address();
  assert.ok(address && typeof address !== "string");
  const target = "https://events.example.org/notify";
  const events = new Notifications(db, () => now, async (url, body, signature) => {
    assert.equal(url, target);
    checkPrivate(body);
    assert.deepEqual(Object.keys(JSON.parse(body)).sort(), ["at_ms", "id", "kind", "schema", "scope", "sequence"]);
    return (await fetch(`http://127.0.0.1:${address.port}`, {
      method: "POST", headers: { "Starcast-Signature": signature }, body, redirect: "error", signal: AbortSignal.timeout(5000),
    })).ok;
  });
  try {
    assert.equal(events.status(owner).enabled, false);
    events.enable(owner, target, true, value => { secret = value; });
    events.test(owner);
    new BudgetJournal(db, null).workspace.updateProject(owner, "900");
    assert.equal(await events.pump(localOperator("beta")), 0);
    assert.equal(await events.pump(owner), 1);
    assert.equal(seen[0].kind, "budget_changed");
    now += 16_000;
    assert.equal(await events.pump(owner), 1);
    previous = secret;
    events.rotate(owner, value => { secret = value; });
    events.replay(owner, seen[0].id);
    assert.equal(await events.pump(owner), 1);
    assert.deepEqual(seen.map(e => [e.sequence, e.duplicate, e.advances]), [
      [2, false, true], [1, false, false], [2, true, false],
    ]);
    assert.equal(new Set(seen.map(e => e.scope)).size, 1);
    assert.ok(!JSON.stringify(events.status(owner)).includes(secret));
  } finally {
    events.disable(owner);
    receiver.closeAllConnections();
    await new Promise<void>(resolve => receiver.close(() => resolve()));
    inbox.close();
  }
}

test("gateway rehearsal: project holds, offboarding, signed streams, service restart and isolated exports", { timeout: 120_000 }, async t => {
  const cwd = tempRoot(t);
  const root = path.join(cwd, state);
  const ledger = new InMemoryV2Ledger({ domain: createWireDomain(TESTNET_DEFAULTS.networkPassphrase, V2_TESTNET.channelsContractId) });
  const run = async (...args: string[]) => {
    const { child, closed, output } = launch(cwd, ledger, ["gateway", ...args, "--state-dir", state]);
    const timeout = setTimeout(() => child.kill("SIGKILL"), 20_000);
    try {
      assert.equal(await closed, 0, "gateway " + args[0] + " failed");
      return output.stdout || output.stderr;
    } finally { clearTimeout(timeout); }
  };
  const init = JSON.parse(await run("init"));
  assert.equal(init.funded, false);
  ledger.deposit(init.buyer, Buffer.from(Keypair.fromPublicKey(init.buyer).rawPublicKey()).toString("hex"), 10_000_000n);
  ledger.setModuleApproval(init.buyer, V2_TESTNET.channelsContractId, true);
  const directory = await new MockDirectory().start();
  t.after(() => directory.close());
  let resume!: () => void;
  const hold = new Promise<void>(resolve => { resume = resolve; });
  const seller = await new MockSeller(ledger, {
    mode: "direct", e2ee: true,
    offering: { service_id: model, aliases: ["starcast/local/" + model], pricing_nusd: {
      input: 0, cache_read: 0, cache_write: 0, output: 1000, long_context_threshold: 0,
    } },
    script: () => ({ deltas: say("simulated", " reply"), hold, holdBefore: 1 }),
  }).start();
  directory.sellers.push(seller);
  t.after(() => seller.close());
  const candidates = await new DirectoryDiscoveryAdapter(directory.url, { allowLocalEndpoints: true }).query({});
  const selection = syntheticSelection(candidates, { max_turn_stroops: "1000", max_output_tokens: 100 });
  fs.writeFileSync(path.join(cwd, "starcast-selection.json"), JSON.stringify(selection));
  const create = async (project: string, limit: string) => {
    const file = project + ".invite";
    await run("workspace", "create", "--project", project, "--daily-stroops", limit, "--owner", "owner", "--out", file);
    return readPrivateFile(path.join(cwd, file));
  };
  const alphaInvite = await create("alpha", "1000");
  const betaInvite = await create("beta", "2000");
  const db = new MarketStore({ root, gateway: true });
  t.after(() => db.close());
  const journal = new BudgetJournal(db, selection);
  const service = await start(cwd, ledger, directory.url);
  const { manage, chat } = http(service.base);
  const issue = async (actor: string) => await manage(actor, "tools/issue", {
    selection_id: selection.selection_id, client: "curl",
  }) as { id: string; tool_token: string };
  const logs: string[] = [];
  const privateValues = [prompt, answer, readPrivateFile(path.join(root, "client.key")),
    readPrivateFile(path.join(root, "market-v1.key")), alphaInvite, betaInvite];
  const checkPrivate = (value: unknown) => {
    const text = JSON.stringify(value);
    assert.ok(privateValues.every(secret => !text.includes(secret)), "private data escaped into exported metadata");
    assert.ok(!/request_hash|response_hash|voucher|reserve_nonce|"sig"|"verifier"|"authorization"/.test(text));
  };
  let alpha: string, beta: string, member: string;
  let first: string, second: string, last: string;
  let a: Awaited<ReturnType<typeof issue>>, b: typeof a, removed: typeof a;
  try {
    alpha = (await manage(alphaInvite, "accept", {})).member_token as string;
    beta = (await manage(betaInvite, "accept", {})).member_token as string;
    const invite = (await manage(beta, "invite", { role: "developer", name: "worker" })).invite as string;
    member = (await manage(invite, "accept", {})).member_token as string;
    a = await issue(alpha);
    const competing = await issue(alpha);
    b = await issue(beta);
    removed = await issue(member);
    privateValues.push(alpha, beta, invite, member, a.tool_token, competing.tool_token, b.tool_token, removed.tool_token);
    await manage(alpha, "tools/revoke", { id: b.id }, 403);
    await manage(alpha, "budget", { daily_stroops: "1001" }, 400);
    const response = await chat(a.tool_token);
    assert.equal(response.status, 200);
    // This hold is the full 1,000 stroops. A separate tool in the same project cannot reserve it again.
    await refused(await chat(competing.tool_token), 429);
    // Once dispatched, a request can still be billed. Remove this worker before it leaves.
    const wait = pauseBeforeDispatch(directory, journal, removed.id);
    const queued = chat(removed.tool_token);
    try {
      await wait.started();
      assert.equal(seller.requests.length, 1);
      await manage(beta, "remove", { name: "worker" });
    } finally { wait.release(); }
    await refused(await queued, 401);
    resume();
    first = await stream(response);
    second = await stream(await chat(b.tool_token));
    await until(() => seller.paidStroops === 100n, "two authenticated vouchers");
    assert.equal(seller.requests.length, 2);
    const alphaView = await manage(alpha, "activity");
    const betaView = await manage(beta, "activity");
    for (const view of [alphaView, betaView]) checkPrivate(view);
    assert.ok(!JSON.stringify(alphaView).includes(b.id) && !JSON.stringify(betaView).includes(a.id));
    assert.ok(!JSON.stringify(alphaView).includes(second) && !JSON.stringify(betaView).includes(first));
    assert.ok(journal.activity(localOperator("beta")).some(row => row.tool_id === removed.id && row.billing === "released"));
  } finally { resume(); logs.push(await service.stop()); }

  // Crash an isolated process with an outstanding hold. Keep the same disk state, wallet and port.
  const port = new URL(service.base).port;
  const interrupted = await start(cwd, ledger, directory.url, port);
  const wait = pauseBeforeDispatch(directory, journal, b.id);
  const pending = http(interrupted.base).chat(b.tool_token).then(() => "answered", () => "disconnected");
  try { await wait.started(); }
  finally {
    try { await interrupted.crash(); }
    finally { wait.release(); }
  }
  assert.equal(await pending, "disconnected");
  const restarted = await start(cwd, ledger, directory.url, port);
  try {
    const next = http(restarted.base);
    const recovery = ["activity", "reconcile", "--project", "beta"];
    const preview = JSON.parse(await run(...recovery));
    assert.equal(preview.applied, false);
    assert.equal(preview.releasable.length, 1);
    assert.equal(preview.releasable[0].reason, "never_dispatched");
    assert.equal(preview.releasable[0].maximum_stroops, "1000");
    // A preview cannot increase the available budget. Only an authorized release can.
    await refused(await next.chat(b.tool_token), 429);
    assert.deepEqual(JSON.parse(await run(...recovery, "--consent")), { ...preview, applied: true });
    const diagnosis = JSON.parse(await run("diagnose", "--port", new URL(restarted.base).port,
      "--profile", "./starcast-selection.json", "--client", "curl"));
    assert.equal(diagnosis.no_spend, true);
    assert.ok(diagnosis.wallet.address === init.buyer.slice(0, 6) + "…" + init.buyer.slice(-5));
    assert.equal(diagnosis.wallet.signer_location, "customer_gateway");
    assert.equal(diagnosis.proxy.buyer_gateway, true);
    assert.equal(diagnosis.proxy.encryption, "required");
    assert.equal(diagnosis.proxy.secrets, "block");
    assert.equal(diagnosis.directory.eligible, 1);
    assert.equal(seller.requests.length, 2);
    await next.manage(member, "status", undefined, 403);
    await refused(await next.chat(removed.tool_token), 401);
    await refused(await next.chat(a.tool_token), 429);
    last = await stream(await next.chat(b.tool_token));
    await until(() => seller.paidStroops === 150n, "voucher after restart");
    assert.equal(seller.requests.length, 3);
    assert.equal(seller.e2eeHeaders.length, 3);
    assert.equal(seller.channels.size, 1);
    assert.ok(seller.receipts.every(receipt => verifyReceipt(receipt)));
  } finally { logs.push(await restarted.stop()); }

  checkPrivate(logs);
  for (const log of logs) {
    assert.ok(log.includes("starcast gateway diagnose --state-dir"));
    assert.ok(log.includes("starcast gateway vault close --state-dir"));
  }
  assert.equal(fs.readdirSync(path.join(root, "running")).length, 0);
  const status = await run("vault", "status");
  assert.ok(status.includes(init.buyer) && status.includes(seller.receipts[0].channel_id));
  checkPrivate(status);
  const reconciliation = JSON.parse(await run("activity", "reconcile", "--project", "beta"));
  assert.deepEqual(reconciliation, { applied: false, still_pending: 0, releasable: [] });
  for (const [project, other, ids] of [
    ["alpha", [b.id, removed.id, second, last], [first]], ["beta", [a.id, first], [second, last]],
  ] as const) {
    const projectArgs = ["--project", project];
    const metadata = JSON.parse(await run("activity", "export", ...projectArgs));
    assert.ok(metadata.attempts.every((row: { project: string }) => row.project === project));
    const checked = metadata.attempts.filter((row: { billing: string }) => row.billing === "checked");
    assert.equal(checked.length, ids.length);
    assert.ok(checked.every((row: { request_id: string; project: string; actual_stroops: string }) =>
      row.project === project && ids.includes(row.request_id) && row.actual_stroops === "50"));
    const audit = JSON.parse(await run("activity", "audit", ...projectArgs));
    const support = JSON.parse(await run("activity", "support", ...projectArgs));
    assert.equal(support.attempts.length, metadata.attempts.length);
    assert.ok(support.attempts.every((row: Record<string, unknown>) =>
      ["tool_id", "request_id", "project", "channel_id", "usage"].every(k => !(k in row))));
    const csv = await run("activity", "export", ...projectArgs, "--format", "csv");
    const [header, ...records] = csv.trimEnd().split(/\r?\n/);
    const fields = header.split(",");
    assert.equal(records.length, metadata.attempts.length);
    for (const record of records) {
      const values = record.split(",");
      assert.equal(values[fields.indexOf("project")], JSON.stringify(project));
      for (const field of ["channel_reserve_stroops", "incremental_lock_stroops"]) {
        assert.equal(values[fields.indexOf(field)], '""');
      }
    }
    const exported = [metadata, audit, support, csv];
    checkPrivate(exported);
    const serialized = JSON.stringify(exported);
    assert.ok(other.every(id => !serialized.includes(id)));
    const receipts: { receipt: SignedReceipt }[] = JSON.parse(await run("activity", "export", "--proof", ...projectArgs)).receipts;
    assert.equal(receipts.length, ids.length);
    assert.ok(receipts.every(({ receipt }) => ids.includes(receipt.request_id) && verifyReceipt(receipt)));
    assert.ok(metadata.attempts.every((row: Record<string, unknown>) =>
      ["channel_id", "seq", "cumulative_stroops", "incremental_lock_stroops", "channel_reserve_stroops"].every(k => row[k] === null)),
      "a project metadata export must omit shared channel counters");
  }
  await deliveries(db, cwd, checkPrivate);
});
