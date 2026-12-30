/**
 * The plugins that ship with the node, made from the seller's config file. All of them speak a
 * public inference protocol to an endpoint the seller runs or has a key for. Plugins that resell a
 * consumer subscription do not belong here.
 */

import {
  BUYER_PROTOCOLS,
  type HardwareHint,
  type JsonRecord,
  ValidationError,
  classifyHost,
  optional,
  readArray,
  readBoolean,
  readInteger,
  readOneOf,
  readPricing,
  readRecord,
  readString,
} from "@starcast/protocol";
import type { SellerPlugin } from "../plugin.js";
import { DEFAULT_ANTHROPIC_VERSION, streamMessages, toAnthropicRequest } from "./anthropic.js";
import { ExternalPlugin } from "./external.js";
import { ModelServerPlugin, type OfferingConfig, type ServerKind } from "./model_server.js";
import { type ChatDialect, streamChat, toChatRequest } from "./openai_chat.js";
import { streamResponses, toResponsesRequest } from "./openai_responses.js";
import { Upstream } from "./upstream.js";

export const PLUGIN_NAMES = [
  "vllm",
  "sglang",
  "ollama",
  "openai-compat",
  "anthropic-compat",
  "external-http",
] as const;
export type PluginName = (typeof PLUGIN_NAMES)[number];

/** These usually run next to the node. The others need `allow_local` for a private address. */
const LOCAL_PLUGINS: readonly PluginName[] = ["vllm", "sglang", "ollama", "external-http"];

const chat = (dialect: ChatDialect): ServerKind["run"] => (upstream, request, model, signal) =>
  streamChat(upstream, toChatRequest(request, model, dialect), signal);

function serverKind(name: Exclude<PluginName, "external-http">, raw: JsonRecord): ServerKind {
  // Only vLLM is known to have it. Other servers may, so the seller can turn it on.
  const continuousUsage =
    optional(raw.continuous_usage, (v) => readBoolean(v, "continuous_usage")) ?? name === "vllm";
  const local: ChatDialect = { maxTokensField: "max_tokens", maxEffort: "high", continuousUsage };
  switch (name) {
    case "vllm":
      return {
        healthPath: "/health",
        queueMetric: "vllm:num_requests_waiting",
        listsModels: true,
        run: chat(local),
      };
    case "sglang":
      return { healthPath: "/health", queueMetric: "sglang:num_queue_reqs", listsModels: true, run: chat(local) };
    case "ollama":
      return { healthPath: "/api/version", listsModels: true, run: chat(local) };
    case "openai-compat": {
      const api = readOneOf(raw.api ?? "chat", "api", ["chat", "responses"]);
      const maxTokensField = readOneOf(raw.max_tokens_field ?? "max_tokens", "max_tokens_field", [
        "max_tokens",
        "max_completion_tokens",
      ]);
      return {
        healthPath: "models",
        listsModels: false,
        run:
          api === "chat"
            ? chat({ ...local, maxTokensField })
            : (upstream, request, model, signal) =>
                streamResponses(upstream, toResponsesRequest(request, model), signal),
      };
    }
    case "anthropic-compat": {
      const version = anthropicVersion(raw);
      return {
        healthPath: "models",
        listsModels: false,
        run: (upstream, request, model, signal) =>
          streamMessages(upstream, toAnthropicRequest(request, model, version), signal),
      };
    }
  }
}

const anthropicVersion = (raw: JsonRecord) =>
  optional(raw.anthropic_version, (v) => readString(v, "anthropic_version", 32)) ?? DEFAULT_ANTHROPIC_VERSION;

function readOfferingConfig(value: unknown, label: string): OfferingConfig {
  const raw = readRecord(value, label);
  const config: OfferingConfig = {
    service_id: readString(raw.service_id, `${label}.service_id`, 128),
    pricing_nusd: readPricing(raw.pricing_nusd, `${label}.pricing_nusd`),
  };
  const set = <K extends keyof OfferingConfig>(key: K, read: (v: unknown) => OfferingConfig[K]) => {
    const present = optional(raw[key], read);
    if (present !== undefined) config[key] = present;
  };
  set("upstream_model", (v) => readString(v, `${label}.upstream_model`));
  set("aliases", (v) => readArray(v, `${label}.aliases`, 16).map((a) => readString(a, `${label}.aliases`, 128)));
  set("protocols", (v) =>
    readArray(v, `${label}.protocols`, 8).map((p) => readOneOf(p, `${label}.protocols`, BUYER_PROTOCOLS)),
  );
  set("context_length", (v) => readInteger(v, `${label}.context_length`, 1));
  set("max_output_tokens", (v) => readInteger(v, `${label}.max_output_tokens`, 1));
  set("supports_tools", (v) => readBoolean(v, `${label}.supports_tools`));
  set("supports_reasoning", (v) => readBoolean(v, `${label}.supports_reasoning`));
  // The manifest check covers its fields.
  set("hardware_hint", (v) => readRecord(v, `${label}.hardware_hint`) as unknown as HardwareHint);
  return config;
}

/** Builds a plugin from one entry of `plugins` in the config file. */
export function createPlugin(value: unknown, label = "plugin", _stateDir?: string, lmStudio = false): SellerPlugin {
  const raw = readRecord(value, label);
  const name = readOneOf(raw.plugin, `${label}.plugin`, PLUGIN_NAMES);
  if ("api_key" in raw) {
    throw new ValidationError(`${label}.api_key: put the key in an environment variable and name it in api_key_env`);
  }
  const baseUrl = readString(raw.base_url, `${label}.base_url`, 512);
  const apiKeyEnv = optional(raw.api_key_env, (v) => readString(v, `${label}.api_key_env`));
  const allowLocal =
    LOCAL_PLUGINS.includes(name) ||
    process.env.STARCAST_ALLOW_LOCAL_UPSTREAMS === "1" ||
    (optional(raw.allow_local, (v) => readBoolean(v, `${label}.allow_local`)) ?? false);
  if (!allowLocal && URL.canParse(baseUrl) && classifyHost(new URL(baseUrl).hostname) === "local") {
    throw new ValidationError(`${label}.base_url is a local address; set allow_local to use it`);
  }
  const authHeader = optional(raw.auth_header, (v) =>
    readOneOf(v, `${label}.auth_header`, ["bearer", "x-api-key"] as const),
  );
  const upstream = new Upstream({
    baseUrl,
    allowLocal,
    localExpenses: optional(raw.local_expenses, (v) => readBoolean(v, `${label}.local_expenses`)) ?? false,
    ...(apiKeyEnv ? { apiKeyEnv } : {}),
    ...(authHeader ? { authHeader } : {}),
    ...(name === "anthropic-compat" ? { headers: { "anthropic-version": anthropicVersion(raw) } } : {}),
  });
  if (name === "external-http") return new ExternalPlugin(upstream);

  const offerings = readArray(raw.offerings, `${label}.offerings`, 64).map((offering, i) =>
    readOfferingConfig(offering, `${label}.offerings[${i}]`),
  );
  const kind = serverKind(name, raw);
  if (lmStudio && name === "openai-compat") {
    kind.contextBackend = "lmstudio";
    kind.listsModels = true;
  }
  return new ModelServerPlugin(name, upstream, kind, offerings);
}
