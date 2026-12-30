/** The free relay's wire: what is asked, what is believed, and what a refusal says. */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { availableGuest } from "../src/components/relayWords.js";
import { Ed25519Signer } from "../src/lib/ed25519.js";
import { NetworkError, ReplyError } from "../src/lib/errors.js";
import {
  FreeRelay, type RelayEvent, type RelayRequest, isRelayId, readFreeQuota, readRelayInfo, signFreeProof, toRequestBody, utcDay,
} from "../src/lib/free_relay.js";
import { FakeRelay, type Frame, RELAY_MODEL, framesOf, toSse } from "./relay.js";
import { FakeTestnet, config } from "./testnet.js";

const server = () => {
  const net = new FakeTestnet();
  net.relay.isOn = true;
  return { net, relay: new FreeRelay(config, net.fetch) };
};
const [glm, llama] = (() => {
  const fake = new FakeRelay();
  fake.isOn = true;
  return readRelayInfo(fake.info()).models;
})() as [RelayRequest["model"], RelayRequest["model"]];

const ask = (change: Partial<RelayRequest> = {}): RelayRequest => ({
  model: glm, messages: [{ role: "user", content: "hi" }], maxTokens: 2_048, effort: null, search: false, proof: null, ...change,
});
const run = async (relay: FreeRelay, request = ask(), signal = new AbortController().signal) => {
  const events: RelayEvent[] = [];
  for await (const event of relay.infer(request, signal)) events.push(event);
  return events;
};
/** The error that these frames lead to. */
async function fails(edit: (frames: Frame[]) => Frame[]): Promise<ReplyError> {
  const { net, relay } = server();
  net.relay.edit = edit;
  const error = await run(relay).then(() => null, (err: unknown) => err);
  assert.ok(error instanceof ReplyError, String(error));
  return error;
}
const change = (event: string, fields: Record<string, unknown>) => (frames: Frame[]): Frame[] =>
  frames.map(([name, data]) => [name, name === event ? { ...data, ...fields } : data]);

describe("what the relay offers", () => {
  test("only free models, with what each gives a day", async () => {
    const { net, relay } = server();
    const { models, search } = await relay.getInfo();
    assert.deepEqual(search, { provider: "Self-hosted search (SearXNG)", privacyUrl: null });
    assert.deepEqual(models[0], {
      id: "relay:open-glm-4.7-flash", model: "open-glm-4.7-flash", name: RELAY_MODEL, contextTokens: 131_072,
      guest: { dailyTurns: 25, maxTokens: 2_048 }, wallet: { dailyTurns: 120, maxTokens: 4_096 },
      isUncensored: false, takesEffort: false, takesTools: true, canSearch: true,
    });
    // It takes no tools, and so cannot search.
    assert.deepEqual([models[1]!.isUncensored, models[1]!.canSearch], [true, false]);
    assert.ok(isRelayId(models[0]!.id) && !isRelayId("ab/open-glm-4.7-flash") && !isRelayId(null));
    net.relay.searches = false;
    assert.equal((await relay.getInfo()).models[0]!.canSearch, false);
    net.relay.isOn = false;
    assert.deepEqual((await relay.getInfo()).models, []);
  });

  test("an entry that makes no sense is left out, and the others stay", () => {
    const fake = new FakeRelay();
    fake.isOn = true;
    const info = fake.info();
    const [good] = info.models;
    const read = (...models: unknown[]) => readRelayInfo({ ...info, models }).models.map((model) => model.name);
    assert.deepEqual(
      read(null, { ...good, id: 5 }, { ...good, free_tier_enabled: false }, { ...good, max_context_tokens: "big" },
        { ...good, guest_daily_turns: 0, wallet_max_tokens: -1 }, { ...good, display_name: "A\u202E\nB" }, good),
      // The last one has the name of the one before it.
      ["A B"],
    );
    assert.deepEqual(readRelayInfo({ ...info, ready: false }).models, []);
    // It wants to see that a person asks, which this page cannot show it.
    const guarded = readRelayInfo({ ...info, free_tier: { ...info.free_tier, turnstile_required: true } }).models[0]!;
    assert.deepEqual([guarded.guest, guarded.wallet?.dailyTurns], [null, 120]);
    assert.throws(() => readRelayInfo("nonsense"));
  });

  test("only offers a guest model with replies left and respects the shared limit", () => {
    const models = [glm, llama];
    const open = { models, globalCapReached: false, quota: () => null };
    const empty = { mode: "guest" as const, turnsLeft: 0, searchesLeft: 0, isClosed: false };
    assert.equal(availableGuest(open), glm);
    assert.equal(availableGuest({ ...open, quota: model => model === glm ? empty : null }), llama);
    assert.equal(availableGuest({ ...open, quota: () => empty }), null);
    assert.equal(availableGuest({ ...open, models: [{ ...glm, guest: null }] }), null);
    assert.equal(availableGuest({ ...open, globalCapReached: true }), null);
  });

  test("the quota is that of whoever asks", async () => {
    const { net, relay } = server();
    assert.deepEqual(await relay.getQuota(glm, null), { mode: "guest", turnsLeft: 25, searchesLeft: 5, isClosed: false });
    const proof = await signFreeProof(await Ed25519Signer.random());
    await run(relay, ask({ proof }));
    assert.equal((await relay.getQuota(glm, proof))!.turnsLeft, 119);
    assert.equal((await relay.getQuota(glm, null))!.turnsLeft, 25);
    assert.equal(net.relay.requests[0]!.free_wallet_day, utcDay());
    for (const bad of [null, {}, { mode: "admin", turns_remaining: 5 }, { mode: "guest", turns_remaining: -1 }]) assert.equal(readFreeQuota(bad), null);
    await assert.rejects(signFreeProof(await Ed25519Signer.random(), "today"), RangeError);
  });
});

describe("a request", () => {
  test("says no more than it must", () => {
    assert.deepEqual(toRequestBody(ask({ search: true, effort: "high" })), {
      model: "open-glm-4.7-flash", messages: [{ role: "user", content: "hi" }], max_new_tokens: 2_048, free_tier: true,
    });
    assert.equal(toRequestBody(ask({ model: { ...glm, takesEffort: true }, effort: "high" })).reasoning_effort, "high");
  });

  test("turns the search off with a tool that may not be called, where the model takes tools", () => {
    const off = toRequestBody(ask());
    assert.equal(off.tool_choice, "none");
    assert.equal((off.tools as unknown[]).length, 1);
    assert.ok(!("tools" in toRequestBody(ask({ search: true }))));
    // One that takes none refuses them, and cannot search either.
    assert.ok(!("tools" in toRequestBody(ask({ model: llama }))));
  });
});

describe("a reply", () => {
  test("comes in pieces, with thoughts, steps and sources, and adds up", async () => {
    const { net, relay } = server();
    net.relay.answer = () => ({
      thoughts: ["Hm."], tokens: ["Yes", " [1]", "\n"],
      steps: [{ stage: "searching", queries: ["q"], hop: 1 }, { stage: "hacking" }],
      sources: [{ index: 1, title: "One", url: "https://one.example/" }, { index: 2, title: "Bad", url: "javascript:alert(1)" }],
    });
    const events = await run(relay, ask({ search: true }));
    assert.deepEqual(events.map(({ type }) => type), ["started", "search", "search", "sources", "delta", "delta", "delta", "delta", "sources", "done"]);
    assert.deepEqual(events.filter((event) => event.type === "search").map(({ progress }) => progress?.stage), ["searching", undefined]);
    assert.deepEqual(events.filter((event) => event.type === "delta").map(({ text, isThought, tokens }) => [text, isThought, tokens]), [
      ["Hm.", true, 1], ["Yes", false, 2], [" [1]", false, 3], ["\n", false, 4],
    ]);
    const sources = events.findLast((event) => event.type === "sources")!;
    assert.deepEqual(sources.sources.map(({ url }) => url), ["https://one.example/"]);
    const done = events.at(-1)!;
    assert.ok(done.type === "done" && done.tokensPerSec === 62.5 && done.quota?.turnsLeft === 24 && /^[0-9a-f]{64}$/.test(done.responseHash));
  });

  test("is refused if it does not add up, or asks for money", async () => {
    for (const edit of [
      change("token", { turn_tokens: 7 }),
      change("token", { cumulative_amount_stroops: 1 }),
      change("token", { stream_id: "another" }),
      change("receipt", { response_hash: "00".repeat(32) }),
      change("receipt", { turn_amount_stroops: 5 }),
      change("receipt", { turn_tokens: 1 }),
      change("meta", { free_tier: false }),
      change("meta", { price_per_token_stroops: 3 }),
      change("meta", { channel_id: "9" }),
      (frames: Frame[]) => frames.slice(1),
    ]) assert.equal((await fails(edit)).code, "bad_stream");
    assert.equal((await fails((frames) => frames.slice(0, -1))).code, "cut_off");
    assert.equal((await fails(change("receipt", { response_hash: 5 }))).code, "bad_stream");
  });

  test("an error on the way has words of its own, and unknown ones stay plain", async () => {
    const error = (fields: Record<string, unknown>) => fails((frames) => [frames[0]!, ["error", { stream_id: "stream-1", ...fields }]]);
    const busy = await error({ error_code: "upstream_throttled", detail: "raw text" });
    assert.match(busy.message, /GLM-4\.7-Flash is busy/);
    assert.equal(busy.retryable, true);
    assert.equal((await error({ error_code: "<script>", detail: "Some\u202E\nreason" })).message, "Some reason");
  });

  test("a refusal says what to do", async () => {
    const { net, relay } = server();
    net.relay.used.set("guest open-glm-4.7-flash", 25);
    const refused = await run(relay).then(() => null, (err: unknown) => err as ReplyError);
    assert.equal(refused?.code, "free_guest_quota_exceeded");
    assert.match(refused!.message, /used up.*midnight UTC/);
    assert.equal(refused!.retryable, false);
    net.trouble = () => new Response("<html>", { status: 502 });
    const down = await run(relay).then(() => null, (err: unknown) => err as ReplyError);
    assert.deepEqual([down?.message, down?.retryable], ["Free chat is unavailable (HTTP 502).", true]);
    net.trouble = () => "offline";
    await assert.rejects(run(relay), NetworkError);
  });

  test("a stop ends the connection, and nothing else is sent", async () => {
    const abort = new AbortController();
    const calls: string[] = [];
    const relay = new FreeRelay(config, async (url) => {
      calls.push(String(url));
      const [meta, token] = framesOf({ tokens: ["Hello"] }, null);
      return new Response(new ReadableStream({ start: (stream) => stream.enqueue(new TextEncoder().encode(toSse([meta!, token!]))) }));
    });
    await assert.rejects(async () => {
      for await (const event of relay.infer(ask(), abort.signal)) if (event.type === "delta") abort.abort();
    }, { name: "AbortError" });
    // The id of the stream stops it for anybody, so it never goes into an address.
    assert.deepEqual(calls, [`${config.relayUrl}/api/mpp/stream`]);
  });
});
