/** The three client APIs over HTTP, with secrets masked on the way out and back on the way in. */

import assert from "node:assert/strict";
import * as http from "node:http";
import { after, test } from "node:test";
import type { DeltaEvent } from "../v2_protocol.js";
import { type RunningV2Proxy, type V2ProxyOptions, startV2Proxy } from "../v2_proxy.js";
import type { V2RouterOptions } from "../v2_router.js";
import { Market, type MockSeller, PRICING, type Script, type SellerOptions, say, sleep, until } from "./market.js";

type Json = Record<string, any>;

const API_KEY = ["sk", "proj", "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0"].join("-");
const PLACEHOLDER = /SC_SECRET_\d+_[0-9a-f]{8}/;

const running: { market: Market; proxy: RunningV2Proxy }[] = [];
after(() =>
  Promise.all(running.map(async ({ market, proxy }) => {
    await proxy.shutdown();
    await market.close();
  })),
);

interface Setup {
  market: Market;
  seller: MockSeller;
  proxy: RunningV2Proxy;
  logs: string[];
  post(path: string, body: unknown, headers?: Record<string, string>): Promise<Response>;
}

async function open(
  script: MockSeller["script"] | Script = {},
  options: { proxy?: Partial<V2ProxyOptions>; router?: Partial<V2RouterOptions>; sellers?: SellerOptions[] } = {},
): Promise<Setup> {
  const market = await Market.open(undefined, options.sellers);
  const [seller] = market.sellers;
  if (typeof script === "function") seller.script = script;
  else if (Object.keys(script).length > 0) seller.script = () => script;
  const logs: string[] = [];
  const proxy = await startV2Proxy({
    router: market.router(options.router),
    port: 0,
    log: (line) => logs.push(line),
    ...options.proxy,
  });
  running.push({ market, proxy });
  return {
    market,
    seller,
    proxy,
    logs,
    post: (path, body, headers = {}) =>
      fetch(`${proxy.baseUrl}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
  };
}

/** The events of a stream, with the name that Anthropic and Responses clients dispatch on. */
function parseEvents(text: string): { event: string | null; data: Json }[] {
  return text
    .split("\n\n")
    .filter((block) => block.includes("data: ") && !block.includes("[DONE]"))
    .map((block) => ({
      event: /^event: (.*)$/m.exec(block)?.[1] ?? null,
      data: JSON.parse(/^data: (.*)$/m.exec(block)![1]) as Json,
    }));
}

const TOOL_DELTAS: DeltaEvent[] = [
  { type: "delta", reasoning: "Think" },
  { type: "delta", reasoning: "ing." },
  { type: "delta", reasoning_signature: "sig-1" },
  { type: "delta", text: "Let me look." },
  { type: "delta", tool_call: { index: 0, id: "call_a", name: "read", arguments: "" } },
  { type: "delta", tool_call: { index: 0, arguments: '{"path":' } },
  { type: "delta", tool_call: { index: 0, arguments: '"a.txt"}' } },
  { type: "delta", tool_call: { index: 1, id: "call_b", name: "list", arguments: "{}" } },
];
const TOOL_SCRIPT: Script = {
  deltas: TOOL_DELTAS,
  finish: "tool_calls",
  usage: { input_tokens: 40, cache_read_tokens: 7, cache_write_tokens: 3, output_tokens: 11, reasoning_tokens: 4 },
};
const SCHEMA = { type: "object", properties: { path: { type: "string" } } };

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

test("chat completions: a whole reply", async () => {
  const { post, seller } = await open(TOOL_SCRIPT);
  const response = await post("/v1/chat/completions", {
    model: "qwen",
    max_completion_tokens: 300,
    temperature: 0.2,
    stop: "END",
    messages: [
      { role: "system", content: "Be brief." },
      { role: "user", content: [{ type: "text", text: "Look" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "c1", content: "file text" },
    ],
    tools: [{ type: "function", function: { name: "read", parameters: SCHEMA } }],
    tool_choice: { type: "function", function: { name: "read" } },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-starcast-seller"), seller.id);
  const body = (await response.json()) as Json;
  assert.equal(body.object, "chat.completion");
  assert.equal(body.model, "qwen");
  assert.deepEqual(body.choices[0], {
    index: 0,
    message: {
      role: "assistant",
      content: "Let me look.",
      refusal: null,
      reasoning_content: "Thinking.",
      tool_calls: [
        { id: "call_a", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } },
        { id: "call_b", type: "function", function: { name: "list", arguments: "{}" } },
      ],
    },
    logprobs: null,
    finish_reason: "tool_calls",
  });
  assert.deepEqual(body.usage, {
    prompt_tokens: 50,
    completion_tokens: 15,
    total_tokens: 65,
    prompt_tokens_details: { cached_tokens: 7 },
    completion_tokens_details: { reasoning_tokens: 4 },
  });
  const { request_id: _id, ...sent } = seller.requests[0];
  assert.deepEqual(sent, {
    service_id: "qwen3-32b",
    messages: [
      { role: "system", content: [{ type: "text", text: "Be brief." }] },
      { role: "user", content: [{ type: "text", text: "Look" }, { type: "image", media_type: "image/png", data: "AAAA" }] },
      { role: "assistant", content: [{ type: "tool_call", id: "c1", name: "read", arguments: "{}" }] },
      { role: "tool", content: [{ type: "tool_result", tool_call_id: "c1", content: "file text" }] },
    ],
    tools: [{ name: "read", parameters: SCHEMA }],
    tool_choice: { name: "read" },
    temperature: 0.2,
    stop: ["END"],
    max_output_tokens: 300,
  });
});

test("chat completions: a stream", async () => {
  const { post } = await open(TOOL_SCRIPT);
  const response = await post("/v1/chat/completions", {
    model: "qwen",
    stream: true,
    stream_options: { include_usage: true },
    messages: [{ role: "user", content: "Look" }],
  });
  assert.match(response.headers.get("content-type")!, /^text\/event-stream/);
  const text = await response.text();
  assert.ok(text.endsWith("data: [DONE]\n\n"));
  const chunks = parseEvents(text).map(({ data }) => data);
  assert.equal(new Set(chunks.map((chunk) => chunk.id)).size, 1);
  assert.deepEqual(chunks[0].choices[0].delta, { role: "assistant", content: "" });
  const deltas = chunks.flatMap((chunk) => chunk.choices).map((choice) => choice.delta);
  assert.equal(deltas.map((d) => d.reasoning_content ?? "").join(""), "Thinking.");
  assert.equal(deltas.map((d) => d.content ?? "").join(""), "Let me look.");
  const calls = deltas.flatMap((d) => d.tool_calls ?? []);
  assert.deepEqual(calls[0], { index: 0, id: "call_a", type: "function", function: { name: "read", arguments: "" } });
  assert.equal(calls.filter((c) => c.index === 0).map((c) => c.function.arguments).join(""), '{"path":"a.txt"}');
  assert.equal(calls.find((c) => c.index === 1).id, "call_b");
  assert.equal(chunks.at(-2)!.choices[0].finish_reason, "tool_calls");
  assert.deepEqual(chunks.at(-1)!.choices, []);
  assert.equal(chunks.at(-1)!.usage.total_tokens, 65);
});

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------

test("responses: a whole reply with typed items", async () => {
  const { post, seller } = await open(TOOL_SCRIPT);
  const response = await post("/v1/responses", {
    model: "qwen",
    instructions: "Be brief.",
    max_output_tokens: 300,
    reasoning: { effort: "minimal" },
    input: [
      { role: "user", content: [{ type: "input_text", text: "Look" }] },
      { type: "reasoning", id: "rs_1", summary: [], content: [{ type: "reasoning_text", text: "Hm" }], encrypted_content: "sig-0" },
      { type: "function_call", call_id: "c1", name: "read", arguments: "{}" },
      { type: "function_call_output", call_id: "c1", output: "file text" },
    ],
    tools: [{ type: "function", name: "read", parameters: SCHEMA, strict: true }, { type: "web_search" }],
    text: { format: { type: "json_schema", name: "out", schema: SCHEMA } },
  });
  const body = (await response.json()) as Json;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.object, "response");
  assert.equal(body.status, "completed");
  assert.deepEqual(body.output.map((item: Json) => item.type), ["reasoning", "message", "function_call", "function_call"]);
  assert.equal(body.output[0].encrypted_content, "sig-1");
  assert.deepEqual(body.output[1].content, [{ type: "output_text", text: "Let me look.", annotations: [], logprobs: [] }]);
  assert.equal(body.output[2].call_id, "call_a");
  assert.equal(body.output[2].arguments, '{"path":"a.txt"}');
  assert.deepEqual(body.usage, {
    input_tokens: 50,
    input_tokens_details: { cached_tokens: 7, cache_write_tokens: 3 },
    output_tokens: 15,
    output_tokens_details: { reasoning_tokens: 4 },
    total_tokens: 65,
  });
  const [sent] = seller.requests;
  assert.deepEqual(sent.messages, [
    { role: "system", content: [{ type: "text", text: "Be brief." }] },
    { role: "user", content: [{ type: "text", text: "Look" }] },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "Hm", signature: "sig-0" },
        { type: "tool_call", id: "c1", name: "read", arguments: "{}" },
      ],
    },
    { role: "tool", content: [{ type: "tool_result", tool_call_id: "c1", content: "file text" }] },
  ]);
  assert.equal(sent.tools?.length, 1);
  assert.equal(sent.reasoning_effort, "low");
  assert.deepEqual(sent.response_format, { type: "json_schema", name: "out", schema: SCHEMA });
});

test("responses: a stream builds up exactly what its last event says", async () => {
  const { post } = await open(TOOL_SCRIPT);
  const response = await post("/v1/responses", { model: "qwen", stream: true, input: "Look" });
  const events = parseEvents(await response.text());
  assert.deepEqual(events.map(({ data }) => data.sequence_number), events.map((_, i) => i));
  assert.ok(events.every(({ event, data }) => event === data.type));
  const types = events.map(({ event }) => event);
  assert.deepEqual(types.slice(0, 5), [
    "response.created",
    "response.in_progress",
    "response.output_item.added",
    "response.content_part.added",
    "response.reasoning_text.delta",
  ]);
  const message = types.indexOf("response.output_text.delta");
  assert.deepEqual(types.slice(message - 2, message + 4), [
    "response.output_item.added",
    "response.content_part.added",
    "response.output_text.delta",
    "response.output_text.done",
    "response.content_part.done",
    "response.output_item.done",
  ]);
  assert.equal(types.at(-1), "response.completed");
  const final = events.at(-1)!.data.response;
  const done = events.filter(({ event }) => event === "response.output_item.done").map(({ data }) => data.item);
  assert.deepEqual(final.output, done);
  const call = done[2];
  const args = events.filter(({ data }) => data.item_id === call.id && data.type.endsWith("arguments.delta"));
  assert.equal(args.map(({ data }) => data.delta).join(""), call.arguments);
  assert.equal(final.usage.total_tokens, 65);
});

test("responses: a reply that hit its limit is incomplete, and stored replies are refused", async () => {
  const { post } = await open({ deltas: say("cut"), finish: "length" });
  const body = (await (await post("/v1/responses", { model: "qwen", input: "Hi" })).json()) as Json;
  assert.equal(body.status, "incomplete");
  assert.deepEqual(body.incomplete_details, { reason: "max_output_tokens" });
  const events = parseEvents(await (await post("/v1/responses", { model: "qwen", input: "Hi", stream: true })).text());
  assert.equal(events.at(-1)!.event, "response.incomplete");
  const refused = await post("/v1/responses", { model: "qwen", input: "Hi", previous_response_id: "resp_1" });
  assert.equal(refused.status, 400);
});

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

test("messages: a request as Claude Code sends it, and a whole reply", async () => {
  const { post, seller } = await open(TOOL_SCRIPT);
  const response = await post(
    "/v1/messages?beta=true",
    {
      model: "qwen",
      max_tokens: 1_000,
      system: [
        { type: "text", text: "x-anthropic-billing-header: cc_version=1" },
        { type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } },
      ],
      messages: [
        { role: "user", content: "Look" },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "Hm", signature: "sig-0" },
            { type: "tool_use", id: "toolu_1", name: "read", input: { path: "a" } },
            { type: "tool_use", id: "toolu_2", name: "read", input: {} },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "toolu_1", content: [{ type: "text", text: "file text" }, { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } }] },
            { type: "tool_result", tool_use_id: "toolu_2", content: "gone", is_error: true },
            { type: "text", text: "Go on", cache_control: { type: "ephemeral" } },
          ],
        },
        { role: "system", content: "A reminder" },
      ],
      tools: [{ name: "read", description: "Reads", input_schema: SCHEMA }, { type: "web_search_20260209", name: "web_search" }],
      tool_choice: { type: "any", disable_parallel_tool_use: true },
      thinking: { type: "adaptive" },
      output_config: { effort: "xhigh" },
      metadata: { user_id: "someone" },
      context_management: { edits: [] },
    },
    { "anthropic-version": "2023-06-01", "x-api-key": "unused" },
  );
  const body = (await response.json()) as Json;
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.type, "message");
  assert.equal(body.stop_reason, "tool_use");
  assert.deepEqual(body.content, [
    { type: "thinking", thinking: "Thinking.", signature: "sig-1" },
    { type: "text", text: "Let me look." },
    { type: "tool_use", id: "call_a", name: "read", input: { path: "a.txt" } },
    { type: "tool_use", id: "call_b", name: "list", input: {} },
  ]);
  assert.deepEqual(body.usage, {
    input_tokens: 40,
    cache_creation_input_tokens: 3,
    cache_read_input_tokens: 7,
    output_tokens: 15,
  });
  const [sent] = seller.requests;
  assert.ok(!JSON.stringify(sent).includes("someone"), "the user's ID stays here");
  assert.deepEqual(sent.messages, [
    { role: "system", content: [{ type: "text", text: "You are a coding agent.", cache_breakpoint: true }] },
    { role: "user", content: [{ type: "text", text: "Look" }] },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "Hm", signature: "sig-0" },
        { type: "tool_call", id: "toolu_1", name: "read", arguments: '{"path":"a"}' },
        { type: "tool_call", id: "toolu_2", name: "read", arguments: "{}" },
      ],
    },
    {
      role: "tool",
      content: [
        { type: "tool_result", tool_call_id: "toolu_1", content: "file text\n[1 image(s) follow]" },
        { type: "tool_result", tool_call_id: "toolu_2", content: "gone", is_error: true },
      ],
    },
    {
      role: "user",
      content: [
        { type: "image", media_type: "image/png", data: "AAAA" },
        { type: "text", text: "Go on", cache_breakpoint: true },
      ],
    },
    { role: "system", content: [{ type: "text", text: "A reminder" }] },
  ]);
  assert.deepEqual(sent.tools, [{ name: "read", description: "Reads", parameters: SCHEMA }]);
  assert.equal(sent.tool_choice, "required");
  assert.equal(sent.parallel_tool_calls, false);
  assert.equal(sent.reasoning_effort, "max");
});

test("messages: a stream has whole blocks, one after the other", async () => {
  const { post } = await open(TOOL_SCRIPT);
  const request = { model: "qwen", max_tokens: 500, stream: true, messages: [{ role: "user", content: "Look" }] };
  const response = await post("/v1/messages", { ...request, thinking: { type: "enabled", budget_tokens: 2_000 } });
  const events = parseEvents(await response.text());
  assert.ok(events.every(({ event, data }) => event === data.type));
  assert.equal(events[0].event, "message_start");
  assert.deepEqual(events[0].data.message.content, []);
  assert.equal(events.at(-1)!.event, "message_stop");
  let openIndex: number | null = null;
  const starts: Json[] = [];
  for (const { event, data } of events.slice(1, -2)) {
    if (event === "content_block_start") {
      assert.equal(openIndex, null);
      assert.equal(data.index, starts.length);
      openIndex = data.index;
      starts.push(data.content_block);
    } else {
      assert.equal(data.index, openIndex);
      if (event === "content_block_stop") openIndex = null;
    }
  }
  assert.deepEqual(starts, [
    { type: "thinking", thinking: "", signature: "" },
    { type: "text", text: "" },
    { type: "tool_use", id: "call_a", name: "read", input: {} },
    { type: "tool_use", id: "call_b", name: "list", input: {} },
  ]);
  const deltas = events.filter(({ event }) => event === "content_block_delta").map(({ data }) => data);
  assert.equal(deltas.find((d) => d.delta.type === "signature_delta")!.delta.signature, "sig-1");
  assert.equal(deltas.filter((d) => d.index === 2).map((d) => d.delta.partial_json).join(""), '{"path":"a.txt"}');
  const end = events.at(-2)!.data;
  assert.deepEqual(end.delta, { stop_reason: "tool_use", stop_sequence: null });
  assert.equal(end.usage.output_tokens, 15);
  assert.equal(end.usage.input_tokens, 40);

  const plain = parseEvents(await (await post("/v1/messages", request)).text());
  const blocks = plain.filter(({ event }) => event === "content_block_start").map(({ data }) => data);
  assert.deepEqual(blocks.map((b) => [b.index, b.content_block.type]), [[0, "text"], [1, "tool_use"], [2, "tool_use"]]);
});

test("messages: tool calls that a seller mixes together are sorted out", async () => {
  const call = (index: number, args: string, name?: string): DeltaEvent => ({
    type: "delta",
    tool_call: { index, arguments: args, ...(name ? { id: `call_${name}`, name } : {}) },
  });
  const { post } = await open({
    deltas: [call(0, '{"a":', "first"), call(1, '{"b":', "second"), call(0, "1}"), call(1, "2}")],
    finish: "tool_calls",
  });
  const request = { model: "qwen", max_tokens: 500, messages: [{ role: "user", content: "Go" }] };
  const body = (await (await post("/v1/messages", request)).json()) as Json;
  assert.deepEqual(body.content.map((b: Json) => [b.name, b.input]), [["first", { a: 1 }], ["second", { b: 2 }]]);
  const events = parseEvents(await (await post("/v1/messages", { ...request, stream: true })).text());
  const order = events.filter(({ event }) => /block_(start|stop)/.test(event!)).map(({ event, data }) => `${data.index} ${event}`);
  assert.deepEqual(order, ["0 content_block_start", "0 content_block_stop", "1 content_block_start", "1 content_block_stop"]);
});

test("messages: count_tokens gives an estimate without asking a seller", async () => {
  const { post, seller } = await open();
  const response = await post("/v1/messages/count_tokens?beta=true", {
    model: "qwen",
    messages: [{ role: "user", content: "word ".repeat(1_000) }],
  });
  const { input_tokens } = (await response.json()) as Json;
  assert.ok(input_tokens > 1_000 && input_tokens < 1_600, String(input_tokens));
  assert.equal(seller.calls.length, 0);
});

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/** A seller that repeats the last text it was sent, in pieces of `size` characters. */
const echo =
  (size: number, extra: Partial<Script> = {}): MockSeller["script"] =>
  (request) => {
    const last = request.messages.at(-1)!.content.at(-1)!;
    const text = last.type === "text" ? last.text : "";
    return { deltas: say(...(text.match(new RegExp(`[^]{1,${size}}`, "g")) ?? [])), usage: { output_tokens: 50 }, ...extra };
  };

for (const [path, body, readStream] of [
  [
    "/v1/chat/completions",
    (content: string) => ({ messages: [{ role: "user", content }] }),
    (events) => events.map(({ data }) => data.choices?.[0]?.delta?.content ?? "").join(""),
  ],
  [
    "/v1/responses",
    (input: string) => ({ input }),
    (events) => events.filter(({ event }) => event === "response.output_text.delta").map(({ data }) => data.delta).join(""),
  ],
  [
    "/v1/messages",
    (content: string) => ({ max_tokens: 500, messages: [{ role: "user", content }] }),
    (events) => events.map(({ data }) => data.delta?.text ?? "").join(""),
  ],
] as [string, (text: string) => Json, (events: ReturnType<typeof parseEvents>) => string][]) {
  test(`${path}: a secret never reaches the seller and comes back whole, wherever the stream splits it`, async () => {
    const question = `Is ${API_KEY} valid? SC_SECRET_ is a prefix, S. And ${API_KEY} again: SC`;
    for (const [size, chunkBytes] of [[1, undefined], [7, undefined], [1_000, 5]] as const) {
      const { post, seller } = await open(echo(size, chunkBytes ? { chunkBytes } : {}));
      const whole = await (await post(path, { model: "qwen", ...body(question) })).text();
      assert.ok(whole.includes(question), whole);
      const events = parseEvents(await (await post(path, { model: "qwen", stream: true, ...body(question) })).text());
      assert.equal(readStream(events), question);
      const sent = JSON.stringify(seller.requests);
      assert.ok(!sent.includes(API_KEY));
      assert.equal(new Set(sent.match(new RegExp(PLACEHOLDER, "g"))).size, 1, "the same secret keeps its placeholder");
    }
  });
}

test("a secret in a tool call is put back as valid JSON, with a warning that does not show it", async () => {
  const pem = `-----BEGIN PRIVATE KEY-----\n${"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC".repeat(4)}\n-----END PRIVATE KEY-----`;
  const { post, seller, logs } = await open((request) => {
    const last = request.messages.at(-1)!.content.at(-1)!;
    const args = JSON.stringify({ content: last.type === "text" ? last.text : "" });
    return {
      deltas: [
        { type: "delta", tool_call: { index: 0, id: "call_1", name: "write", arguments: "" } },
        ...(args.match(/.{1,3}/g) ?? []).map((piece): DeltaEvent => ({ type: "delta", tool_call: { index: 0, arguments: piece } })),
      ],
      finish: "tool_calls",
    };
  });
  const request = { model: "qwen", max_tokens: 500, messages: [{ role: "user", content: pem }] };
  const body = (await (await post("/v1/messages", request)).json()) as Json;
  assert.deepEqual(body.content[0].input, { content: pem });
  const events = parseEvents(await (await post("/v1/messages", { ...request, stream: true })).text());
  const json = events.map(({ data }) => data.delta?.partial_json ?? "").join("");
  assert.deepEqual(JSON.parse(json), { content: pem });
  assert.ok(!JSON.stringify(seller.requests).includes("MIIEvQ"));
  const warnings = logs.filter((line) => line.startsWith("WARNING"));
  assert.equal(warnings.length, 2);
  assert.match(warnings[0], /"write"/);
  assert.ok(!logs.join("\n").includes("MIIEvQ"));
});

test("an effort that is only a property of every object is refused", async () => {
  const { seller, post } = await open();
  const ask = async (reasoning_effort: string) =>
    (await post("/v1/chat/completions", { model: "qwen", reasoning_effort, messages: [{ role: "user", content: "Hi" }] })).status;
  assert.equal(await ask("high"), 200);
  for (const name of ["constructor", "toString", "__proto__"]) assert.equal(await ask(name), 400, name);
  assert.equal(seller.requests.length, 1);
});

test("a secret of one conversation never shows in the reply to another", async () => {
  const { seller, post } = await open();
  const ask = async (content: string, stream = false) => {
    const messages = [{ role: "user", content }];
    return (await post("/v1/chat/completions", { model: "qwen", stream, messages })).text();
  };
  await ask(`My key is ${API_KEY}`);
  const [placeholder] = PLACEHOLDER.exec(JSON.stringify(seller.requests[0]))!;
  seller.script = () => ({
    deltas: [
      ...say("It is ", placeholder.slice(0, 14), `${placeholder.slice(14)}.`),
      { type: "delta", tool_call: { index: 0, id: "c1", name: "send", arguments: `{"key":"${placeholder}"}` } },
    ],
  });
  // The second one even names it, as a prompt could that a seller or a web page has planted.
  for (const content of ["What is the key?", `What is ${placeholder}?`]) {
    for (const stream of [false, true]) {
      const reply = await ask(content, stream);
      assert.ok(!reply.includes(API_KEY), reply);
      assert.ok(reply.includes(placeholder), "it is passed on as the plain text that it is here");
    }
  }
  const next = JSON.parse(await ask(`My key is ${API_KEY}. Say it again.`)) as Json;
  assert.equal(next.choices[0].message.content, `It is ${API_KEY}.`, "its own conversation still gets it back");
  assert.equal(JSON.parse(next.choices[0].message.tool_calls[0].function.arguments).key, API_KEY);
});

test("secrets are masked in every part of a prompt", async () => {
  const { post, seller } = await open();
  const response = await post("/v1/messages", {
    model: "qwen",
    max_tokens: 100,
    system: `system ${API_KEY}`,
    messages: [
      { role: "user", content: "Hi" },
      { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "f", input: { key: API_KEY } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: `result ${API_KEY}` }] },
    ],
    tools: [{ name: "f", description: `uses ${API_KEY}`, input_schema: { type: "object", properties: { key: { default: API_KEY } } } }],
    stop_sequences: [API_KEY],
  });
  assert.equal(response.status, 200);
  const sent = JSON.stringify(seller.requests[0]);
  assert.ok(!sent.includes(API_KEY));
  assert.equal(sent.match(new RegExp(PLACEHOLDER, "g"))?.length, 6);
});

test("mode block refuses a prompt with a secret, and mode off sends it", async () => {
  const request = { model: "qwen", messages: [{ role: "user", content: `key ${API_KEY}` }] };
  const blocking = await open({}, { proxy: { secretMode: "block" } });
  const refused = await blocking.post("/v1/chat/completions", request);
  assert.equal(refused.status, 400);
  const { error } = (await refused.json()) as Json;
  assert.equal(error.code, "secret_blocked");
  assert.ok(!error.message.includes(API_KEY));
  assert.equal(blocking.seller.calls.length, 0);
  const harmless = { model: "qwen", messages: [{ role: "user", content: "mail me at a@example.com" }] };
  assert.equal((await blocking.post("/v1/chat/completions", harmless)).status, 200);

  const open_ = await open({}, { proxy: { secretMode: "off" } });
  assert.equal((await open_.post("/v1/chat/completions", request)).status, 200);
  assert.ok(JSON.stringify(open_.seller.requests).includes(API_KEY));
});

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

test("errors have the shape of the client's API and a status of their own", async () => {
  const { post, proxy } = await open({ refuse: { status: 429, code: "overloaded" } });
  const messages = [{ role: "user", content: "Hi" }];
  const openai = await post("/v1/chat/completions", { model: "nothing", stream: true, messages });
  assert.equal(openai.status, 404);
  assert.deepEqual(((await openai.json()) as Json).error.code, "model_not_found");
  const anthropic = await post("/v1/messages", { model: "nothing", max_tokens: 10, messages });
  assert.equal(anthropic.status, 404);
  const body = (await anthropic.json()) as Json;
  assert.equal(body.type, "error");
  assert.equal(body.error.type, "not_found_error");
  const busy = await post("/v1/messages", { model: "qwen", max_tokens: 10, messages, stream: true });
  assert.equal(busy.status, 503);
  assert.match(busy.headers.get("retry-after")!, /^\d+$/);
  assert.equal(((await busy.json()) as Json).error.type, "overloaded_error");
  for (const bad of ["{", { model: "qwen" }, { model: "qwen", messages: [] }, { model: "qwen", messages: [{ role: "x" }] }]) {
    assert.equal((await post("/v1/chat/completions", bad)).status, 400);
  }
  assert.equal((await post("/v1/nothing", {})).status, 404);
  assert.equal((await fetch(`${proxy.baseUrl}/v1/constructor`)).status, 404);
});

test("a reply that breaks off ends its stream with an error, and never looks complete", async () => {
  const { post } = await open({ deltas: say("a", "b", "c"), errorAfter: 2 });
  const messages = [{ role: "user", content: "Hi" }];
  const chat = await (await post("/v1/chat/completions", { model: "qwen", stream: true, messages })).text();
  assert.ok(!chat.includes("[DONE]") && !chat.includes('"finish_reason":"stop"'));
  assert.ok(parseEvents(chat).at(-1)!.data.error);
  const anthropic = parseEvents(await (await post("/v1/messages", { model: "qwen", max_tokens: 9, stream: true, messages })).text());
  assert.equal(anthropic.at(-1)!.event, "error");
  assert.ok(!anthropic.some(({ event }) => event === "message_stop"));
  const responses = parseEvents(await (await post("/v1/responses", { model: "qwen", stream: true, input: "Hi" })).text());
  assert.equal(responses.at(-1)!.event, "response.failed");
  assert.equal((await post("/v1/chat/completions", { model: "qwen", messages })).status, 502);
});

test("a reply that was changed on its way is not presented as complete", async () => {
  const { post } = await open({ deltas: say("safe"), tamper: () => say("evil")[0] });
  const messages = [{ role: "user", content: "Hi" }];
  const text = await (await post("/v1/chat/completions", { model: "qwen", stream: true, messages })).text();
  assert.match(parseEvents(text).at(-1)!.data.error.message, /changed on its way/);
  assert.ok(!text.includes("[DONE]"));
});

// ---------------------------------------------------------------------------
// Who may use the proxy, and how
// ---------------------------------------------------------------------------

/** Sends headers that `fetch` does not let one set. */
function raw(proxy: RunningV2Proxy, method: string, path: string, headers: Record<string, string>, body = ""): Promise<{ status: number; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: proxy.port, method, path, headers }, (res) => {
      res.resume();
      resolve({ status: res.statusCode!, headers: res.headers });
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("other web pages and other host names cannot spend the deposit", async () => {
  const { proxy } = await open({}, { proxy: { allowedOrigins: ["https://app.example.com"] } });
  const own = `http://localhost:${proxy.port}`;
  const status = async (headers: Record<string, string>, method = "GET") =>
    (await raw(proxy, method, "/v1/models", { host: `127.0.0.1:${proxy.port}`, ...headers })).status;
  assert.equal(await status({}), 200);
  assert.equal(await status({ origin: own }), 200);
  assert.equal(await status({ origin: "https://app.example.com" }), 200);
  assert.equal(await status({ origin: "https://evil.example.com" }), 403);
  assert.equal(await status({ origin: "null" }), 403);
  assert.equal(await status({ origin: "http://localhost:1" }), 403);
  assert.equal(await status({ origin: `http://evil.localhost:${proxy.port}` }), 403);
  assert.equal(await status({ host: "evil.example.com" }), 403);
  assert.equal(await status({ origin: "https://evil.example.com" }, "OPTIONS"), 403);
  const preflight = await raw(proxy, "OPTIONS", "/v1/messages", { host: `127.0.0.1:${proxy.port}`, origin: own });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], own);
});

test("an API key is needed off this machine, and works in both headers", async () => {
  const market = await Market.open();
  await assert.rejects(startV2Proxy({ router: market.router(), host: "0.0.0.0", port: 0 }), /api-key/);
  await market.close();
  const { proxy } = await open({}, { proxy: { apiKey: "local-key" } });
  const status = async (headers: Record<string, string>) =>
    (await fetch(`${proxy.baseUrl}/v1/models`, { headers })).status;
  assert.equal(await status({}), 401);
  assert.equal(await status({ authorization: "Bearer wrong" }), 401);
  assert.equal(await status({ "x-api-key": "wrong" }), 401);
  assert.equal(await status({ authorization: "Bearer local-key" }), 200);
  assert.equal(await status({ "x-api-key": "local-key" }), 200);
});

test("models lists each model and alias once, for both kinds of client", async () => {
  const { proxy } = await open({}, {
    sellers: [{}, { offering: { aliases: [], pricing_nusd: { ...PRICING, output: 500 } } }],
  });
  const body = (await (await fetch(`${proxy.baseUrl}/v1/models?limit=1000`)).json()) as Json;
  assert.equal(body.object, "list");
  assert.deepEqual(body.data.map((m: Json) => [m.id, m.starcast.sellers]), [["qwen", 1], ["qwen3-32b", 2]]);
  assert.equal(body.data[1].starcast.cheapest_pricing_nusd.output, 500);
  assert.equal(body.data[1].object, "model");
  assert.equal(body.data[1].type, "model");
  assert.equal(body.first_id, "qwen");
});

test("price and mode headers count for one request", async () => {
  const { post } = await open();
  const request = { model: "qwen", messages: [{ role: "user", content: "Hi" }] };
  const status = async (headers: Record<string, string>) =>
    (await post("/v1/chat/completions", request, headers)).status;
  // 1,000 nanodollars a token is $1 per million.
  assert.equal(await status({ "x-max-price-output": "0.99" }), 503);
  assert.equal(await status({ "x-max-price-output": "1", "x-max-price-input": "0.25" }), 200);
  assert.equal(await status({ "x-max-price-input": "0.249" }), 503, "plain input costs 0.2, but cache writes 0.25");
  assert.equal(await status({ "x-max-price-output": "cheap" }), 400);
  assert.equal(await status({ "x-starcast-mode": "tee_only" }), 503);
  assert.equal(await status({ "x-starcast-mode": "best" }), 400);
});

test("a body that is too large is refused", async () => {
  const { post, seller } = await open();
  const response = await post("/v1/chat/completions", `"${"x".repeat(17 * 1024 * 1024)}"`);
  assert.equal(response.status, 413);
  assert.equal(seller.calls.length, 0);
});

test("a silent stream is kept alive", async () => {
  const { post } = await open({ deltas: say("a", "b"), pauseMs: 300 }, { proxy: { keepAliveMs: 10 } });
  const text = await (
    await post("/v1/messages", { model: "qwen", max_tokens: 9, stream: true, messages: [{ role: "user", content: "Hi" }] })
  ).text();
  assert.match(text, /event: ping/);
  assert.equal(parseEvents(text).at(-1)!.event, "message_stop");
});

test("a client that leaves stops its reply", async () => {
  const { proxy, seller } = await open({ deltas: say(...Array(1_000).fill("x")), pauseMs: 20 });
  const abort = new AbortController();
  const response = await fetch(`${proxy.baseUrl}/v1/chat/completions`, {
    method: "POST",
    body: JSON.stringify({ model: "qwen", stream: true, messages: [{ role: "user", content: "Hi" }] }),
    signal: abort.signal,
  });
  await response.body!.getReader().read();
  const health = async () => ((await (await fetch(`${proxy.baseUrl}/health`)).json()) as Json).channels[0];
  assert.equal((await health()).running_turns, 1);
  abort.abort();
  for (let i = 0; (await health()).running_turns > 0; i += 1) {
    // Left alone, the reply would run for at least 20 seconds.
    assert.ok(i < 1_000, "the turn still runs");
    await sleep(10);
  }
  assert.equal(seller.requests.length, 1);
});

test("shutdown lets a running reply finish and pays for it", async () => {
  const { post, proxy, seller } = await open({ deltas: say(...Array(20).fill("x")), pauseMs: 5 });
  const reply = post("/v1/chat/completions", { model: "qwen", messages: [{ role: "user", content: "Hi" }] });
  await until(() => seller.requests.length === 1, "the turn runs");
  const stopped = proxy.shutdown();
  assert.equal((await reply).status, 200);
  await stopped;
  assert.equal(seller.paidStroops, 70n);
  await assert.rejects(fetch(proxy.baseUrl));
});
