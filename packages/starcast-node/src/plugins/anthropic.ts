/** Anthropic `/messages`. */

import type {
  CanonicalInferRequest,
  ContentBlock,
  FinishReason,
  JsonRecord,
  PluginEvent,
  ToolChoice,
  Usage,
} from "@starcast/protocol";
import { PluginError } from "../plugin.js";
import { type Upstream, countOf, objectOf, textOf } from "./upstream.js";

export const DEFAULT_ANTHROPIC_VERSION = "2026-10-21";
/** From this version on, the API refuses `temperature` and `top_p`. */
const NO_SAMPLING_SINCE = "2026-10-21";

function parseArguments(text: string): JsonRecord {
  try {
    return objectOf(JSON.parse(text || "{}"));
  } catch {
    throw new PluginError("A tool call in the conversation does not hold valid JSON", false);
  }
}

function toBlock(block: ContentBlock): JsonRecord[] {
  const cache = "cache_breakpoint" in block ? { cache_control: { type: "ephemeral" } } : {};
  switch (block.type) {
    case "text":
      return block.text ? [{ type: "text", text: block.text, ...cache }] : [];
    case "image":
      return [
        {
          type: "image",
          source: { type: "base64", media_type: block.media_type, data: block.data },
          ...cache,
        },
      ];
    case "reasoning":
      // Without its signature the API refuses a thinking block.
      return block.signature
        ? [{ type: "thinking", thinking: block.text, signature: block.signature }]
        : [];
    case "tool_call":
      return [
        { type: "tool_use", id: block.id, name: block.name, input: parseArguments(block.arguments), ...cache },
      ];
    case "tool_result":
      return [
        {
          type: "tool_result",
          tool_use_id: block.tool_call_id,
          content: block.content,
          ...(block.is_error ? { is_error: true } : {}),
          ...cache,
        },
      ];
  }
}

function toAnthropicToolChoice(choice: ToolChoice, parallel: boolean | undefined): JsonRecord {
  const single = parallel === false ? { disable_parallel_tool_use: true } : {};
  if (choice === "none") return { type: "none" };
  if (choice === "auto") return { type: "auto", ...single };
  if (choice === "required") return { type: "any", ...single };
  return { type: "tool", name: choice.name, ...single };
}

export function toAnthropicRequest(
  request: CanonicalInferRequest,
  model: string,
  version: string,
): JsonRecord {
  const system = request.messages.filter((m) => m.role === "system").flatMap((m) => m.content.flatMap(toBlock));
  const messages: { role: "user" | "assistant"; content: JsonRecord[] }[] = [];
  for (const message of request.messages) {
    if (message.role === "system") continue;
    const role = message.role === "assistant" ? "assistant" : "user";
    const content = message.content.flatMap(toBlock);
    const last = messages.at(-1);
    if (last?.role === role) last.content.push(...content);
    else if (content.length > 0) messages.push({ role, content });
  }
  const { tools, tool_choice: choice, reasoning_effort: effort, response_format: format } = request;
  if (format && format.type !== "text") {
    throw new PluginError("This model does not take a response_format; use a tool instead", false);
  }
  return {
    model,
    max_tokens: request.max_output_tokens,
    messages,
    stream: true,
    ...(system.length > 0 ? { system } : {}),
    ...(request.stop ? { stop_sequences: request.stop } : {}),
    ...(version < NO_SAMPLING_SINCE ? { temperature: request.temperature, top_p: request.top_p } : {}),
    ...(effort ? { thinking: { type: "adaptive" }, output_config: { effort } } : {}),
    ...(tools?.length
      ? {
          tools: tools.map(({ name, description, parameters, cache_breakpoint }) => ({
            name,
            description,
            input_schema: { type: "object", ...parameters },
            ...(cache_breakpoint ? { cache_control: { type: "ephemeral" } } : {}),
          })),
          ...(choice || request.parallel_tool_calls === false
            ? { tool_choice: toAnthropicToolChoice(choice ?? "auto", request.parallel_tool_calls) }
            : {}),
        }
      : {}),
  };
}

const FINISH: Record<string, FinishReason> = {
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
};

/** Anthropic leaves cached tokens out of `input_tokens`, and counts thinking as output. */
function mergeUsage(known: Usage, raw: JsonRecord): Usage {
  const latest = (value: unknown, before: number) => (typeof value === "number" ? countOf(value) : before);
  const output = latest(raw.output_tokens, known.output_tokens + known.reasoning_tokens);
  const thinking = latest(objectOf(raw.output_tokens_details).thinking_tokens, known.reasoning_tokens);
  const reasoning = Math.min(thinking, output);
  return {
    input_tokens: latest(raw.input_tokens, known.input_tokens),
    cache_read_tokens: latest(raw.cache_read_input_tokens, known.cache_read_tokens),
    cache_write_tokens: latest(raw.cache_creation_input_tokens, known.cache_write_tokens),
    output_tokens: output - reasoning,
    reasoning_tokens: reasoning,
  };
}

export async function* streamMessages(
  upstream: Upstream,
  body: JsonRecord,
  signal: AbortSignal,
): AsyncGenerator<PluginEvent> {
  const calls = new Map<number, number>();
  let usage: Usage = {
    input_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 0,
    reasoning_tokens: 0,
  };
  let stopReason: string | null = null;

  for await (const event of upstream.stream("messages", body, signal)) {
    const index = countOf(event.index);
    switch (event.type) {
      case "message_start":
        usage = mergeUsage(usage, objectOf(objectOf(event.message).usage));
        yield { type: "usage", ...usage };
        break;
      case "content_block_start": {
        const block = objectOf(event.content_block);
        if (block.type !== "tool_use") break;
        calls.set(index, calls.size);
        yield {
          type: "delta",
          tool_call: { index: calls.get(index)!, id: textOf(block.id), name: textOf(block.name), arguments: "" },
        };
        break;
      }
      case "content_block_delta": {
        const delta = objectOf(event.delta);
        if (delta.type === "text_delta") yield { type: "delta", text: textOf(delta.text) };
        else if (delta.type === "thinking_delta") yield { type: "delta", reasoning: textOf(delta.thinking) };
        else if (delta.type === "signature_delta") {
          yield { type: "delta", reasoning_signature: textOf(delta.signature) };
        } else if (delta.type === "input_json_delta") {
          yield {
            type: "delta",
            tool_call: { index: calls.get(index) ?? 0, arguments: textOf(delta.partial_json) },
          };
        }
        break;
      }
      case "message_delta":
        stopReason = textOf(objectOf(event.delta).stop_reason) || stopReason;
        usage = mergeUsage(usage, objectOf(event.usage));
        yield { type: "usage", ...usage };
        break;
      case "error":
        throw upstream.streamError(event.error);
      case "message_stop":
        yield { type: "done", finish_reason: FINISH[stopReason ?? ""] ?? "stop" };
        return;
    }
  }
  throw new PluginError("The model server broke off the reply", true);
}
