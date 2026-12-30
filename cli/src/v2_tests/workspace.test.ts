import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Keypair } from "@stellar/stellar-sdk";
import { BudgetJournal } from "../v2_journal.js";
import { MarketStore, readPrivateFile } from "../v2_market_store.js";
import { startV2Proxy } from "../v2_proxy.js";
import { DirectoryDiscoveryAdapter } from "../v2_router.js";
import { type Role, Workspace, localOperator } from "../v2_workspace.js";
import { Market, say } from "./market.js";
import { SAMPLE, syntheticSelection, tempRoot } from "./strict_market.js";

test("gateway init creates a separate identity without network or imported credentials", async (t) => {
  const home = tempRoot(t);
  const dir = path.join(home, "gateway");
  const entry = fileURLToPath(new URL("../index.js", import.meta.url));
  const invoke = (env: NodeJS.ProcessEnv, ...args: string[]) => promisify(execFile)(process.execPath, [entry, ...args], {
    env: { PATH: process.env.PATH, HOME: home, STARCAST_STATE_DIR: home, ...env }, timeout: 20_000,
  });
  const init = ["gateway", "init", "--state-dir", dir];
  const personal = Keypair.random();
  await assert.rejects(invoke({ STARCAST_WALLET_SECRET: personal.secret() }, ...init), /No personal wallet/);
  await assert.rejects(invoke({ STARCAST_ASSET_CODE: "other" }, ...init), /Testnet wallet/);
  assert.ok(!fs.existsSync(dir));
  const result = await invoke({}, ...init);
  const marker = JSON.parse(result.stdout);
  assert.equal(marker.funded, false);
  assert.notEqual(marker.buyer, personal.publicKey());
  const key = readPrivateFile(path.join(dir, "client.key"));
  assert.equal(Keypair.fromSecret(key).publicKey(), marker.buyer);
  assert.ok(!(result.stdout + result.stderr).includes(key));
  await assert.rejects(invoke({}, ...init), /new, separate/);
  await assert.rejects(invoke({ STARCAST_STATE_DIR: dir }, "vault", "status"), /No personal wallet/);
  const invite = path.join(home, "invite");
  const member = path.join(home, "owner");
  await invoke({}, "gateway", "workspace", "create", "--state-dir", dir, "--project", "build",
    "--owner", "alex", "--daily-stroops", "60000", "--out", invite);
  const joined = await invoke({}, "gateway", "workspace", "accept", "--state-dir", dir,
    "--invite-file", invite, "--out", member);
  assert.ok(!joined.stdout.includes(readPrivateFile(member)));
  const { stdout } = await invoke({}, "gateway", "workspace", "list", "--state-dir", dir, "--member-file", member);
  assert.equal(JSON.parse(stdout).members[0].name, "alex");
  assert.ok(!stdout.includes(readPrivateFile(member)));
});

test("gateway shares a dedicated signer without crossing project scopes, budgets or provisioning credentials", async (t) => {
  const root = tempRoot(t);
  const db = new MarketStore({ root, initializeFor: "gateway-test", gateway: true });
  const market = await Market.open(undefined, [{
    e2ee: true, offering: { pricing_nusd: {
      input: 0, cache_read: 0, cache_write: 0, output: 1000, long_context_threshold: 0,
    } },
    script: () => ({ deltas: say("x".repeat(2000)), usage: { output_tokens: 2000 } }),
  }]);
  const candidates = await new DirectoryDiscoveryAdapter(market.directory.url, { allowLocalEndpoints: true }).query({});
  const profile = syntheticSelection(candidates, { max_turn_stroops: "60000", max_output_tokens: 6000 });
  const journal = new BudgetJournal(db, profile);
  const ws = journal.workspace;
  const channels = market.buyerChannels({ onChecked: (r) => journal.checked(r), proactiveTopUp: false });
  const router = market.router({ journal, channels, requireE2ee: true });
  const proxy = await startV2Proxy({ port: 0, router });
  t.after(async () => { await proxy.shutdown(); await market.close(); db.close(); });
  const alphaInvite = ws.create("alpha", "60000", "alice");
  const betaInvite = ws.create("beta", "60000", "bob");
  const call = async (token: string, route: string, body?: unknown, status = 200) => {
    const response = await fetch(proxy.baseUrl + "/v1/" + route, {
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      ...body === undefined ? {} : { method: "POST", body: JSON.stringify(body) },
    });
    assert.equal(response.status, status, route);
    return response.json();
  };
  const accepted = await call(alphaInvite, "workspace/accept", {}) as { member_token: string };
  const alice = accepted.member_token;
  const bob = ws.respond(betaInvite, true)!;
  await call(alphaInvite, "workspace/accept", {}, 403);
  await call(alice, "chat/completions", SAMPLE, 401);
  await call(alice, "workspace/tools/issue", { project: "beta", client: "curl", selection_id: profile.selection_id }, 403);
  await call(alice, "workspace/budget", { daily_stroops: "60001" }, 400);
  const assignment = { client: "curl", selection_id: profile.selection_id };
  const issue = async (owner: string) => call(owner, "workspace/tools/issue", assignment) as
    Promise<{ id: string; tool_token: string }>;
  const listing = market.sellers[0].offering;
  market.sellers[0].offering = { ...listing, max_output_tokens: 2 };
  await call(alice, "workspace/tools/issue", assignment, 403);
  assert.deepEqual(await call(alice, "workspace/tools"), { tools: [] });
  market.sellers[0].offering = listing;
  const alpha = await issue(alice);
  const beta = await issue(bob);
  await call(alpha.tool_token, "workspace/tools/issue", assignment, 403);
  await call(alpha.tool_token, "workspace/withdraw", {}, 403);
  await call(alice, "workspace/tools/rotate", { id: beta.id }, 403);
  const request = { ...SAMPLE, max_tokens: 6000 };
  await call(alpha.tool_token, "chat/completions", request);
  const alphaSecond = await issue(alice);
  await call(alphaSecond.tool_token, "chat/completions", request, 429);
  await call(beta.tool_token, "chat/completions", request);
  const activity = await call(bob, "workspace/activity") as { attempts: { project: string; cumulative_stroops: string | null }[] };
  assert.equal(activity.attempts.length, 1);
  assert.equal(activity.attempts[0].project, "beta");
  assert.equal(activity.attempts[0].cumulative_stroops, null);
  assert.ok(!JSON.stringify(activity).includes(alpha.id));
  const audit = await call(bob, "workspace/audit") as { events: { id: number }[] };
  assert.deepEqual(audit.events.map((row) => row.id), audit.events.map((_, i) => audit.events.length - i));
  assert.ok(!JSON.stringify(audit).includes(alpha.id));
  assert.throws(() => journal.proofs(ws.actor(alice)), /outside/);
  assert.equal(market.sellers[0].requests.length, 2);
  assert.equal(journal.balances(ws.authenticate(alpha.tool_token).tool).authority.remaining, 60000n);
  for (const role of ["analyst", "support", "finance", "seller"] as Role[]) {
    const member = ws.respond(ws.invite(ws.actor(alice), "reader-" + role, role), true)!;
    await call(member, "workspace/tools/issue", assignment, 403);
    await call(member, "workspace/invite", { name: "forbidden", role: "developer" }, 403);
    await call(member, "workspace/activity", undefined, role === "seller" ? 403 : 200);
    await call(member, "workspace/budget", { daily_stroops: "55000" }, role === "finance" ? 200 : 403);
  }
  const dev = ws.respond(ws.invite(ws.actor(alice), "dev", "developer"), true)!;
  const mine = await issue(dev);
  await call(dev, "workspace/tools/revoke", { id: alpha.id }, 403);
  await call(dev, "workspace/tools/issue", { ...assignment, owner: "alice" }, 403);
  const own = await call(dev, "workspace/tools") as { tools: { id: string }[] };
  assert.deepEqual(own.tools.map(({ id }) => id), [mine.id]);
  await call(alice, "workspace/remove", { name: "alice" }, 403);
  await call(alice, "workspace/remove", { name: "alice", transfer_to: "dev" });
  await call(alpha.tool_token, "chat/completions", request, 401);
  await call(alice, "workspace/status", undefined, 403);
  await call(dev, "workspace/members");
  assert.ok(journal.audit(ws.actor(dev)).some((r) => r.kind === "ownership_transferred"));
  assert.equal(journal.activity(ws.actor(dev)).length, 1);
  ws.updateProject(ws.actor(dev), null);
  await call(mine.tool_token, "chat/completions", request, 401);
  assert.equal(journal.activity(localOperator("alpha")).length, 1);
  assert.ok(ws.authenticate(beta.tool_token));
});

test("expired and declined invitations cannot be replayed, removed members cannot use queued credentials", async (t) => {
  const db = new MarketStore({ root: tempRoot(t), initializeFor: "gateway-test", gateway: true });
  t.after(() => db.close());
  let now = Date.now();
  const ws = new Workspace(db, () => now);
  const invite = ws.create("demo", "1", "owner");
  now += 86_400_001;
  assert.throws(() => ws.respond(invite, true));
  const operator = localOperator("demo");
  const declined = ws.invite(operator, "owner", "owner");
  assert.equal(ws.respond(declined, false), null);
  assert.throws(() => ws.respond(declined, true));
  const token = ws.respond(ws.invite(operator, "owner", "owner"), true)!;
  const member = ws.actor(token);
  const next = ws.respond(ws.invite(member, "next", "developer"), true)!;
  ws.remove(member, member.name, "next");
  assert.throws(() => ws.actor(token));
  assert.throws(() => ws.assert(member, ["owner"]));
  assert.equal(ws.actor(next).role, "owner");
});
