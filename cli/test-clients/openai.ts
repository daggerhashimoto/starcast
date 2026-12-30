import assert from "node:assert/strict";
import type OpenAI from "openai";

/** Continue with the same client and reply that the published web example just created. */
export async function verify(client: OpenAI, reply: OpenAI.Chat.Completions.ChatCompletion) {
  assert.equal(reply.choices[0].message.content, "ready");
  assert.equal(reply.choices[0].finish_reason, "stop");
  assert.equal(reply.usage?.prompt_tokens, 10);
  assert.equal(reply.usage?.completion_tokens, 5);

  const model = reply.model;
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [{ role: "user", content: "Call echo." }];
  const echo = { name: "echo", parameters: { type: "object", properties: { word: { type: "string" } }, required: ["word"] } };
  const invoke = (tool: boolean) => client.chat.completions.create({
    model, max_tokens: 64, stream: true, stream_options: { include_usage: true }, messages,
    tools: [{ type: "function", function: echo }],
    tool_choice: tool ? { type: "function", function: { name: echo.name } } : "none",
  });
  let id = "", name = "", args = "", text = "";
  for (const tool of [true, false]) {
    let end = false, metered = false;
    for await (const part of await invoke(tool)) {
      assert.equal(part.model, model);
      assert.equal(metered, false, "usage is terminal");
      if (part.usage) {
        assert.ok(end);
        assert.equal(part.choices.length, 0);
        assert.equal(part.usage.prompt_tokens, 10);
        assert.equal(part.usage.completion_tokens, 5);
        assert.equal(part.usage.total_tokens, 15);
        metered = true;
        continue;
      }
      const { finish_reason, delta } = part.choices[0];
      text += delta.content ?? "";
      for (const call of delta.tool_calls ?? []) {
        assert.ok(tool && call.index === 0);
        id += call.id ?? "";
        name += call.function?.name ?? "";
        args += call.function?.arguments ?? "";
      }
      if (finish_reason) {
        assert.equal(finish_reason, tool ? "tool_calls" : "stop");
        end = true;
      }
    }
    assert.ok(end && metered);
    if (tool) {
      assert.equal(id, "call_1");
      assert.equal(name, echo.name);
      assert.deepEqual(JSON.parse(args), { word: "ready" });
      messages.push(
        { role: "assistant", tool_calls: [{ type: "function", id, function: { name, arguments: args } }] },
        { role: "tool", tool_call_id: id, content: "ready" },
      );
    }
  }
  assert.equal(text, "ready");
}
