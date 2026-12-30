import assert from "node:assert/strict";
import type Anthropic from "@anthropic-ai/sdk";

export async function verify(client: Anthropic, reply: Anthropic.Message) {
  const first = reply.content[0];
  assert.ok(first.type === "text" && first.text === "ready");
  assert.equal(reply.stop_reason, "end_turn");
  assert.equal(reply.usage.input_tokens, 10);
  assert.equal(reply.usage.output_tokens, 5);

  const messages: Anthropic.MessageParam[] = [{ role: "user", content: "Call echo." }];
  const model = reply.model;
  const echo = { name: "echo", input_schema: {
    type: "object" as const, properties: { word: { type: "string" } }, required: ["word"],
  } };
  let id = "", name = "", args = "", text = "";
  for (const tool of [true, false]) {
    const stream = await client.messages.create({
      model, messages, max_tokens: 64, stream: true, tools: [echo],
      tool_choice: tool ? { type: "tool", name: echo.name } : { type: "none" },
    });
    let started = false, metered = false, stopped = false;
    for await (const event of stream) {
      assert.equal(stopped, false);
      if (event.type === "message_start") {
        assert.equal(event.message.model, model);
        started = true;
      }
      if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
        assert.ok(tool && !id);
        id = event.content_block.id;
        name = event.content_block.name;
      }
      if (event.type === "content_block_delta") {
        if (event.delta.type === "input_json_delta") args += event.delta.partial_json;
        if (event.delta.type === "text_delta") text += event.delta.text;
      }
      if (event.type === "message_delta") {
        assert.equal(event.delta.stop_reason, tool ? "tool_use" : "end_turn");
        assert.equal(event.usage.input_tokens, 10);
        assert.equal(event.usage.output_tokens, 5);
        metered = true;
      }
      if (event.type === "message_stop") {
        assert.ok(started && metered);
        stopped = true;
      }
    }
    assert.ok(stopped);
    if (tool) {
      assert.equal(id, "call_1");
      assert.equal(name, echo.name);
      const input = JSON.parse(args);
      assert.deepEqual(input, { word: "ready" });
      messages.push(
        { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ready" }] },
      );
    }
  }
  assert.equal(text, "ready");
}
