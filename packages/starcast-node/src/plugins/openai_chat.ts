/** OpenAI `/chat/completions`, which vLLM, SGLang, Ollama and most hosted servers speak. */

import type {
  CanonicalInferRequest,
  ContentBlock,
  FinishReason,
  JsonRecord,
  PluginEvent,
  ReasoningEffort,
  ToolChoice,
  Usage,
} from "@starcast/protocol";
import { PluginError } from "../plugin.js";
import { type Upstream, countOf, listOf, objectOf, textOf } from "./upstream.js";

export interface ChatDialect {
  /** OpenAI's newer models only accept `max_completion_tokens`; many other servers only `max_tokens`. */
  maxTokensField: "max_tokens" | "max_completion_tokens";
  /** What the server calls the highest reasoning effort. */
  maxEffort: string;
  /** Ask for a usage count with every piece, so that a stopped reply can still be billed. */
  continuousUsage: boolean;
}

const textIn = (content: ContentBlock[]) =>
  content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("");

function toChatMessages(request: CanonicalInferRequest): JsonRecord[] {
  return request.messages.flatMap(({ role, content }): JsonRecord[] => {
    const results = content.flatMap((block) =>
      block.type === "tool_result"
        ? [{ role: "tool", tool_call_id: block.tool_call_id, content: block.content }]
        : [],
    );
    if (role === "tool") return results;
    if (role === "assistant") {
      const calls = content.flatMap((block) =>
        block.type === "tool_call"
          ? [{ id: block.id, type: "function", function: { name: block.name, arguments: block.arguments } }]
          : [],
      );
      const text = textIn(content);
      return [{ role, content: text || null, ...(calls.length > 0 ? { tool_calls: calls } : {}) }];
    }
    if (!content.some((block) => block.type === "image")) return [...results, { role, content: textIn(content) }];
    const parts = content.flatMap((block): JsonRecord[] => {
      if (block.type === "text") return [{ type: "text", text: block.text }];
      if (block.type !== "image") return [];
      return [{ type: "image_url", image_url: { url: `data:${block.media_type};base64,${block.data}` } }];
    });
    return [...results, { role, content: parts }];
  });
}

const toChatToolChoice = (choice: ToolChoice) =>
  typeof choice === "string" ? choice : { type: "function", function: { name: choice.name } };

export function toChatRequest(
  request: CanonicalInferRequest,
  model: string,
  dialect: ChatDialect,
): JsonRecord {
  const { response_format: format, tools } = request;
  const effort = (value: ReasoningEffort) => (value === "max" ? dialect.maxEffort : value);
  return {
    model,
    messages: toChatMessages(request),
    stream: true,
    stream_options: {
      include_usage: true,
      ...(dialect.continuousUsage ? { continuous_usage_stats: true } : {}),
    },
    [dialect.maxTokensField]: request.max_output_tokens,
    temperature: request.temperature,
    top_p: request.top_p,
    seed: request.seed,
    stop: request.stop,
    ...(request.reasoning_effort ? { reasoning_effort: effort(request.reasoning_effort) } : {}),
    ...(tools?.length
      ? {
          tools: tools.map(({ name, description, parameters, strict }) => ({
            type: "function",
            function: { name, description, parameters, strict },
          })),
          tool_choice: request.tool_choice ? toChatToolChoice(request.tool_choice) : undefined,
          parallel_tool_calls: request.parallel_tool_calls,
        }
      : {}),
    ...(format
      ? {
          response_format:
            format.type === "json_schema"
              ? {
                  type: format.type,
                  json_schema: { name: format.name, schema: format.schema, strict: format.strict },
                }
              : { type: format.type },
        }
      : {}),
  };
}

/**
 * OpenAI counts cached tokens inside `prompt_tokens` and reasoning inside `completion_tokens`.
 * Some servers leave reasoning outside, which shows in `total_tokens`.
 */
export function fromChatUsage(raw: JsonRecord): Usage {
  const promptDetails = objectOf(raw.prompt_tokens_details);
  const prompt = countOf(raw.prompt_tokens);
  const completion = countOf(raw.completion_tokens);
  const cacheRead = Math.min(countOf(promptDetails.cached_tokens), prompt);
  const cacheWrite = Math.min(countOf(promptDetails.cache_write_tokens), prompt - cacheRead);
  const reasoning = countOf(objectOf(raw.completion_tokens_details).reasoning_tokens);
  const separate = reasoning > 0 && countOf(raw.total_tokens) === prompt + completion + reasoning;
  return {
    input_tokens: prompt - cacheRead - cacheWrite,
    cache_read_tokens: cacheRead,
    cache_write_tokens: cacheWrite,
    output_tokens: separate ? completion : Math.max(completion - reasoning, 0),
    reasoning_tokens: separate ? reasoning : Math.min(reasoning, completion),
  };
}

const FINISH: Record<string, FinishReason> = {
  length: "length",
  tool_calls: "tool_calls",
  function_call: "tool_calls",
  content_filter: "content_filter",
};

export async function* streamChat(
  upstream: Upstream,
  body: JsonRecord,
  signal: AbortSignal,
): AsyncGenerator<PluginEvent> {
  const started = new Set<number>();
  let finish: string | null = null;

  for await (const chunk of upstream.stream("chat/completions", body, signal)) {
    if (chunk.error) throw upstream.streamError(chunk.error);
    const choice = listOf(chunk.choices)[0];
    const delta = objectOf(choice?.delta);

    const reasoning = textOf(delta.reasoning_content) || textOf(delta.reasoning);
    if (reasoning) yield { type: "delta", reasoning };
    const text = textOf(delta.content);
    if (text) yield { type: "delta", text };

    for (const call of listOf(delta.tool_calls)) {
      const index = countOf(call.index);
      const fn = objectOf(call.function);
      const first = !started.has(index);
      started.add(index);
      yield {
        type: "delta",
        tool_call: {
          index,
          ...(first ? { id: textOf(call.id) || `call_${index}`, name: textOf(fn.name) || "tool" } : {}),
          arguments: textOf(fn.arguments),
        },
      };
    }
    if (chunk.usage) yield { type: "usage", ...fromChatUsage(objectOf(chunk.usage)) };
    finish = textOf(choice?.finish_reason) || finish;
  }

  if (finish === null) throw new PluginError("The model server broke off the reply", true);
  // Some servers say "stop" after a tool call that the request had named.
  const reason = FINISH[finish] ?? (started.size > 0 ? "tool_calls" : "stop");
  yield { type: "done", finish_reason: reason };
}
