/**
 * Translates the three client APIs (OpenAI Chat Completions, OpenAI Responses and Anthropic
 * Messages) to the one canonical request that sellers take, and their one event stream back.
 */

import { randomBytes } from "node:crypto";
import type { MaskedSecret, SecretMasker, StreamRestorer } from "./shared/privacy.js";
import type {
  CanonicalMessage,
  ContentBlock,
  DeltaEvent,
  FinishReason,
  ReasoningEffort,
  ResponseFormat,
  ToolChoice,
  ToolSpec,
} from "./v2_protocol.js";
import type { RouteRequest } from "./v2_router.js";
import {
  type JsonRecord,
  type Usage,
  ValidationError,
  optional,
  readArray,
  readBoolean,
  readFinite,
  readInteger,
  readRecord,
  readString,
  readText,
  totalInputTokens,
  totalOutputTokens,
} from "./v2_wire.js";

export type Prompt = RouteRequest["prompt"];

/** A client's request, understood. */
export interface ClientRequest {
  model: string;
  stream: boolean;
  prompt: Prompt;
  maxOutputTokens?: number;
  /** What was left out because no seller could use it. */
  dropped: string[];
  encoder: ReplyEncoder;
}

const MAX_MESSAGES = 10_000;
const MAX_TOOLS = 1_024;
const TOOL_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const EMPTY_SCHEMA: JsonRecord = { type: "object", properties: {} };

const newId = (prefix: string): string => `${prefix}${randomBytes(12).toString("hex")}`;

// ---------------------------------------------------------------------------
// Shared readers
// ---------------------------------------------------------------------------

function readToolName(value: unknown, label: string): string {
  const name = readString(value, label);
  if (!TOOL_NAME.test(name)) {
    throw new ValidationError(`${label} must be 1 to 128 letters, digits, "-" or "_"`);
  }
  return name;
}

function readImage(url: string, label: string): ContentBlock {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match) {
    throw new ValidationError(`${label} must be a base64 data URL. Sellers do not fetch images from the web`);
  }
  return { type: "image", media_type: match[1], data: match[2] };
}

function textBlock(text: string): ContentBlock[] {
  return text === "" ? [] : [{ type: "text", text }];
}

/** Collects messages, and joins neighbours that belong to one turn of the model. */
class Conversation {
  readonly messages: CanonicalMessage[] = [];

  add(role: CanonicalMessage["role"], content: ContentBlock[]): void {
    if (content.length === 0) return;
    const last = this.messages.at(-1);
    if (last?.role === role && (role === "assistant" || role === "tool")) last.content.push(...content);
    else this.messages.push({ role, content });
  }

  finish(): CanonicalMessage[] {
    if (this.messages.length === 0) throw new ValidationError("The request has no messages");
    return this.messages;
  }
}

/** `none` has no canonical form: a seller decides what no given effort means. */
const EFFORTS: Record<string, ReasoningEffort | undefined> = {
  none: undefined,
  auto: undefined,
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "max",
  max: "max",
};

function readEffort(value: unknown, label: string): ReasoningEffort | undefined {
  const text = readString(value, label);
  if (!Object.hasOwn(EFFORTS, text)) throw new ValidationError(`${label} must be one of: ${Object.keys(EFFORTS).join(", ")}`);
  return EFFORTS[text];
}

function readStop(value: unknown, label: string): string[] | undefined {
  const list = typeof value === "string" ? [value] : readArray(value, label, 16);
  const stop = list.map((s, i) => readText(s, `${label}[${i}]`)).filter((s) => s !== "");
  return stop.length > 0 ? stop : undefined;
}

function readJsonSchema(raw: JsonRecord, label: string): ResponseFormat {
  const strict = optional(raw.strict, (v) => readBoolean(v, `${label}.strict`));
  return {
    type: "json_schema",
    name: optional(raw.name, (v) => readToolName(v, `${label}.name`)) ?? "output",
    schema: readRecord(raw.schema, `${label}.schema`),
    ...(strict === undefined ? {} : { strict }),
  };
}

type PromptOptions = { [K in keyof Omit<Prompt, "messages">]?: Prompt[K] | undefined };

/** Leaves out what is not set, and tool settings where there are no tools. */
function buildPrompt(messages: CanonicalMessage[], options: PromptOptions): Prompt {
  const { tools, tool_choice, parallel_tool_calls, ...rest } = options;
  const toolOptions = tools && tools.length > 0 ? { tools, tool_choice, parallel_tool_calls } : {};
  if (typeof tool_choice === "object" && !tools?.some((tool) => tool.name === tool_choice.name)) {
    throw new ValidationError(`tool_choice names "${tool_choice.name}", which is not among the tools`);
  }
  return Object.fromEntries(
    Object.entries({ messages, ...toolOptions, ...rest }).filter(([, value]) => value !== undefined),
  ) as unknown as Prompt;
}

const readTemperature = (v: unknown) => readFinite(v, "temperature", 0, 2);
const readTopP = (v: unknown) => readFinite(v, "top_p", 0, 1);
const readMaxTokens = (label: string) => (v: unknown) => readInteger(v, label, 1, 10_000_000);

// ---------------------------------------------------------------------------
// OpenAI Chat Completions
// ---------------------------------------------------------------------------

function readChatContent(value: unknown, label: string): ContentBlock[] {
  if (value === null || value === undefined) return [];
  if (typeof value === "string") return textBlock(value);
  return readArray(value, label, MAX_MESSAGES).flatMap((entry, i) => {
    const part = readRecord(entry, `${label}[${i}]`);
    switch (part.type) {
      case "text":
        return textBlock(readText(part.text, `${label}[${i}].text`));
      case "refusal":
        return textBlock(readText(part.refusal, `${label}[${i}].refusal`));
      case "image_url": {
        const image = readRecord(part.image_url, `${label}[${i}].image_url`);
        return [readImage(readText(image.url, `${label}[${i}].image_url.url`), `${label}[${i}].image_url.url`)];
      }
      default:
        throw new ValidationError(`${label}[${i}].type "${String(part.type)}" is not supported`);
    }
  });
}

/** A tool result is text only. Its images follow it in a message of their own. */
function addToolResult(
  conversation: Conversation,
  images: ContentBlock[],
  result: { id: string; content: ContentBlock[]; isError?: boolean; breakpoint?: boolean },
): void {
  const text = result.content.map((block) => (block.type === "text" ? block.text : "")).join("");
  const attached = result.content.filter((block) => block.type === "image");
  images.push(...attached);
  const note = attached.length > 0 ? `${text ? "\n" : ""}[${attached.length} image(s) follow]` : "";
  conversation.add("tool", [
    {
      type: "tool_result",
      tool_call_id: result.id,
      content: text + note,
      ...(result.isError ? { is_error: true } : {}),
      ...(result.breakpoint ? { cache_breakpoint: true as const } : {}),
    },
  ]);
}

export function parseChatRequest(body: unknown): ClientRequest {
  const raw = readRecord(body, "request");
  const model = readString(raw.model, "model");
  if (raw.n !== undefined && raw.n !== null && raw.n !== 1) {
    throw new ValidationError("n must be 1");
  }
  const conversation = new Conversation();
  let images: ContentBlock[] = [];
  const flushImages = () => {
    conversation.add("user", images);
    images = [];
  };
  readArray(raw.messages, "messages", MAX_MESSAGES).forEach((entry, i) => {
    const label = `messages[${i}]`;
    const message = readRecord(entry, label);
    const content = readChatContent(message.content, `${label}.content`);
    if (message.role === "tool") {
      const id = readString(message.tool_call_id, `${label}.tool_call_id`);
      addToolResult(conversation, images, { id, content });
      return;
    }
    flushImages();
    switch (message.role) {
      case "system":
      case "developer":
        conversation.add("system", content);
        break;
      case "user":
        conversation.add("user", content);
        break;
      case "assistant": {
        const reasoning = optional(message.reasoning_content, (v) =>
          readText(v, `${label}.reasoning_content`),
        );
        const calls = optional(message.tool_calls, (v) => readArray(v, `${label}.tool_calls`, MAX_TOOLS));
        conversation.add("assistant", [
          ...(reasoning ? [{ type: "reasoning" as const, text: reasoning }] : []),
          ...content,
          ...(calls ?? []).map((value, j): ContentBlock => {
            const call = readRecord(value, `${label}.tool_calls[${j}]`);
            const fn = readRecord(call.function, `${label}.tool_calls[${j}].function`);
            return {
              type: "tool_call",
              id: readString(call.id, `${label}.tool_calls[${j}].id`),
              name: readToolName(fn.name, `${label}.tool_calls[${j}].function.name`),
              arguments: readText(fn.arguments ?? "", `${label}.tool_calls[${j}].function.arguments`),
            };
          }),
        ]);
        break;
      }
      default:
        throw new ValidationError(`${label}.role "${String(message.role)}" is not supported`);
    }
  });
  flushImages();

  const dropped: string[] = [];
  const tools = optional(raw.tools, (v) => readArray(v, "tools", MAX_TOOLS))?.flatMap((entry, i) => {
    const tool = readRecord(entry, `tools[${i}]`);
    if (tool.type !== "function") {
      dropped.push(`tool of type "${String(tool.type)}"`);
      return [];
    }
    return [readFunctionTool(readRecord(tool.function, `tools[${i}].function`), `tools[${i}].function`)];
  });
  const toolChoice = optional(raw.tool_choice, (v): ToolChoice => {
    if (typeof v === "string") return readChoiceWord(v);
    const fn = readRecord(readRecord(v, "tool_choice").function, "tool_choice.function");
    return { name: readToolName(fn.name, "tool_choice.function.name") };
  });
  const format = optional(raw.response_format, (v): ResponseFormat => {
    const wanted = readRecord(v, "response_format");
    if (wanted.type === "text" || wanted.type === "json_object") return { type: wanted.type };
    if (wanted.type !== "json_schema") throw new ValidationError("response_format.type is not supported");
    return readJsonSchema(readRecord(wanted.json_schema, "response_format.json_schema"), "response_format.json_schema");
  });
  const includeUsage =
    optional(raw.stream_options, (v) => readRecord(v, "stream_options").include_usage === true) ?? false;
  const maxOutputTokens =
    optional(raw.max_completion_tokens, readMaxTokens("max_completion_tokens")) ??
    optional(raw.max_tokens, readMaxTokens("max_tokens"));

  return {
    model,
    stream: raw.stream === true,
    prompt: buildPrompt(conversation.finish(), {
      tools,
      tool_choice: toolChoice,
      parallel_tool_calls: optional(raw.parallel_tool_calls, (v) => readBoolean(v, "parallel_tool_calls")),
      response_format: format,
      reasoning_effort: optional(raw.reasoning_effort, (v) => readEffort(v, "reasoning_effort")),
      temperature: optional(raw.temperature, readTemperature),
      top_p: optional(raw.top_p, readTopP),
      seed: optional(raw.seed, (v) => readInteger(v, "seed")),
      stop: optional(raw.stop, (v) => readStop(v, "stop")),
    }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    dropped,
    encoder: new ChatEncoder(model, includeUsage),
  };
}

function readChoiceWord(value: string): ToolChoice {
  if (value === "auto" || value === "none" || value === "required") return value;
  throw new ValidationError('tool_choice must be "auto", "none", "required" or name a function');
}

function readFunctionTool(raw: JsonRecord, label: string, schemaField = "parameters"): ToolSpec {
  const description = optional(raw.description, (v) => readText(v, `${label}.description`));
  const strict = optional(raw.strict, (v) => readBoolean(v, `${label}.strict`));
  return {
    name: readToolName(raw.name, `${label}.name`),
    ...(description === undefined ? {} : { description }),
    parameters:
      optional(raw[schemaField], (v) => readRecord(v, `${label}.${schemaField}`)) ?? EMPTY_SCHEMA,
    ...(strict === undefined ? {} : { strict }),
    ...(raw.cache_control ? { cache_breakpoint: true as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// OpenAI Responses
// ---------------------------------------------------------------------------

function readResponsesContent(value: unknown, label: string): ContentBlock[] {
  if (typeof value === "string") return textBlock(value);
  return readArray(value ?? [], label, MAX_MESSAGES).flatMap((entry, i) => {
    const part = readRecord(entry, `${label}[${i}]`);
    switch (part.type) {
      case "input_text":
      case "output_text":
      case "text":
        return textBlock(readText(part.text, `${label}[${i}].text`));
      case "refusal":
        return textBlock(readText(part.refusal, `${label}[${i}].refusal`));
      case "input_image":
        return [readImage(readText(part.image_url ?? "", `${label}[${i}].image_url`), `${label}[${i}].image_url`)];
      default:
        throw new ValidationError(`${label}[${i}].type "${String(part.type)}" is not supported`);
    }
  });
}

function joinTexts(value: unknown, label: string): string {
  return (optional(value, (v) => readArray(v, label, MAX_MESSAGES)) ?? [])
    .map((entry, i) => readText(readRecord(entry, `${label}[${i}]`).text, `${label}[${i}].text`))
    .join("\n");
}

interface FunctionName { name: string; namespace: string }

/** Sellers support flat function names. Length-prefix the group to keep underscores
 * unambiguous, and decode only names declared on this particular request. */
function scopedName(namespace: string, name: string): string {
  return readToolName(`ns${namespace.length}_${namespace}_${name}`, "qualified function name");
}

function responseTools(raw: unknown, dropped: string[]) {
  const aliases = new Map<string, FunctionName>();
  const seen = new Set<string>();
  const tools: ToolSpec[] = [];
  let expanded = 0;
  function add(fn: ToolSpec) {
    if (tools.length === MAX_TOOLS) throw new ValidationError("Too many functions across tool groups");
    if (seen.has(fn.name)) throw new ValidationError("Ambiguous function name in tools");
    seen.add(fn.name);
    tools.push(fn);
  }
  for (const [i, entry] of (optional(raw, v => readArray(v, "tools", MAX_TOOLS)) ?? []).entries()) {
    const label = `tools[${i}]`;
    const tool = readRecord(entry, label);
    if (tool.type === "function") {
      if (tool.namespace != null || tool.defer_loading) throw new ValidationError("Declare ordinary functions directly or inside a namespace");
      add(readFunctionTool(tool, label));
    } else if (tool.type === "namespace") {
      if (Object.keys(tool).some(k => !["type", "name", "description", "tools"].includes(k))) {
        throw new ValidationError("Unsupported namespace option");
      }
      const namespace = readToolName(tool.name, label + ".name");
      const description = readText(tool.description, label + ".description");
      const members = readArray(tool.tools, label + ".tools", MAX_TOOLS);
      expanded += members.length * description.length;
      if (!members.length || expanded > 1_048_576) throw new ValidationError("Empty or oversized tool group");
      for (const [j, value] of members.entries()) {
        const member = `${label}.tools[${j}]`;
        const def = readRecord(value, member);
        if (def.type !== "function" || Object.keys(def).some(k =>
          !["type", "name", "description", "parameters", "strict"].includes(k))) {
          throw new ValidationError("Only ordinary functions are supported inside a namespace");
        }
        const fn = readFunctionTool(def, member);
        const name = scopedName(namespace, fn.name);
        add({ ...fn, name, description: [description, fn.description].filter(Boolean).join("\n") });
        aliases.set(name, { namespace, name: fn.name });
      }
    } else dropped.push(`tool of type "${String(tool.type)}"`);
  }
  function resolve(call: JsonRecord, label: string): string {
    const name = readToolName(call.name, label + ".name");
    if (call.namespace == null) {
      if (aliases.has(name)) throw new ValidationError("Missing namespace on a grouped function");
      return name;
    }
    const flat = scopedName(readToolName(call.namespace, label + ".namespace"), name);
    if (!aliases.has(flat)) throw new ValidationError("Unknown namespaced function");
    return flat;
  }
  return { tools, aliases, resolve };
}

export function parseResponsesRequest(body: unknown): ClientRequest {
  const raw = readRecord(body, "request");
  const model = readString(raw.model, "model");
  if (raw.previous_response_id || raw.conversation) {
    throw new ValidationError(
      "Replies are not stored, so previous_response_id and conversation are not supported. Send the whole input",
    );
  }
  if (raw.background === true) throw new ValidationError("background is not supported");

  const dropped: string[] = [];
  const { tools, aliases, resolve } = responseTools(raw.tools, dropped);
  const conversation = new Conversation();
  const instructions = optional(raw.instructions, (v) => readText(v, "instructions"));
  if (instructions) conversation.add("system", textBlock(instructions));
  let images: ContentBlock[] = [];
  const items =
    typeof raw.input === "string"
      ? [{ role: "user", content: raw.input }]
      : readArray(raw.input, "input", MAX_MESSAGES);
  items.forEach((entry, i) => {
    const label = `input[${i}]`;
    const item = readRecord(entry, label);
    if (item.type === "function_call_output") {
      addToolResult(conversation, images, {
        id: readString(item.call_id, `${label}.call_id`),
        content: readResponsesContent(item.output, `${label}.output`),
      });
      return;
    }
    conversation.add("user", images);
    images = [];
    switch (item.type ?? "message") {
      case "message": {
        const role = item.role === "developer" ? "system" : item.role;
        if (role !== "system" && role !== "user" && role !== "assistant") {
          throw new ValidationError(`${label}.role "${String(item.role)}" is not supported`);
        }
        conversation.add(role, readResponsesContent(item.content, `${label}.content`));
        break;
      }
      case "function_call":
        conversation.add("assistant", [
          {
            type: "tool_call",
            id: readString(item.call_id, `${label}.call_id`),
            name: resolve(item, label),
            arguments: readText(item.arguments ?? "", `${label}.arguments`),
          },
        ]);
        break;
      case "reasoning": {
        const text = joinTexts(item.content, `${label}.content`) || joinTexts(item.summary, `${label}.summary`);
        const signature = optional(item.encrypted_content, (v) => readText(v, `${label}.encrypted_content`));
        if (text || signature) {
          conversation.add("assistant", [{ type: "reasoning", text, ...(signature ? { signature } : {}) }]);
        }
        break;
      }
      case "item_reference":
        throw new ValidationError(`${label} refers to a stored item. Replies are not stored; send the item itself`);
      default:
        dropped.push(`input item of type "${String(item.type)}"`);
    }
  });
  conversation.add("user", images);

  const toolChoice = optional(raw.tool_choice, (v): ToolChoice => {
    if (typeof v === "string") return readChoiceWord(v);
    const choice = readRecord(v, "tool_choice");
    if (choice.type === "allowed_tools") return readChoiceWord(readString(choice.mode, "tool_choice.mode"));
    return { name: resolve(choice, "tool_choice") };
  });
  const format = optional(raw.text, (v) => {
    const wanted = optional(readRecord(v, "text").format, (f) => readRecord(f, "text.format"));
    if (!wanted) return undefined;
    if (wanted.type === "text" || wanted.type === "json_object") return { type: wanted.type } as ResponseFormat;
    if (wanted.type !== "json_schema") throw new ValidationError("text.format.type is not supported");
    return readJsonSchema(wanted, "text.format");
  });
  const maxOutputTokens = optional(raw.max_output_tokens, readMaxTokens("max_output_tokens"));

  return {
    model,
    stream: raw.stream === true,
    prompt: buildPrompt(conversation.finish(), {
      tools,
      tool_choice: toolChoice,
      parallel_tool_calls: optional(raw.parallel_tool_calls, (v) => readBoolean(v, "parallel_tool_calls")),
      response_format: format,
      reasoning_effort: optional(raw.reasoning, (v) =>
        optional(readRecord(v, "reasoning").effort, (e) => readEffort(e, "reasoning.effort")),
      ),
      temperature: optional(raw.temperature, readTemperature),
      top_p: optional(raw.top_p, readTopP),
    }),
    ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
    dropped,
    encoder: new ResponsesEncoder(model, raw, aliases),
  };
}

// ---------------------------------------------------------------------------
// Anthropic Messages
// ---------------------------------------------------------------------------

/** Claude Code puts a line with its version first. It is meant for Anthropic, and changes often. */
const ATTRIBUTION_BLOCK = /^x-anthropic-[a-z-]+:/;

function cacheMark(raw: JsonRecord): { cache_breakpoint?: true } {
  return raw.cache_control ? { cache_breakpoint: true } : {};
}

function readAnthropicBlock(raw: JsonRecord, label: string, dropped: string[]): ContentBlock[] {
  switch (raw.type) {
    case "text": {
      const text = readText(raw.text, `${label}.text`);
      return text === "" ? [] : [{ type: "text", text, ...cacheMark(raw) }];
    }
    case "image": {
      const source = readRecord(raw.source, `${label}.source`);
      if (source.type !== "base64") {
        throw new ValidationError(`${label}.source must be base64. Sellers do not fetch images from the web`);
      }
      const url = `data:${readText(source.media_type, `${label}.source.media_type`)};base64,${readText(source.data, `${label}.source.data`)}`;
      return [{ ...readImage(url, `${label}.source`), ...cacheMark(raw) } as ContentBlock];
    }
    case "document": {
      const source = readRecord(raw.source, `${label}.source`);
      if (source.type !== "text") throw new ValidationError(`${label}: only plain-text documents are supported`);
      return [{ type: "text", text: readText(source.data, `${label}.source.data`), ...cacheMark(raw) }];
    }
    case "thinking": {
      const text = readText(raw.thinking, `${label}.thinking`);
      const signature = optional(raw.signature, (v) => readText(v, `${label}.signature`));
      if (!text && !signature) return [];
      return [{ type: "reasoning", text, ...(signature ? { signature } : {}) }];
    }
    case "tool_use":
      return [
        {
          type: "tool_call",
          id: readString(raw.id, `${label}.id`),
          name: readToolName(raw.name, `${label}.name`),
          arguments: JSON.stringify(readRecord(raw.input ?? {}, `${label}.input`)),
          ...cacheMark(raw),
        },
      ];
    default:
      dropped.push(`content block of type "${String(raw.type)}"`);
      return [];
  }
}

function readAnthropicContent(value: unknown, label: string, dropped: string[]): ContentBlock[] {
  if (typeof value === "string") return textBlock(value);
  return readArray(value ?? [], label, MAX_MESSAGES).flatMap((entry, i) =>
    readAnthropicBlock(readRecord(entry, `${label}[${i}]`), `${label}[${i}]`, dropped),
  );
}

function addAnthropicUserTurn(
  conversation: Conversation,
  content: unknown,
  label: string,
  dropped: string[],
): void {
  if (typeof content === "string") {
    conversation.add("user", textBlock(content));
    return;
  }
  const rest: ContentBlock[] = [];
  readArray(content, label, MAX_MESSAGES).forEach((entry, i) => {
    const raw = readRecord(entry, `${label}[${i}]`);
    if (raw.type !== "tool_result") {
      rest.push(...readAnthropicBlock(raw, `${label}[${i}]`, dropped));
      return;
    }
    // Tool results come before anything else that the user says in the same turn.
    addToolResult(conversation, rest, {
      id: readString(raw.tool_use_id, `${label}[${i}].tool_use_id`),
      content: readAnthropicContent(raw.content, `${label}[${i}].content`, dropped),
      isError: raw.is_error === true,
      breakpoint: Boolean(raw.cache_control),
    });
  });
  conversation.add("user", rest);
}

function readThinking(raw: JsonRecord): { visible: boolean; effort: ReasoningEffort | undefined } {
  const thinking = optional(raw.thinking, (v) => readRecord(v, "thinking"));
  const effort = optional(raw.output_config, (v) =>
    optional(readRecord(v, "output_config").effort, (e) => readEffort(e, "output_config.effort")),
  );
  if (!thinking || thinking.type === "disabled") return { visible: false, effort };
  if (effort || thinking.type !== "enabled") return { visible: true, effort };
  const budget = optional(thinking.budget_tokens, readMaxTokens("thinking.budget_tokens")) ?? 0;
  return { visible: true, effort: budget < 4_096 ? "low" : budget < 16_384 ? "medium" : "high" };
}

export function parseAnthropicRequest(body: unknown): ClientRequest {
  const raw = readRecord(body, "request");
  const model = readString(raw.model, "model");
  const dropped: string[] = [];
  const conversation = new Conversation();
  if (raw.system !== undefined && raw.system !== null) {
    conversation.add(
      "system",
      readAnthropicContent(raw.system, "system", dropped).filter(
        (block) => block.type === "text" && !ATTRIBUTION_BLOCK.test(block.text),
      ),
    );
  }
  readArray(raw.messages, "messages", MAX_MESSAGES).forEach((entry, i) => {
    const message = readRecord(entry, `messages[${i}]`);
    const label = `messages[${i}].content`;
    switch (message.role) {
      case "user":
        addAnthropicUserTurn(conversation, message.content, label, dropped);
        break;
      case "assistant":
      case "system":
        conversation.add(message.role, readAnthropicContent(message.content, label, dropped));
        break;
      default:
        throw new ValidationError(`messages[${i}].role "${String(message.role)}" is not supported`);
    }
  });

  const tools = optional(raw.tools, (v) => readArray(v, "tools", MAX_TOOLS))?.flatMap((entry, i) => {
    const tool = readRecord(entry, `tools[${i}]`);
    if (tool.input_schema !== undefined) return [readFunctionTool(tool, `tools[${i}]`, "input_schema")];
    dropped.push(`tool of type "${String(tool.type)}"`);
    return [];
  });
  const choice = optional(raw.tool_choice, (v) => readRecord(v, "tool_choice"));
  const toolChoice = choice && readAnthropicChoice(choice);
  const thinking = readThinking(raw);
  const format = optional(raw.output_config, (v) =>
    optional(readRecord(v, "output_config").format, (f) =>
      readJsonSchema(readRecord(f, "output_config.format"), "output_config.format"),
    ),
  );
  const maxOutputTokens = readMaxTokens("max_tokens")(raw.max_tokens);

  return {
    model,
    stream: raw.stream === true,
    prompt: buildPrompt(conversation.finish(), {
      tools,
      tool_choice: toolChoice,
      parallel_tool_calls: choice?.disable_parallel_tool_use === true ? false : undefined,
      response_format: format,
      reasoning_effort: thinking.effort,
      temperature: optional(raw.temperature, readTemperature),
      top_p: optional(raw.top_p, readTopP),
      stop: optional(raw.stop_sequences, (v) => readStop(v, "stop_sequences")),
    }),
    maxOutputTokens,
    dropped,
    encoder: new AnthropicEncoder(model, thinking.visible),
  };
}

function readAnthropicChoice(choice: JsonRecord): ToolChoice {
  switch (choice.type) {
    case "auto":
    case "none":
      return choice.type;
    case "any":
      return "required";
    case "tool":
      return { name: readToolName(choice.name, "tool_choice.name") };
    default:
      throw new ValidationError(`tool_choice.type "${String(choice.type)}" is not supported`);
  }
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

/** Applies `mask` to all text that would reach a seller, and `maskArguments` to JSON source. */
export function maskPrompt(prompt: Prompt, masker: SecretMasker): Prompt {
  const mask = (text: string) => masker.mask(text);
  const block = (b: ContentBlock): ContentBlock => {
    switch (b.type) {
      case "text":
      case "reasoning":
        return { ...b, text: mask(b.text) };
      case "tool_call":
        return { ...b, arguments: masker.maskJsonText(b.arguments) };
      case "tool_result":
        return { ...b, content: mask(b.content) };
      case "image":
        return b;
    }
  };
  return {
    ...prompt,
    messages: prompt.messages.map((m) => ({ ...m, content: m.content.map(block) })),
    ...(prompt.tools ? { tools: masker.maskJson(prompt.tools) } : {}),
    ...(prompt.response_format ? { response_format: masker.maskJson(prompt.response_format) } : {}),
    ...(prompt.stop ? { stop: prompt.stop.map(mask) } : {}),
  };
}

// ---------------------------------------------------------------------------
// Reply blocks
// ---------------------------------------------------------------------------

export type FinishedBlock =
  | { kind: "text"; text: string }
  | { kind: "reasoning"; text: string; signature: string }
  | { kind: "tool_call"; id: string; name: string; arguments: string };

export type BlockEvent =
  | { type: "open"; index: number; block: FinishedBlock }
  | { type: "append"; index: number; kind: FinishedBlock["kind"]; text: string }
  | { type: "close"; index: number; block: FinishedBlock };

interface WaitingCall {
  id: string;
  name: string;
  arguments: string;
}

interface OpenBlock {
  index: number;
  block: FinishedBlock;
  restorer: StreamRestorer | null;
  /** The seller's number for a tool call, and its arguments as they were sent. */
  call?: { index: number; sent: string };
}

/**
 * Turns a seller's deltas into blocks that open, grow and close one after the other, which is what
 * every client format needs, and puts masked secrets back on the way.
 */
export class ReplyBlocks {
  readonly finished: FinishedBlock[] = [];
  #open: OpenBlock | null = null;
  #nextIndex = 0;
  /** Calls that started while another one was still incomplete. */
  readonly #waiting = new Map<number, WaitingCall>();
  readonly #closedCalls = new Set<number>();

  constructor(
    private readonly masker: SecretMasker | null = null,
    /** Told when a secret goes into the arguments of a tool call, which the client may run. */
    private readonly onToolSecret: (toolName: string, secret: MaskedSecret) => void = () => {},
  ) {}

  push(delta: DeltaEvent): BlockEvent[] {
    if ("tool_call" in delta) return this.#pushCall(delta.tool_call);
    if ("reasoning_signature" in delta) {
      const events = this.#ensure("reasoning");
      const block = this.#open?.block;
      if (block?.kind === "reasoning") block.signature += delta.reasoning_signature;
      // A signature seals its block. More reasoning belongs to the next one.
      return [...events, ...this.#close()];
    }
    const [kind, text] = "text" in delta ? (["text", delta.text] as const) : (["reasoning", delta.reasoning] as const);
    if (text === "") return [];
    return [...this.#ensure(kind), ...this.#append(text)];
  }

  finish(): BlockEvent[] {
    return this.#closeAll();
  }

  #pushCall(piece: { index: number; id?: string; name?: string; arguments?: string }): BlockEvent[] {
    const text = piece.arguments ?? "";
    const current = this.#open?.call;
    if (current?.index === piece.index) {
      const events = this.#append(text);
      return this.#waiting.size > 0 && isJson(current.sent) ? [...events, ...this.#startWaiting()] : events;
    }
    if (this.#closedCalls.has(piece.index)) {
      throw new ValidationError("The seller added to a tool call that was already complete");
    }
    const waiting = this.#waiting.get(piece.index);
    if (waiting) {
      waiting.arguments += text;
      return [];
    }
    this.#waiting.set(piece.index, {
      id: piece.id ?? newId("call_"),
      name: piece.name ?? "",
      arguments: text,
    });
    // Blocks cannot overlap, so a call waits until the one before it is whole.
    return current && !isJson(current.sent) ? [] : this.#startWaiting();
  }

  /** Opens waiting calls up to the first one that is still incomplete. */
  #startWaiting(): BlockEvent[] {
    const events: BlockEvent[] = [];
    for (const [index, call] of this.#waiting) {
      this.#waiting.delete(index);
      events.push(...this.#startCall(index, call));
      if (this.#waiting.size > 0 && !isJson(call.arguments)) break;
    }
    return events;
  }

  #startCall(index: number, call: WaitingCall): BlockEvent[] {
    if (call.name === "") throw new ValidationError("The seller sent a tool call without a name");
    return [
      ...this.#close(),
      ...this.#start({ kind: "tool_call", id: call.id, name: call.name, arguments: "" }, index),
      ...this.#append(call.arguments),
    ];
  }

  #ensure(kind: "text" | "reasoning"): BlockEvent[] {
    if (this.#open?.block.kind === kind) return [];
    const block: FinishedBlock = kind === "text" ? { kind, text: "" } : { kind, text: "", signature: "" };
    return [...this.#closeAll(), ...this.#start(block)];
  }

  #start(block: FinishedBlock, callIndex?: number): BlockEvent[] {
    const restorer =
      this.masker?.restorer(
        block.kind === "tool_call"
          ? { json: true, onRestore: (secret) => this.onToolSecret(block.name, secret) }
          : {},
      ) ?? null;
    const index = this.#nextIndex;
    this.#nextIndex += 1;
    this.#open = {
      index,
      block,
      restorer,
      ...(callIndex === undefined ? {} : { call: { index: callIndex, sent: "" } }),
    };
    return [{ type: "open", index, block: { ...block } }];
  }

  #append(text: string): BlockEvent[] {
    const open = this.#open;
    if (!open || text === "") return [];
    if (open.call) open.call.sent += text;
    return this.#emit(open, open.restorer ? open.restorer.push(text) : text);
  }

  #emit(open: OpenBlock, text: string): BlockEvent[] {
    if (text === "") return [];
    if (open.block.kind === "tool_call") open.block.arguments += text;
    else open.block.text += text;
    return [{ type: "append", index: open.index, kind: open.block.kind, text }];
  }

  #close(): BlockEvent[] {
    const open = this.#open;
    if (!open) return [];
    const events = this.#emit(open, open.restorer?.flush() ?? "");
    this.#open = null;
    if (open.call) this.#closedCalls.add(open.call.index);
    this.finished.push(open.block);
    return [...events, { type: "close", index: open.index, block: open.block }];
  }

  #closeAll(): BlockEvent[] {
    const events: BlockEvent[] = [];
    for (const [index, call] of this.#waiting) {
      this.#waiting.delete(index);
      events.push(...this.#startCall(index, call));
    }
    return [...events, ...this.#close()];
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Encoders
// ---------------------------------------------------------------------------

export interface ClientError {
  status: number;
  code: string;
  message: string;
}

/** Writes one reply in a client's format, as a stream or as one JSON object. */
export interface ReplyEncoder {
  /** Keeps a silent stream alive. */
  readonly keepAlive: string;
  start(usage: Usage): string;
  block(event: BlockEvent): string;
  finish(finish: FinishReason, usage: Usage): string;
  /** An error after the stream has started. */
  fail(error: ClientError): string;
  json(blocks: FinishedBlock[], finish: FinishReason, usage: Usage): unknown;
}

/** Sellers may say `stop` after a tool call. Clients only run calls if the reply ended for them. */
function endedForTools(finish: FinishReason, hasCalls: boolean): boolean {
  return hasCalls && (finish === "stop" || finish === "tool_calls");
}

const nowUnix = (): number => Math.floor(Date.now() / 1000);

class ChatEncoder implements ReplyEncoder {
  readonly keepAlive = ": keep-alive\n\n";
  readonly #id = newId("chatcmpl-");
  readonly #created = nowUnix();
  /** Tool calls are counted on their own, not among all blocks. */
  readonly #callIndexes = new Map<number, number>();

  constructor(
    private readonly model: string,
    private readonly includeUsage: boolean,
  ) {}

  start(): string {
    return this.#chunk({ role: "assistant", content: "" });
  }

  block(event: BlockEvent): string {
    if (event.type === "open" && event.block.kind === "tool_call") {
      const index = this.#callIndexes.size;
      this.#callIndexes.set(event.index, index);
      const { id, name } = event.block;
      return this.#chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] });
    }
    if (event.type !== "append") return "";
    switch (event.kind) {
      case "text":
        return this.#chunk({ content: event.text });
      case "reasoning":
        return this.#chunk({ reasoning_content: event.text });
      case "tool_call":
        return this.#chunk({
          tool_calls: [{ index: this.#callIndexes.get(event.index), function: { arguments: event.text } }],
        });
    }
  }

  finish(finish: FinishReason, usage: Usage): string {
    const end = this.#chunk({}, this.#finishReason(finish, this.#callIndexes.size > 0));
    const counts = this.includeUsage
      ? this.#event({ ...this.#base("chat.completion.chunk"), choices: [], usage: chatUsage(usage) })
      : "";
    return `${end}${counts}data: [DONE]\n\n`;
  }

  fail(error: ClientError): string {
    return this.#event(openAiError(error));
  }

  json(blocks: FinishedBlock[], finish: FinishReason, usage: Usage): unknown {
    const join = (kind: "text" | "reasoning") =>
      blocks.map((block) => (block.kind === kind ? block.text : "")).join("");
    const calls = blocks.flatMap((block) =>
      block.kind === "tool_call"
        ? [{ id: block.id, type: "function", function: { name: block.name, arguments: block.arguments } }]
        : [],
    );
    const reasoning = join("reasoning");
    return {
      ...this.#base("chat.completion"),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: join("text") || (calls.length > 0 ? null : ""),
            refusal: null,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(calls.length > 0 ? { tool_calls: calls } : {}),
          },
          logprobs: null,
          finish_reason: this.#finishReason(finish, calls.length > 0),
        },
      ],
      usage: chatUsage(usage),
    };
  }

  #finishReason(finish: FinishReason, hasCalls: boolean): string {
    if (endedForTools(finish, hasCalls)) return "tool_calls";
    return finish === "length" || finish === "content_filter" ? finish : "stop";
  }

  #base(object: string) {
    return { id: this.#id, object, created: this.#created, model: this.model };
  }

  #chunk(delta: JsonRecord, finishReason: string | null = null): string {
    return this.#event({
      ...this.#base("chat.completion.chunk"),
      choices: [{ index: 0, delta, logprobs: null, finish_reason: finishReason }],
      ...(this.includeUsage ? { usage: null } : {}),
    });
  }

  #event(value: unknown): string {
    return `data: ${JSON.stringify(value)}\n\n`;
  }
}

function chatUsage(usage: Usage) {
  return {
    prompt_tokens: totalInputTokens(usage),
    completion_tokens: totalOutputTokens(usage),
    total_tokens: totalInputTokens(usage) + totalOutputTokens(usage),
    prompt_tokens_details: { cached_tokens: usage.cache_read_tokens },
    completion_tokens_details: { reasoning_tokens: usage.reasoning_tokens },
  };
}

class ResponsesEncoder implements ReplyEncoder {
  readonly keepAlive = ": keep-alive\n\n";
  readonly #id = newId("resp_");
  readonly #created = nowUnix();
  readonly #itemIds = new Map<number, string>();
  readonly #output: JsonRecord[] = [];
  #sequence = 0;

  constructor(
    private readonly model: string,
    private readonly request: JsonRecord,
    private readonly aliases: ReadonlyMap<string, FunctionName>,
  ) {}

  start(): string {
    const response = this.#response("in_progress", [], null);
    return this.#event("response.created", { response }) + this.#event("response.in_progress", { response });
  }

  block(event: BlockEvent): string {
    const output_index = event.index;
    if (event.type === "open") {
      const item = this.#item(event.index, event.block, "in_progress");
      const added = this.#event("response.output_item.added", {
        output_index,
        item: event.block.kind === "tool_call" ? item : { ...item, content: [] },
      });
      if (event.block.kind === "tool_call") return added;
      const part = contentPart(event.block.kind, "");
      return added + this.#event("response.content_part.added", { item_id: item.id, output_index, content_index: 0, part });
    }
    const item_id = this.#itemIds.get(event.index);
    if (event.type === "append") {
      switch (event.kind) {
        case "text":
          return this.#event("response.output_text.delta", {
            item_id,
            output_index,
            content_index: 0,
            delta: event.text,
            logprobs: [],
          });
        case "reasoning":
          return this.#event("response.reasoning_text.delta", {
            item_id,
            output_index,
            content_index: 0,
            delta: event.text,
          });
        case "tool_call":
          return this.#event("response.function_call_arguments.delta", { item_id, output_index, delta: event.text });
      }
    }
    const { block } = event;
    const item = this.#item(event.index, block, "completed");
    this.#output.push(item);
    // Each event takes the next number when it is built, so they are built in their order.
    const events: string[] = [];
    if (block.kind === "tool_call") {
      const done = { item_id, output_index, name: item.name, arguments: block.arguments };
      events.push(this.#event("response.function_call_arguments.done", done));
    } else {
      const at = { item_id, output_index, content_index: 0 };
      events.push(
        block.kind === "text"
          ? this.#event("response.output_text.done", { ...at, text: block.text, logprobs: [] })
          : this.#event("response.reasoning_text.done", { ...at, text: block.text }),
        this.#event("response.content_part.done", { ...at, part: contentPart(block.kind, block.text) }),
      );
    }
    events.push(this.#event("response.output_item.done", { output_index, item }));
    return events.join("");
  }

  finish(finish: FinishReason, usage: Usage): string {
    const response = this.#finished(this.#output, finish, usage);
    return this.#event(`response.${String(response.status)}`, { response });
  }

  fail(error: ClientError): string {
    const response = {
      ...this.#response("failed", this.#output, null),
      error: { code: error.status === 429 ? "rate_limit_exceeded" : "server_error", message: error.message },
    };
    return this.#event("response.failed", { response });
  }

  json(blocks: FinishedBlock[], finish: FinishReason, usage: Usage): unknown {
    return this.#finished(blocks.map((block, i) => this.#item(i, block, "completed")), finish, usage);
  }

  #finished(output: JsonRecord[], finish: FinishReason, usage: Usage): JsonRecord {
    const reason =
      finish === "length" ? "max_output_tokens" : finish === "content_filter" ? "content_filter" : null;
    return {
      ...this.#response(reason ? "incomplete" : "completed", output, usage),
      incomplete_details: reason ? { reason } : null,
    };
  }

  #item(index: number, block: FinishedBlock, status: string): JsonRecord {
    const prefix = { text: "msg_", reasoning: "rs_", tool_call: "fc_" }[block.kind];
    const id = this.#itemIds.get(index) ?? newId(prefix);
    this.#itemIds.set(index, id);
    switch (block.kind) {
      case "text":
        return { id, type: "message", status, role: "assistant", content: [contentPart("text", block.text)] };
      case "reasoning":
        return {
          id,
          type: "reasoning",
          status,
          summary: [],
          content: [contentPart("reasoning", block.text)],
          // Comes back with the next request, where the seller's model may want its signature.
          encrypted_content: block.signature || null,
        };
      case "tool_call":
        return { id, type: "function_call", status, call_id: block.id,
          ...(this.aliases.get(block.name) ?? { name: block.name }), arguments: block.arguments };
    }
  }

  #response(status: string, output: JsonRecord[], usage: Usage | null): JsonRecord {
    const { request } = this;
    return {
      id: this.#id,
      object: "response",
      created_at: this.#created,
      status,
      error: null,
      incomplete_details: null,
      instructions: request.instructions ?? null,
      max_output_tokens: request.max_output_tokens ?? null,
      model: this.model,
      output,
      parallel_tool_calls: request.parallel_tool_calls ?? true,
      previous_response_id: null,
      reasoning: { effort: null, summary: null, ...(request.reasoning as JsonRecord | undefined) },
      store: false,
      temperature: request.temperature ?? null,
      text: request.text ?? { format: { type: "text" } },
      tool_choice: request.tool_choice ?? "auto",
      tools: request.tools ?? [],
      top_p: request.top_p ?? null,
      truncation: "disabled",
      usage: usage && {
        input_tokens: totalInputTokens(usage),
        input_tokens_details: {
          cached_tokens: usage.cache_read_tokens,
          cache_write_tokens: usage.cache_write_tokens,
        },
        output_tokens: totalOutputTokens(usage),
        output_tokens_details: { reasoning_tokens: usage.reasoning_tokens },
        total_tokens: totalInputTokens(usage) + totalOutputTokens(usage),
      },
      metadata: request.metadata ?? {},
    };
  }

  #event(type: string, fields: JsonRecord): string {
    const data = JSON.stringify({ type, sequence_number: this.#sequence, ...fields });
    this.#sequence += 1;
    return `event: ${type}\ndata: ${data}\n\n`;
  }
}

function contentPart(kind: "text" | "reasoning", text: string): JsonRecord {
  return kind === "text"
    ? { type: "output_text", text, annotations: [], logprobs: [] }
    : { type: "reasoning_text", text };
}

class AnthropicEncoder implements ReplyEncoder {
  readonly keepAlive = 'event: ping\ndata: {"type": "ping"}\n\n';
  readonly #id = newId("msg_");
  /** Blocks are numbered without the thinking that is left out. */
  readonly #indexes = new Map<number, number>();
  #hasCalls = false;

  constructor(
    private readonly model: string,
    /** Clients that did not ask for thinking do not expect such blocks. */
    private readonly showThinking: boolean,
  ) {}

  start(usage: Usage): string {
    return this.#event("message_start", {
      message: { ...this.#message([], null), usage: { ...anthropicUsage(usage), output_tokens: 0 } },
    });
  }

  block(event: BlockEvent): string {
    if (event.type === "open") {
      const { block } = event;
      if (block.kind === "reasoning" && !this.showThinking) return "";
      const index = this.#indexes.size;
      this.#indexes.set(event.index, index);
      if (block.kind === "tool_call") this.#hasCalls = true;
      const content_block =
        block.kind === "text"
          ? { type: "text", text: "" }
          : block.kind === "reasoning"
            ? { type: "thinking", thinking: "", signature: "" }
            : { type: "tool_use", id: block.id, name: block.name, input: {} };
      return this.#event("content_block_start", { index, content_block });
    }
    const index = this.#indexes.get(event.index);
    if (index === undefined) return "";
    if (event.type === "append") {
      const delta =
        event.kind === "text"
          ? { type: "text_delta", text: event.text }
          : event.kind === "reasoning"
            ? { type: "thinking_delta", thinking: event.text }
            : { type: "input_json_delta", partial_json: event.text };
      return this.#event("content_block_delta", { index, delta });
    }
    const signature =
      event.block.kind === "reasoning" && event.block.signature
        ? this.#event("content_block_delta", {
            index,
            delta: { type: "signature_delta", signature: event.block.signature },
          })
        : "";
    return signature + this.#event("content_block_stop", { index });
  }

  finish(finish: FinishReason, usage: Usage): string {
    return (
      this.#event("message_delta", {
        delta: { stop_reason: this.#stopReason(finish, this.#hasCalls), stop_sequence: null },
        usage: anthropicUsage(usage),
      }) + this.#event("message_stop", {})
    );
  }

  fail(error: ClientError): string {
    const { type: _type, ...body } = anthropicError(error);
    return this.#event("error", body);
  }

  json(blocks: FinishedBlock[], finish: FinishReason, usage: Usage): unknown {
    const content = blocks.flatMap((block): JsonRecord[] => {
      switch (block.kind) {
        case "text":
          return [{ type: "text", text: block.text }];
        case "reasoning":
          return this.showThinking
            ? [{ type: "thinking", thinking: block.text, signature: block.signature }]
            : [];
        case "tool_call":
          return [{ type: "tool_use", id: block.id, name: block.name, input: readInput(block, finish) }];
      }
    });
    const hasCalls = blocks.some((block) => block.kind === "tool_call");
    return { ...this.#message(content, this.#stopReason(finish, hasCalls)), usage: anthropicUsage(usage) };
  }

  #stopReason(finish: FinishReason, hasCalls: boolean): string {
    if (endedForTools(finish, hasCalls)) return "tool_use";
    if (finish === "length") return "max_tokens";
    return finish === "content_filter" ? "refusal" : "end_turn";
  }

  #message(content: JsonRecord[], stopReason: string | null): JsonRecord {
    return {
      id: this.#id,
      type: "message",
      role: "assistant",
      model: this.model,
      content,
      stop_reason: stopReason,
      stop_sequence: null,
    };
  }

  #event(type: string, fields: JsonRecord): string {
    return `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
  }
}

function anthropicUsage(usage: Usage) {
  return {
    input_tokens: usage.input_tokens,
    cache_creation_input_tokens: usage.cache_write_tokens,
    cache_read_input_tokens: usage.cache_read_tokens,
    output_tokens: totalOutputTokens(usage),
  };
}

function readInput(call: { name: string; arguments: string }, finish: FinishReason): unknown {
  if (call.arguments.trim() === "") return {};
  try {
    return readRecord(JSON.parse(call.arguments), "input");
  } catch {
    // Cut off by the output limit, which clients see from the stop reason and then do not run it.
    if (finish === "length") return {};
    throw new ValidationError(`The model called "${call.name}" with arguments that are not a JSON object`);
  }
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

const ANTHROPIC_ERROR_TYPES: Record<number, string> = {
  400: "invalid_request_error",
  401: "authentication_error",
  402: "billing_error",
  403: "permission_error",
  404: "not_found_error",
  413: "request_too_large",
  429: "rate_limit_error",
  503: "overloaded_error",
};

export function anthropicError(error: ClientError) {
  return {
    type: "error",
    error: { type: ANTHROPIC_ERROR_TYPES[error.status] ?? "api_error", message: error.message },
  };
}

export function openAiError(error: ClientError) {
  const type =
    error.status === 429
      ? "rate_limit_error"
      : error.status === 402
        ? "insufficient_quota"
        : error.status < 500
          ? "invalid_request_error"
          : "server_error";
  return { error: { message: error.message, type, param: null, code: error.code } };
}
