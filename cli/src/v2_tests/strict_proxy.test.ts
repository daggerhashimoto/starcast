import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { codingClientLaunch } from "../v2_clients.js";
import { BudgetJournal } from "../v2_journal.js";
import { CLIENT_NAMES, ENDPOINTS, clientRequirements } from "../v2_market.js";
import { MarketStore } from "../v2_market_store.js";
import { verifyReceipt } from "../v2_protocol.js";
import { parsePrice } from "../v2_proxy.js";
import { sampleRequest } from "../v2_sample.js";
import { localOperator } from "../v2_workspace.js";
import { PRICING, say, until } from "./market.js";
import { SAMPLE, strictMarket } from "./strict_market.js";

test("decimal price ceilings are exact down to one nanodollar per token", () => {
  assert.equal(parsePrice("1.001", "limit"), 1001);
  assert.equal(parsePrice(".01000", "limit"), 10);
  for (const invalid of ["", "1.0011", "1e308", "9999999999999.999"]) {
    assert.throws(() => parsePrice(invalid, "limit"));
  }
});

for (const client of CLIENT_NAMES) {
  test(client + " scoped protocol streams terminal usage and required tool continuation", async (t) => {
    const { tools, protocol } = clientRequirements(client);
    const { profile, post, activity } = await strictMarket(t, [{
      offering: { protocols: [protocol], supports_tools: true },
      script: (r) => r.tool_choice && typeof r.tool_choice === "object"
        ? { deltas: [{ type: "delta", tool_call: { index: 0, name: "starcast_check", id: "sample", arguments: "{}" } }],
            finish: "tool_calls" } : { deltas: say("ready") },
    }], { protocol, required: { tools, reasoning: false, verified_tee: false, encrypted: true } }, client);
    const stream = async (callId?: string) => {
      const reply = await post({
        ...sampleRequest(profile, callId), stream: true,
        ...(protocol === "openai-chat" ? { stream_options: { include_usage: true } } : {}),
      }, {}, ENDPOINTS[protocol]);
      const body = await reply.text();
      assert.equal(reply.status, 200, body);
      assert.equal(reply.headers.get("x-starcast-e2ee"), "1");
      assert.match(body, /"usage":\{/);
      if (protocol === "openai-chat") {
        assert.match(body, /"completion_tokens":5/);
        assert.match(body, /data: \[DONE\]/);
      } else if (protocol === "openai-responses") {
        assert.match(body, /response.completed/);
        assert.match(body, /"output_tokens":5/);
      } else {
        assert.match(body, /event: message_stop/);
        assert.match(body, /"output_tokens":5/);
      }
      return body;
    };
    const first = await stream();
    if (tools) assert.match(first, /starcast_check/);
    assert.match(tools ? await stream("sample") : first, /ready/);
    assert.equal(activity().length, tools ? 2 : 1);
    assert.ok(activity().every((row) => row.billing === "checked" && row.delivery === "complete"));
  });
}

test("coding clients only receive scoped credentials in the child environment and use compatible settings", async t => {
  const base = "http://127.0.0.1:8787";
  const placeholder = "test-placeholder";
  const { profile } = await strictMarket(t, [{}, {}], { max_output_tokens: 400 });
  const codex = codingClientLaunch("codex", profile, base + "/v1", placeholder);
  assert.equal(codex.env.STARCAST_TOOL, placeholder);
  assert.ok(!codex.args.join(" ").includes(placeholder));
  assert.ok(codex.args.includes('web_search="disabled"') && codex.args.includes('model_reasoning_summary="none"'));
  assert.match(codex.args.join(" "), /request_max_retries=0,stream_max_retries=0/);
  assert.ok(codex.args.some(a => a.includes(`"X-Starcast-Seller"="${profile.sellers[0].seller_id}"`)));
  assert.ok(codingClientLaunch("codex", { ...profile, required: { ...profile.required, reasoning: true } },
    base + "/v1", placeholder).args.includes('model_reasoning_effort="medium"'));
  for (const reasoning of [true, false]) {
    const cli = codingClientLaunch("claude-code", { ...profile, required: { ...profile.required, reasoning } }, base, placeholder);
    assert.equal(cli.env.ANTHROPIC_CUSTOM_HEADERS, "X-Starcast-Seller: " + profile.sellers[0].seller_id);
    assert.equal(cli.env.ANTHROPIC_AUTH_TOKEN, placeholder);
    assert.equal(cli.env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, "400");
    assert.equal(cli.env.CLAUDE_CODE_EFFORT_LEVEL, reasoning ? "high" : "unset");
    assert.equal(cli.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    assert.equal(cli.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS, "1");
    assert.deepEqual(cli.args, ["--bare", "--model", SAMPLE.model]);
  }
  assert.throws(() => codingClientLaunch("codex", {
    ...profile, sellers: [{ ...profile.sellers[0], seller_id: "malformed" }, profile.sellers[1]],
  }, base, placeholder));
});

const group = {
  type: "namespace", name: "goals", description: "Goal operations",
  tools: [{ type: "function", name: "read", description: "Read the goal", parameters: { type: "object" }, strict: false }],
};
const codexBody = {
  model: SAMPLE.model, input: "Read this", tools: [group, { type: "function", name: "read" }],
  client_metadata: { turn_id: "local-turn-identifier" }, prompt_cache_key: "local-cache-identifier",
  include: ["reasoning.encrypted_content"], store: false, parallel_tool_calls: true,
};
const codexProfile = {
  protocol: "openai-responses", required: { tools: true, reasoning: false, verified_tee: false, encrypted: true },
} as const;

test("Responses namespaces survive forced calls, streamed events and a continuation without client identifiers", async t => {
  const { post, market, activity } = await strictMarket(t, [{
    offering: { protocols: [codexProfile.protocol], supports_tools: true },
    script: r => typeof r.tool_choice === "object" ? {
      deltas: [{ type: "delta", tool_call: { index: 0, name: r.tool_choice.name, id: "call_fixture", arguments: "{}" } }],
      finish: "tool_calls",
    } : { deltas: say("done") },
  }], codexProfile, "codex");
  const call = { type: "function", namespace: "goals", name: "read" };
  const path = ENDPOINTS[codexProfile.protocol];
  const whole = await post({ ...codexBody, tool_choice: call }, {}, path);
  assert.equal(whole.status, 200);
  const item = (await whole.json() as { output: { namespace: string; name: string; call_id: string }[] }).output[0];
  assert.equal(item.namespace, "goals");
  assert.equal(item.name, "read");
  const streamed = await post({ ...codexBody, stream: true, tool_choice: call }, {}, path);
  assert.equal(streamed.status, 200);
  const events = (await streamed.text()).split("\n").filter(l => l.startsWith("data: ")).map(l => JSON.parse(l.slice(6)));
  for (const type of ["response.output_item.added", "response.output_item.done", "response.completed"]) {
    const event = events.find(e => e.type === type);
    const fn = event.item ?? event.response.output[0];
    assert.equal(fn.namespace, "goals");
    assert.equal(fn.name, "read");
    assert.equal(fn.call_id, "call_fixture");
  }
  const follow = await post({ ...codexBody, input: [
    { role: "user", content: "Read this" }, item, { type: "function_call_output", call_id: item.call_id, output: "done" },
  ] }, {}, path);
  assert.equal(follow.status, 200);
  await follow.json();
  const requests = market.sellers[0].requests;
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[0].tools?.map(f => f.name), ["ns5_goals_read", "read"]);
  assert.equal(requests[0].tools?.[0].description, "Goal operations\nRead the goal");
  assert.deepEqual(requests[0].tool_choice, { name: "ns5_goals_read" });
  assert.equal(requests[0].max_output_tokens, 128, "the profile limits replies without an explicit max");
  assert.deepEqual(requests[2].messages[1].content, [
    { type: "tool_call", name: "ns5_goals_read", id: "call_fixture", arguments: "{}" },
  ]);
  assert.doesNotMatch(JSON.stringify([requests, activity()]), /local-(turn|cache)-identifier/);
});

test("ambiguous and unsupported namespaces or structured client settings never open a channel", async t => {
  const { post, market, activity } = await strictMarket(t, [{
    offering: { protocols: [codexProfile.protocol], supports_tools: true },
  }], codexProfile, "codex");
  for (const fields of [
    { tools: [group, { type: "function", name: "ns5_goals_read" }] }, { tools: [group, group] },
    { tools: [{ ...group, tools: [] }] }, { tools: [{ ...group, defer_loading: true }] },
    { tools: [{ ...group, tools: [{ type: "web_search" }] }] },
    { tools: [{ ...group, tools: [{ ...group.tools[0], defer_loading: true }] }] },
    { tools: [{ ...group, name: "x".repeat(128) }] },
    { tools: [{ ...group, description: "x".repeat(32769), tools: Array(32).fill(group.tools[0]) }] },
    { tool_choice: { type: "function", namespace: "different", name: "read" } },
    { tool_choice: { type: "function", name: "ns5_goals_read" } },
    { client_metadata: { option: {} } }, { client_metadata: ["local"] }, { prompt_cache_key: "x".repeat(257) },
  ]) {
    const res = await post({ ...codexBody, ...fields }, {}, ENDPOINTS[codexProfile.protocol]);
    assert.equal(res.status, 400, await res.text());
  }
  assert.equal(market.sellers[0].requests.length, 0);
  assert.equal(market.sellers[0].reserves.size, 0);
  assert.equal(activity().length, 0);
});

test("scoped proxy checks two encrypted turns, exports only selected evidence and detects replay", async (t) => {
  const { market, issued, post, activity, journal, owner, root } = await strictMarket(t);
  const prompt = { ...SAMPLE, messages: [{ role: "user", content: "Private test string " + issued.secret }] };
  const response = await post(prompt, { "idempotency-key": "task-1" });
  assert.equal(response.status, 200, await response.text());
  assert.equal(response.headers.get("x-starcast-e2ee"), "1");
  const id = response.headers.get("x-starcast-request");
  assert.equal(activity()[0].request_id, id);
  assert.equal((await post(prompt, { "idempotency-key": "task-1" })).status, 422);
  assert.equal((await post(SAMPLE, { "idempotency-key": "task-1" })).status, 422);
  assert.equal((await post(SAMPLE)).status, 200);
  const rows = activity();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.seq, row.actual_stroops, row.cumulative_stroops, row.delivery]),
    [["2", "70", "140", "complete"], ["1", "70", "70", "complete"]]);
  assert.equal(rows[0].channel_id, rows[1].channel_id);
  assert.equal(rows[1].incremental_lock_stroops, "5000000");
  assert.equal(rows[0].incremental_lock_stroops, "0");
  assert.equal(market.sellers[0].requests.length, 2);
  assert.ok(!JSON.stringify(market.sellers[0].requests).includes(issued.secret));
  const proof = journal.proofs(owner);
  assert.ok(proof.receipts.every((entry) => verifyReceipt(entry.receipt)));
  assert.equal(proof.receipts.length, 2);
  const rawDb = fs.readFileSync(path.join(root, "market-v1", "authority.sqlite"));
  assert.ok(!rawDb.includes(proof.receipts[0].receipt.sig));
  for (const text of [issued.secret, "Private test string", "Hello there"]) {
    assert.ok(!JSON.stringify([rows, proof, journal.audit(owner)]).includes(text));
    assert.ok(!rawDb.includes(text));
  }
  assert.doesNotMatch(JSON.stringify(rows), /request_hash|response_hash|voucher|reserve_nonce|"sig"/);
  assert.equal(journal.forgetEvidence(owner, Date.now() + 1), 2);
  assert.equal(journal.proofs(owner).receipts.length, 0);
  assert.equal(activity()[0].actual_stroops, "70");
});

test("strict scopes exclude unknown and incompatible requests before opening a channel", async (t) => {
  const { market, post, issued, proxy, activity } = await strictMarket(t);
  const requests = [
    post(SAMPLE, { authorization: "" }),
    post(SAMPLE, { origin: "https://other.example" }),
    post(SAMPLE, {}, "/v1/messages"),
    post(SAMPLE, {}, "/v1/vault"),
    post(SAMPLE, {}, "/v1/tools"),
    post({ ...SAMPLE, model: "qwen" }),
    post({ ...SAMPLE, model: SAMPLE.model.toUpperCase() }),
    post({ ...SAMPLE, max_tokens: 200 }),
    post({ ...SAMPLE, max_tokens: 128, max_completion_tokens: 100 }),
    post({ ...SAMPLE, tools: [{ type: "function", function: { name: "example" } }] }),
    post({ ...SAMPLE, tools: [{ type: "web_search_preview" }] }),
    post({ ...SAMPLE, reasoning_effort: "high" }),
    post({ ...SAMPLE, stream: true, stream_options: { include_usage: "no" } }),
    post({ ...SAMPLE, stream: true, stream_options: { extra: true } }),
    post({ ...SAMPLE, store: "true" }),
    post({ ...SAMPLE, parallel_tool_calls: true }),
    post({ ...SAMPLE, required_region: "EU" }),
    post(SAMPLE, { "x-starcast-test": "yes" }),
    post(SAMPLE, { "x-starcast-mode": "tee_only" }),
    post(SAMPLE, { "x-max-price-output": "0.1" }),
    post(SAMPLE, { "x-starcast-seller": "b".repeat(64) }),
  ];
  for (const result of await Promise.all(requests)) {
    assert.ok(result.status >= 400, await result.text());
  }
  assert.equal(market.sellers[0].requests.length, 0);
  assert.equal(market.sellers[0].channels.size, 0);
  assert.equal(activity().length, 0);
  const headers = { authorization: "Bearer " + issued.secret };
  const models = await fetch(proxy.baseUrl + "/v1/models", { headers });
  const list = (await models.json()) as { data: { id: string; starcast: { max_output_tokens: number } }[] };
  assert.deepEqual(list.data.map((m) => m.id), [SAMPLE.model]);
  assert.equal(list.data[0].starcast.max_output_tokens, 128);
  assert.ok(!("cheapest_pricing_nusd" in list.data[0].starcast));
  const health = await fetch(proxy.baseUrl + "/health", { headers });
  assert.doesNotMatch(await health.text(), /channel|buyer|spend|seller/);
});

test("scoped model discovery applies listener ceilings and checked-seller exclusions", async (t) => {
  const { market, router, journal } = await strictMarket(t);
  assert.equal((await router.offerings()).length, 1);
  assert.deepEqual(await market.router({ journal, mode: "tee_only" }).offerings(), []);
  assert.deepEqual(await market.router({ journal, maxPriceInputNusd: 249 }).offerings(), []);
  assert.deepEqual(await market.router({ journal, maxPriceOutputNusd: 999 }).offerings(), []);
  router.breaker.ban(market.sellers[0].id);
  assert.deepEqual(await router.offerings(), []);
});

for (const protocol of ["openai-responses", "anthropic-messages"] as const) {
  test(protocol + " refuses unrepresentable nested controls before dispatch", async (t) => {
    const { profile, market, post, activity } = await strictMarket(t, [
      { offering: { protocols: [protocol], supports_reasoning: true, supports_tools: true } },
    ], { protocol, required: { tools: true, reasoning: false, verified_tee: false, encrypted: true } },
      protocol === "openai-responses" ? "codex" : "anthropic");
    const options = protocol === "openai-responses"
      ? [{ include: ["web_search_call.action.sources"] }, { text: { verbosity: "low" } }, { reasoning: { summary: "auto" } }]
      : [{ thinking: { type: "enabled", budget_tokens: 12 } }, { output_config: { extra: true } }];
    for (const option of options) {
      const response = await post({ ...sampleRequest(profile), ...option }, {}, ENDPOINTS[protocol]);
      assert.equal(response.status, 400, await response.text());
    }
    assert.deepEqual(activity(), []);
    assert.equal(market.sellers[0].requests.length, 0);
  });
}

test("a changed processor, expired profile, disappeared seller or failed refresh never replaces consent", async (t) => {
  const { market, post } = await strictMarket(t);
  const seller = market.sellers[0];
  const original = seller.offering;
  for (const changes of [
    { aliases: ["starcast/hosted/other/foo"] },
    { pricing_nusd: { ...PRICING, input: 201 } },
    { supports_tools: true },
    { service_id: "new" },
  ]) {
    seller.offering = { ...original, ...changes };
    assert.equal((await post()).status, 422);
  }
  seller.offering = original;
  assert.equal((await post()).status, 200);
  market.directory.isDown = true;
  assert.equal((await post()).status, 503);
  assert.equal(seller.requests.length, 1);
});

test("rotation and revocation take effect on a running proxy without resetting spent limits", async (t) => {
  const { post, owner, journal, issued } = await strictMarket(t);
  assert.equal((await post()).status, 200);
  const secret = journal.workspace.changeKey(owner, issued.id, true)!;
  assert.equal((await post()).status, 401);
  const principal = journal.workspace.authenticate(secret);
  assert.equal(journal.balances(principal.tool).tool.remaining, 99_930n);
  assert.equal((await post(SAMPLE, { authorization: "Bearer " + secret })).status, 200);
  journal.workspace.changeKey(owner, issued.id, false);
  assert.equal((await post(SAMPLE, { authorization: "Bearer " + secret })).status, 401);
  assert.equal(journal.balances(principal.tool).tool.remaining, 99_860n);
});

test("a coding key enforces its primary seller even if the client omits or changes the header", async t => {
  const { market, profile, post, proxy, issued, activity } = await strictMarket(t, [
    { offering: { supports_tools: true } }, { offering: { supports_tools: true } },
  ], { required: { tools: true, reasoning: false, encrypted: true, verified_tee: false } }, "cursor");
  const primary = market.sellers.find(s => s.id === profile.sellers[0].seller_id)!;
  const alternative = market.sellers.find(s => s !== primary)!;
  const models = async () => {
    const response = await fetch(proxy.baseUrl + "/v1/models", { headers: { authorization: "Bearer " + issued.secret } });
    assert.equal(response.status, 200);
    return (await response.json() as { data: { starcast: { pricing_by_seller: { seller_id: string }[] } }[] }).data;
  };
  assert.deepEqual((await models())[0].starcast.pricing_by_seller.map(x => x.seller_id), [primary.id]);
  assert.equal((await post(SAMPLE, { "x-starcast-seller": alternative.id })).status, 403);
  assert.equal(activity().length, 0);
  assert.equal((await post()).headers.get("x-starcast-seller"), primary.id);
  const next = { ...SAMPLE, messages: [
    ...SAMPLE.messages, { role: "assistant", content: "prior" }, { role: "user", content: "next" },
  ] };
  assert.equal((await post(next)).headers.get("x-starcast-seller"), primary.id);
  assert.equal(primary.requests.length, 2);
  primary.offering = { ...primary.offering, supports_tools: false };
  assert.deepEqual(await models(), []);
  assert.equal((await post()).status, 422);
  assert.equal(alternative.requests.length, 0);
  assert.equal(alternative.reserves.size, 0);
});

test("an explicit flexible route can switch on an authenticated refusal only, never with unpinned history", async (t) => {
  const { market, post, activity } = await strictMarket(t, [
    { script: () => ({ refuse: { status: 429, code: "overloaded" } }) },
    { offering: { pricing_nusd: { ...PRICING, input: 300 } } },
  ]);
  const ok = await post();
  assert.equal(ok.status, 200, await ok.text());
  assert.deepEqual(market.sellers.map((s) => s.requests.length), [0, 1]);
  assert.deepEqual(activity().map((row) => row.billing), ["checked", "released"]);
  const history = { ...SAMPLE, messages: [
    ...SAMPLE.messages, { role: "assistant", content: "prior" }, { role: "user", content: "next" },
  ] };
  assert.equal((await post(history)).status, 403);
  assert.equal((await post(history, { "x-starcast-seller": market.sellers[1].id })).status, 200);
});

test("an unsigned transport error cannot release a hold, switch seller or trigger an implicit replay", async (t) => {
  const { market, post, activity } = await strictMarket(t, [
    {}, { offering: { pricing_nusd: { ...PRICING, input: 300 } } },
  ]);
  market.directory.refuses = () => ({ status: 429, code: "overloaded" });
  assert.equal((await post()).status, 422);
  assert.equal((await post()).status, 422);
  assert.equal(market.directory.tapped.filter((tap) => tap.op === "infer").length, 1);
  assert.equal(activity()[0].billing, "unresolved");
});

test("an interrupted stream stays partial when a later request checks its unpaid receipt", async (t) => {
  const { market, post, journal, principal, activity } = await strictMarket(t, [
    { script: (_, n) => ({ deltas: say("First", " second"), loseReceipt: n === 1 }) },
  ]);
  const interrupted = await post({ ...SAMPLE, stream: true });
  const partial = await interrupted.text();
  assert.match(partial, /First/);
  assert.match(partial, /delivery_interrupted/);
  assert.equal(activity()[0].billing, "unresolved");
  assert.equal(activity()[0].delivery, "interrupted");
  const follow = await post({ ...SAMPLE, messages: [{ role: "user", content: "new request" }] });
  assert.equal(follow.status, 200, await follow.text());
  const first = activity().find((row) => row.seq === "1")!;
  assert.equal(first.delivery, "interrupted");
  assert.equal(first.billing, "checked");
  const checked = activity().filter((row) => row.billing === "checked");
  assert.equal(checked.length, 2);
  assert.equal(journal.balances(principal.tool).tool.held, 0n);
  assert.equal(journal.balances(principal.tool).tool.checked, 140n);
  await until(() => market.sellers[0].paidStroops === 140n, "both payments");
});

for (const holdBefore of [0, 1]) {
  test("abort " + (holdBefore ? "after" : "before") + " the first token preserves billing until recovery", async (t) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const { market, post, proxy, issued, activity, journal, principal } = await strictMarket(t, [{
      script: (_, n) => n === 1
        ? { deltas: say("first", " second"), hold, holdBefore, usage: { output_tokens: holdBefore } }
        : { deltas: say("ready") },
    }]);
    const seller = market.sellers[0];
    const controller = new AbortController();
    const pending = fetch(proxy.baseUrl + "/v1/chat/completions", {
      method: "POST", signal: controller.signal,
      headers: { authorization: "Bearer " + issued.secret, "content-type": "application/json" },
      body: JSON.stringify({ ...SAMPLE, stream: true }),
    }).catch(() => null);
    try {
      await until(() => seller.requests.length === 1, "seller execution");
      if (holdBefore) {
        const response = await pending;
        const reader = response!.body!.getReader();
        let data = "";
        while (!data.includes("first")) {
          const { done, value } = await reader.read();
          assert.equal(done, false);
          data += new TextDecoder().decode(value);
        }
      }
      controller.abort();
      await pending;
      await until(() => !!activity()[0]?.finished_at_ms && seller.receipts.length === 1, "seller cancellation");
      const stopped = activity()[0];
      assert.equal(stopped.delivery, holdBefore ? "interrupted" : "stopped");
      assert.equal(stopped.billing, "unresolved");
      assert.equal(stopped.reason, "cancelled");
      assert.equal(journal.balances(principal.tool).tool.held, BigInt(stopped.maximum_stroops));
      assert.equal(seller.requests.length, 1);
      const follow = await post({ ...SAMPLE, messages: [{ role: "user", content: "fresh" }] });
      assert.equal(follow.status, 200, await follow.text());
      const recovered = activity().find((r) => r.request_id === stopped.request_id)!;
      assert.equal(recovered.delivery, stopped.delivery);
      assert.equal(recovered.billing, "checked");
      assert.equal(journal.balances(principal.tool).tool.held, 0n);
      assert.equal(seller.requests.length, 2);
    } finally {
      controller.abort();
      release();
    }
  });
}

test("encryption failure cannot write a plain receipt, and metadata survives a restart", async (t) => {
  const { post, root, journal } = await strictMarket(t);
  journal.db.seal = () => { throw new Error("no crypto"); };
  assert.equal((await post()).status, 200);
  const db = new MarketStore({ root });
  try {
    const after = new BudgetJournal(db, null);
    assert.equal(after.activity(localOperator())[0].signed_proof_available, false);
    assert.equal(after.activity(localOperator())[0].actual_stroops, "70");
    assert.equal(after.proofs(localOperator()).receipts.length, 0);
  } finally { db.close(); }
});

test("a missing meter stays held through missing RPC evidence and releases once after a proved channel close", async (t) => {
  const { market, router, journal, owner, principal, post, activity } = await strictMarket(t, [{
    script: (_, n) => ({ deltas: say("ready"), ...n === 2 ? { errorAfter: 0 } : {} }),
  }]);
  assert.equal((await post()).status, 200);
  const stopped = await post({ ...SAMPLE, messages: [{ role: "user", content: "second" }] });
  assert.equal(stopped.status, 422);
  assert.equal(activity()[0].billing, "unresolved");
  const held = journal.balances(principal.tool).tool.held;
  assert.ok(held > 0n);
  assert.equal((await journal.reconcile(owner, market.buyer, true)).still_pending, 1);
  await router.channels.closeAll((url) => router.connect(url));
  const get = market.buyer.getChannel.bind(market.buyer);
  market.buyer.getChannel = async () => null;
  assert.equal((await journal.reconcile(owner, market.buyer, true)).still_pending, 1);
  market.buyer.getChannel = get;
  const review = await journal.reconcile(owner, market.buyer, false);
  assert.equal(review.releasable[0].reason, "closed_on_ledger");
  assert.equal(journal.balances(principal.tool).tool.held, held);
  await journal.reconcile(owner, market.buyer, true);
  assert.equal((await journal.reconcile(owner, market.buyer, true)).releasable.length, 0);
  assert.equal(journal.balances(principal.tool).tool.held, 0n);
  assert.equal(journal.balances(principal.tool).tool.checked, 70n);
  assert.equal(activity()[0].delivery, "stopped");
  assert.equal(market.sellers[0].requests.length, 2);
});

test("a fresh signed reply cannot reuse a previously paid sequence", async (t) => {
  const { journal, principal, post, activity } = await strictMarket(t, [{
    script: (_, n) => ({ deltas: say("ready"), bill: (r) => n === 1 ? r : { ...r, seq: "1" } }),
  }]);
  assert.equal((await post()).status, 200);
  assert.equal((await post()).status, 422);
  assert.equal(journal.balances(principal.tool).tool.checked, 70n);
  assert.equal(activity()[0].billing, "unresolved");
});
