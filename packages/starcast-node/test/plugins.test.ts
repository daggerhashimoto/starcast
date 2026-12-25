/** Each built-in plugin against a local copy of the server it talks to. */

import assert from "node:assert/strict";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { type CanonicalInferRequest, type PluginEvent, ValidationError } from "@starcast/protocol";
import { PluginError, type SellerPlugin, createPlugin, createPluginServer } from "../src/index.js";
import { MODEL, MockModel, ask, offering } from "./support.js";

interface Seen {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: any;
}

type Reply = (seen: Seen, response: ServerResponse) => void;

async function startUpstream(t: TestContext, reply: Reply) {
  const seen: Seen[] = [];
  const server = createServer(async (request, response) => {
    let text = "";
    for await (const chunk of request) text += chunk;
    const entry = {
      method: request.method!,
      path: request.url!,
      headers: request.headers,
      body: text ? JSON.parse(text) : null,
    };
    seen.push(entry);
    reply(entry, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
}

const sse = (events: unknown[]): Reply => (_seen, response) => {
  response.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
  for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`);
  response.end("data: [DONE]\n\n");
};

const { pricing_nusd } = offering;
const offered = [{ service_id: MODEL, pricing_nusd, upstream_model: "local-name", context_length: 32_768 }];

async function run(plugin: SellerPlugin, request: CanonicalInferRequest = ask("Hi")) {
  const events: PluginEvent[] = [];
  for await (const event of plugin.infer(request, new AbortController().signal)) events.push(event);
  return events;
}

/** A conversation that uses every part of the canonical request. */
const fullRequest = (): CanonicalInferRequest => ({
  request_id: "request-full",
  service_id: MODEL,
  messages: [
    { role: "system", content: [{ type: "text", text: "Be brief.", cache_breakpoint: true }] },
    {
      role: "user",
      content: [
        { type: "text", text: "What is this?" },
        { type: "image", media_type: "image/png", data: "aGk=" },
      ],
    },
    {
      role: "assistant",
      content: [
        { type: "reasoning", text: "Let me look it up.", signature: "sig" },
        { type: "text", text: "One moment." },
        { type: "tool_call", id: "call_1", name: "look_up", arguments: '{"q":"cat"}' },
      ],
    },
    { role: "tool", content: [{ type: "tool_result", tool_call_id: "call_1", content: "A cat." }] },
  ],
  max_output_tokens: 300,
  tools: [{ name: "look_up", description: "Looks things up", parameters: { type: "object", properties: {} } }],
  tool_choice: { name: "look_up" },
  parallel_tool_calls: false,
  reasoning_effort: "max",
  temperature: 0.5,
  top_p: 0.9,
  stop: ["END"],
});

test("vllm: offers what the server serves, with its context length and queue", async (t) => {
  const { url } = await startUpstream(t, ({ path }, response) => {
    if (path === "/health") response.end();
    else if (path === "/metrics") {
      response.end('# HELP x\nvllm:num_requests_waiting{engine="0"} 2.0\nvllm:num_requests_waiting{engine="1"} 1.0\n');
    } else response.end(JSON.stringify({ data: [{ id: "local-name", max_model_len: 40_960 }] }));
  });
  const { context_length: _, ...detected } = offered[0]!;
  const missing = { ...detected, service_id: "not-loaded", upstream_model: "not-loaded" };
  const plugin = createPlugin({ plugin: "vllm", base_url: `${url}/v1`, offerings: [detected, missing] });
  const health = await plugin.health();
  assert.equal(health.ok, true);
  assert.equal(health.queue_depth, 3);
  const offerings = await plugin.offerings();
  assert.equal(offerings.length, 1);
  assert.equal(offerings[0]!.context_length, 40_960);
  assert.equal(offerings[0]!.max_output_tokens, 16_384);
  assert.equal(offerings[0]!.verification_tier, "community");
});

test("a server that is down is not healthy", async () => {
  const plugin = createPlugin({ plugin: "ollama", base_url: "http://127.0.0.1:1/v1", offerings: offered });
  assert.equal((await plugin.health()).ok, false);
  await assert.rejects(run(plugin), PluginError);
});

test("chat completions: the request is translated in full", async (t) => {
  const { url, seen } = await startUpstream(t, sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]));
  await run(createPlugin({ plugin: "vllm", base_url: `${url}/v1`, offerings: offered }), fullRequest());
  assert.equal(seen[0]!.path, "/v1/chat/completions");
  assert.deepEqual(seen[0]!.body, {
    model: "local-name",
    messages: [
      { role: "system", content: "Be brief." },
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image_url", image_url: { url: "data:image/png;base64,aGk=" } },
        ],
      },
      {
        role: "assistant",
        content: "One moment.",
        tool_calls: [{ id: "call_1", type: "function", function: { name: "look_up", arguments: '{"q":"cat"}' } }],
      },
      { role: "tool", tool_call_id: "call_1", content: "A cat." },
    ],
    stream: true,
    stream_options: { include_usage: true, continuous_usage_stats: true },
    max_tokens: 300,
    temperature: 0.5,
    top_p: 0.9,
    stop: ["END"],
    reasoning_effort: "high",
    tools: [
      {
        type: "function",
        function: {
          name: "look_up",
          description: "Looks things up",
          parameters: { type: "object", properties: {} },
        },
      },
    ],
    tool_choice: { type: "function", function: { name: "look_up" } },
    parallel_tool_calls: false,
  });
});

test("every chat server is asked for its token counts, and for running counts if it has them", async (t) => {
  const { url, seen } = await startUpstream(t, sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]));
  const asked = async (plugin: string, extra: object = {}) => {
    await run(createPlugin({ plugin, base_url: `${url}/v1`, allow_local: true, offerings: offered, ...extra }));
    return (seen.at(-1)!.body as { stream_options: unknown }).stream_options;
  };
  const atTheEnd = { include_usage: true };
  const running = { include_usage: true, continuous_usage_stats: true };
  assert.deepEqual(await asked("vllm"), running);
  assert.deepEqual(await asked("vllm", { continuous_usage: false }), atTheEnd);
  for (const plugin of ["sglang", "ollama", "openai-compat"]) {
    assert.deepEqual(await asked(plugin), atTheEnd, plugin);
    assert.deepEqual(await asked(plugin, { continuous_usage: true }), running, plugin);
  }
});

test("an offering says that it reasons only if the seller does", async () => {
  const offers = async (extra: object) => {
    const config = { plugin: "openai-compat", base_url: "https://models.example.com/v1" };
    return (await createPlugin({ ...config, offerings: [{ ...offered[0]!, ...extra }] }).offerings())[0]!;
  };
  assert.equal("supports_reasoning" in (await offers({})), false);
  assert.equal((await offers({ supports_reasoning: true })).supports_reasoning, true);
});

test("chat completions: text, reasoning, tool calls and usage come back, each token counted once", async (t) => {
  const call = (tool: object) => ({ choices: [{ delta: { tool_calls: [tool] } }] });
  const { url } = await startUpstream(
    t,
    sse([
      { choices: [{ delta: { role: "assistant", content: "" } }] },
      { choices: [{ delta: { reasoning_content: "Hm." } }] },
      { choices: [{ delta: { content: "Sure" } }] },
      call({ index: 0, id: "c1", function: { name: "look_up", arguments: "" } }),
      call({ index: 0, function: { arguments: '{"q":1}' } }),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      {
        choices: [],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 30,
          total_tokens: 130,
          prompt_tokens_details: { cached_tokens: 64 },
          completion_tokens_details: { reasoning_tokens: 12 },
        },
      },
    ]),
  );
  assert.deepEqual(await run(createPlugin({ plugin: "sglang", base_url: `${url}/v1`, offerings: offered })), [
    { type: "delta", reasoning: "Hm." },
    { type: "delta", text: "Sure" },
    { type: "delta", tool_call: { index: 0, id: "c1", name: "look_up", arguments: "" } },
    { type: "delta", tool_call: { index: 0, arguments: '{"q":1}' } },
    {
      type: "usage",
      input_tokens: 36,
      cache_read_tokens: 64,
      cache_write_tokens: 0,
      output_tokens: 18,
      reasoning_tokens: 12,
    },
    { type: "done", finish_reason: "tool_calls" },
  ]);
});

test("a reply that is cut off is an error, never a short answer", async (t) => {
  const { url } = await startUpstream(t, sse([{ choices: [{ delta: { content: "Half an ans" } }] }]));
  const plugin = createPlugin({ plugin: "vllm", base_url: `${url}/v1`, offerings: offered });
  await assert.rejects(run(plugin), { name: "PluginError", retryable: true });
});

test("responses API: stateless, flat tools, and system text where it is cached", async (t) => {
  const { url, seen } = await startUpstream(
    t,
    sse([
      { type: "response.reasoning_summary_text.delta", delta: "Hm." },
      { type: "response.output_text.delta", delta: "Sure" },
      {
        type: "response.output_item.added",
        output_index: 2,
        item: { type: "function_call", call_id: "c1", name: "look_up", arguments: "" },
      },
      { type: "response.function_call_arguments.delta", output_index: 2, delta: "{}" },
      {
        type: "response.completed",
        response: {
          usage: {
            input_tokens: 100,
            input_tokens_details: { cached_tokens: 40 },
            output_tokens: 30,
            output_tokens_details: { reasoning_tokens: 10 },
          },
        },
      },
    ]),
  );
  const config = { plugin: "openai-compat", api: "responses", allow_local: true, base_url: `${url}/v1` };
  const events = await run(createPlugin({ ...config, offerings: offered }), fullRequest());
  const { body, path } = seen[0]!;
  assert.equal(path, "/v1/responses");
  assert.equal(body.store, false);
  assert.equal(body.instructions, undefined);
  assert.deepEqual(body.input[0], { role: "developer", content: [{ type: "input_text", text: "Be brief." }] });
  assert.deepEqual(body.input.slice(-2), [
    { type: "function_call", call_id: "call_1", name: "look_up", arguments: '{"q":"cat"}' },
    { type: "function_call_output", call_id: "call_1", output: "A cat." },
  ]);
  assert.equal(body.tools[0].name, "look_up");
  assert.equal(body.tools[0].strict, false);
  assert.deepEqual(body.reasoning, { summary: "auto", effort: "xhigh" });
  assert.deepEqual(events.slice(-3), [
    { type: "delta", tool_call: { index: 0, arguments: "{}" } },
    {
      type: "usage",
      input_tokens: 60,
      cache_read_tokens: 40,
      cache_write_tokens: 0,
      output_tokens: 20,
      reasoning_tokens: 10,
    },
    { type: "done", finish_reason: "tool_calls" },
  ]);
});

test("anthropic: messages, thinking and cache breakpoints, and no sampling settings", async (t) => {
  process.env.TEST_ANTHROPIC_KEY = "sk-test-1234567890";
  const { url, seen } = await startUpstream(
    t,
    sse([
      { type: "message_start", message: { usage: { input_tokens: 9, cache_read_input_tokens: 50, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Hm." } },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "abc" } },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "t1", name: "look_up" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
      {
        type: "message_delta",
        delta: { stop_reason: "tool_use" },
        usage: { output_tokens: 25, output_tokens_details: { thinking_tokens: 5 } },
      },
      { type: "message_stop" },
    ]),
  );
  const plugin = createPlugin({
    plugin: "anthropic-compat",
    base_url: `${url}/v1`,
    allow_local: true,
    api_key_env: "TEST_ANTHROPIC_KEY",
    offerings: offered,
  });
  const events = await run(plugin, fullRequest());
  const { headers, body, path } = seen[0]!;
  assert.equal(path, "/v1/messages");
  assert.equal(headers.authorization, "Bearer sk-test-1234567890");
  assert.equal(headers["anthropic-version"], "2026-10-21");
  assert.deepEqual(body, {
    model: "local-name",
    max_tokens: 300,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "What is this?" },
          { type: "image", source: { type: "base64", media_type: "image/png", data: "aGk=" } },
        ],
      },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "Let me look it up.", signature: "sig" },
          { type: "text", text: "One moment." },
          { type: "tool_use", id: "call_1", name: "look_up", input: { q: "cat" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1", content: "A cat." }] },
    ],
    stream: true,
    system: [{ type: "text", text: "Be brief.", cache_control: { type: "ephemeral" } }],
    stop_sequences: ["END"],
    thinking: { type: "adaptive" },
    output_config: { effort: "max" },
    tools: [
      {
        name: "look_up",
        description: "Looks things up",
        input_schema: { type: "object", properties: {} },
      },
    ],
    tool_choice: { type: "tool", name: "look_up", disable_parallel_tool_use: true },
  });
  assert.deepEqual(events.slice(1), [
    { type: "delta", reasoning: "Hm." },
    { type: "delta", reasoning_signature: "abc" },
    { type: "delta", tool_call: { index: 0, id: "t1", name: "look_up", arguments: "" } },
    { type: "delta", tool_call: { index: 0, arguments: "{}" } },
    {
      type: "usage",
      input_tokens: 9,
      cache_read_tokens: 50,
      cache_write_tokens: 0,
      output_tokens: 20,
      reasoning_tokens: 5,
    },
    { type: "done", finish_reason: "tool_calls" },
  ]);
});

test("errors reach the buyer without keys, and say if a retry can help", async (t) => {
  process.env.TEST_UPSTREAM_KEY = "very-private-key-value";
  const answers: [number, string][] = [
    [400, '{"error":{"message":"bad schema for very-private-key-value and sk-abcdefghijklmnop"}}'],
    [401, '{"error":{"message":"invalid key very-private-key-value"}}'],
    [429, "{}"],
    [500, "stack trace"],
  ];
  const { url } = await startUpstream(t, (_seen, response) => {
    const [status, body] = answers.shift()!;
    response.writeHead(status).end(body);
  });
  const plugin = createPlugin({
    plugin: "openai-compat",
    base_url: url,
    allow_local: true,
    api_key_env: "TEST_UPSTREAM_KEY",
    offerings: offered,
  });
  const expected = [
    ["The model server refused the request: bad schema for [redacted] and [redacted]", false],
    ["The model server failed", false],
    ["The model server is busy", true],
    ["The model server failed", true],
  ] as const;
  for (const [message, retryable] of expected) {
    await assert.rejects(run(plugin), { name: "PluginError", message, retryable });
  }
});

test("external plugins: the three endpoints work over HTTP, with a token", async (t) => {
  process.env.TEST_PLUGIN_TOKEN = "plugin-token-1";
  const model = new MockModel();
  const server = createPluginServer(model, { token: "plugin-token-1" });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base_url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const plugin = createPlugin({ plugin: "external-http", base_url, api_key_env: "TEST_PLUGIN_TOKEN" });
  assert.deepEqual(await plugin.health(), { ok: true, queue_depth: 0 });
  assert.deepEqual(await plugin.offerings(), [offering]);

  const request = ask("Hi there");
  const direct: PluginEvent[] = [];
  for await (const event of model.infer(request, new AbortController().signal)) direct.push(event);
  assert.deepEqual(await run(plugin, request), direct);
  model.behaviour = "down";
  await assert.rejects(run(plugin), { message: "The model server is out of memory", retryable: true });

  await assert.rejects(createPlugin({ plugin: "external-http", base_url }).health(), /HTTP 401/);
  const garbage = await fetch(`${base_url}/plugin/infer`, {
    method: "POST",
    headers: { authorization: "Bearer plugin-token-1" },
    body: '{"model":1}',
  });
  assert.equal(garbage.status, 400);
});

test("an external plugin that sends malformed events is an error", async (t) => {
  const { url } = await startUpstream(t, sse([{ type: "usage", input_tokens: -5 }]));
  const plugin = createPlugin({ plugin: "external-http", base_url: url });
  await assert.rejects(run(plugin), { message: "The model server sent a malformed reply" });
});

test("a plugin config that is unsafe or unknown is refused", () => {
  const base = { plugin: "openai-compat", base_url: "https://api.example.com/v1", offerings: offered };
  assert.ok(createPlugin(base));
  const bad: [object, RegExp][] = [
    [{ ...base, plugin: "claude-max-oauth" }, /plugin must be one of/],
    [{ ...base, plugin: "cursor" }, /plugin must be one of/],
    [{ ...base, api_key: "sk-123" }, /api_key_env/],
    [{ ...base, api_key_env: "TEST_KEY_THAT_IS_NOT_SET" }, /TEST_KEY_THAT_IS_NOT_SET is not set/],
    [{ ...base, base_url: "http://127.0.0.1:8000/v1" }, /allow_local/],
    [{ ...base, base_url: "http://169.254.169.254/v1", allow_local: true }, /base_url/],
    [{ ...base, plugin: "vllm", base_url: "http://metadata.google.internal/v1" }, /base_url/],
    [{ ...base, base_url: "file:///etc/passwd" }, /base_url/],
  ];
  for (const [config, message] of bad) {
    assert.throws(() => createPlugin(config), (err: Error) => {
      assert.match(err.message, message);
      return err instanceof ValidationError || err instanceof Error;
    });
  }
});
