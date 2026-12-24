/** OpenAI `/responses`, which its reasoning models need for tool calls. */

import type {
  CanonicalInferRequest,
  JsonRecord,
  PluginEvent,
  ToolChoice,
  Usage,
} from "@starcast/protocol";
import { PluginError } from "../plugin.js";
import { type Upstream, countOf, objectOf, textOf } from "./upstream.js";

const MIN_OUTPUT_TOKENS = 16;

function toInputItems(request: CanonicalInferRequest): JsonRecord[] {
  return request.messages.flatMap(({ role, content }) => {
    const items: JsonRecord[] = [];
    let parts: JsonRecord[] = [];
    // The API has no `instructions` here on purpose: OpenAI does not cache that field.
    const speaker = role === "system" ? "developer" : role;
    const flush = () => {
      if (parts.length > 0) items.push({ role: speaker, content: parts });
      parts = [];
    };
    for (const block of content) {
      if (block.type === "text") {
        parts.push({ type: role === "assistant" ? "output_text" : "input_text", text: block.text });
      } else if (block.type === "image") {
        parts.push({ type: "input_image", image_url: `data:${block.media_type};base64,${block.data}` });
      } else if (block.type === "tool_call") {
        flush();
        items.push({
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: block.arguments || "{}",
        });
      } else if (block.type === "tool_result") {
        flush();
        items.push({ type: "function_call_output", call_id: block.tool_call_id, output: block.content });
      }
    }
    flush();
    return items;
  });
}

const toToolChoice = (choice: ToolChoice) =>
  typeof choice === "string" ? choice : { type: "function", name: choice.name };

export function toResponsesRequest(request: CanonicalInferRequest, model: string): JsonRecord {
  const { response_format: format, reasoning_effort: effort, tools } = request;
  return {
    model,
    input: toInputItems(request),
    max_output_tokens: Math.max(request.max_output_tokens, MIN_OUTPUT_TOKENS),
    stream: true,
    store: false,
    temperature: request.temperature,
    top_p: request.top_p,
    ...(effort ? { reasoning: { summary: "auto", effort: effort === "max" ? "xhigh" : effort } } : {}),
    ...(tools?.length
      ? {
          tools: tools.map(({ name, description, parameters, strict }) => ({
            type: "function",
            name,
            description,
            parameters,
            strict: strict ?? false,
          })),
          tool_choice: request.tool_choice ? toToolChoice(request.tool_choice) : undefined,
          parallel_tool_calls: request.parallel_tool_calls,
        }
      : {}),
    ...(format
      ? {
          text: {
            format:
              format.type === "json_schema"
                ? { type: format.type, name: format.name, schema: format.schema, strict: format.strict }
                : { type: format.type },
          },
        }
      : {}),
  };
}

export function fromResponsesUsage(raw: JsonRecord): Usage {
  const details = objectOf(raw.input_tokens_details);
  const input = countOf(raw.input_tokens);
  const output = countOf(raw.output_tokens);
  const cacheRead = Math.min(countOf(details.cached_tokens), input);
  const cacheWrite = Math.min(countOf(details.cache_write_tokens), input - cacheRead);
  const reasoning = Math.min(countOf(objectOf(raw.output_tokens_details).reasoning_tokens), output);
  return {
    input_tokens: input - cacheRead - cacheWrite,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    output_tokens: output - reasoning,
    reasoning_tokens: reasoning,
  };
}

export async function* streamResponses(
  upstream: Upstream,
  body: JsonRecord,
  signal: AbortSignal,
): AsyncGenerator<PluginEvent> {
  /** Position of each tool call, by the output item it arrives in. */
  const calls = new Map<number, number>();

  for await (const event of upstream.stream("responses", body, signal)) {
    const item = objectOf(event.item);
    const outputIndex = countOf(event.output_index);
    switch (event.type) {
      case "response.output_text.delta":
      case "response.refusal.delta":
        yield { type: "delta", text: textOf(event.delta) };
        break;
      case "response.reasoning_summary_text.delta":
      case "response.reasoning_text.delta":
        yield { type: "delta", reasoning: textOf(event.delta) };
        break;
      case "response.output_item.added":
        if (item.type !== "function_call") break;
        calls.set(outputIndex, calls.size);
        yield {
          type: "delta",
          tool_call: {
            index: calls.get(outputIndex)!,
            id: textOf(item.call_id) || `call_${outputIndex}`,
            name: textOf(item.name) || "tool",
            arguments: textOf(item.arguments),
          },
        };
        break;
      case "response.function_call_arguments.delta":
        yield {
          type: "delta",
          tool_call: { index: calls.get(outputIndex) ?? 0, arguments: textOf(event.delta) },
        };
        break;
      case "error":
        throw upstream.streamError(event);
      case "response.failed":
        throw upstream.streamError(objectOf(event.response).error);
      case "response.completed":
      case "response.incomplete": {
        const response = objectOf(event.response);
        if (response.usage) yield { type: "usage", ...fromResponsesUsage(objectOf(response.usage)) };
        const cut = textOf(objectOf(response.incomplete_details).reason);
        yield {
          type: "done",
          finish_reason:
            cut === "max_output_tokens"
              ? "length"
              : cut === "content_filter"
                ? "content_filter"
                : calls.size > 0
                  ? "tool_calls"
                  : "stop",
        };
        return;
      }
    }
  }
  throw new PluginError("The model server broke off the reply", true);
}
