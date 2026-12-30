/** The built-in plugins for model servers: the same shape, with small differences per server. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  BUYER_PROTOCOLS,
  type BuyerProtocol,
  type CanonicalInferRequest,
  type HardwareHint,
  type JsonRecord,
  type OfferingSpec,
  type PluginEvent,
  type PricingNusd,
  classifyHost,
} from "@starcast/protocol";
import type { PluginHealth, SellerPlugin } from "../plugin.js";
import { type Upstream, countOf, listOf } from "./upstream.js";

/** One model as the seller's config file names it. The rest is found out or filled in. */
export interface OfferingConfig {
  service_id: string;
  pricing_nusd: PricingNusd;
  /** What the server calls the model, if not `service_id`. */
  upstream_model?: string;
  aliases?: string[];
  protocols?: BuyerProtocol[];
  /** May be left out if the server reports it, as vLLM and SGLang do. */
  context_length?: number;
  max_output_tokens?: number;
  supports_tools?: boolean;
  supports_reasoning?: boolean;
  hardware_hint?: HardwareHint;
}

export interface ServerKind {
  /** LM Studio uses the generic OpenAI adapter but has its own metadata endpoint. */
  contextBackend?: "lmstudio";
  /** Path that answers 200 when the server is up. */
  healthPath: string;
  /** Prometheus metric that counts waiting requests, if the server has one. */
  queueMetric?: string;
  /** Whether `GET <base_url>/models` lists the models being served. */
  listsModels: boolean;
  run(
    upstream: Upstream,
    request: CanonicalInferRequest,
    model: string,
    signal: AbortSignal,
  ): AsyncIterable<PluginEvent>;
}

const DEFAULT_MAX_OUTPUT_TOKENS = 16_384;

/** The active instance can have much less context than the model supports in principle. */
export async function loadedContexts(
  backend: string, baseUrl: string, get: (path: string) => Promise<JsonRecord>,
): Promise<Map<string, number>> {
  const limits = new Map<string, number>();
  const ollama = backend === "ollama";
  if ((!ollama && backend !== "lmstudio") || !/^(localhost|127(\.\d+){3}|\[::1\])$/.test(new URL(baseUrl).hostname)) {
    return limits;
  }
  const reply = await get(ollama ? "/api/ps" : "/api/v0/models").catch(() => null);
  const rows = ollama ? reply?.models : reply?.data;
  if (!Array.isArray(rows)) return limits;
  for (const row of rows) {
    const id = ollama ? row?.name : row?.id;
    const length = ollama ? row?.context_length : row?.loaded_context_length;
    if (typeof id === "string" && Number.isSafeInteger(length) && length > 0) {
      limits.set(id, Math.min(length, limits.get(id) ?? length));
    }
  }
  return limits;
}

export function contextLimit(listed: number | undefined, loaded: number | undefined): number | undefined {
  return listed && loaded ? Math.min(listed, loaded) : listed ?? loaded;
}

export class ModelServerPlugin implements SellerPlugin {
  constructor(
    readonly name: string,
    private readonly upstream: Upstream,
    private readonly kind: ServerKind,
    private readonly configs: readonly OfferingConfig[],
  ) {}

  async health(): Promise<PluginHealth> {
    const [status, queueDepth, gpu] = await Promise.all([
      this.upstream.get(this.kind.healthPath).catch(() => null),
      this.#queueDepth(),
      this.#localGpu(),
    ]);
    await status?.body?.cancel();
    return {
      ok: status?.ok ?? false,
      queue_depth: queueDepth,
      ...(gpu ? { vram_free_mb: gpu.freeMb } : {}),
    };
  }

  async offerings(): Promise<OfferingSpec[]> {
    const [contexts, loaded, gpu] = await Promise.all([
      this.kind.listsModels ? this.#servedModels() : null,
      loadedContexts(this.kind.contextBackend ?? this.name, this.upstream.baseUrl, (path) => this.upstream.getJson(path)),
      this.#localGpu(),
    ]);
    return this.configs.flatMap((config): OfferingSpec[] => {
      const model = config.upstream_model ?? config.service_id;
      if (contexts && !contexts.has(model)) {
        console.error(`[starcast-node] ${this.name} does not serve ${model}, so it is not offered`);
        return [];
      }
      const reported = contextLimit(contexts?.get(model), loaded.get(model));
      const context = config.context_length ?? reported;
      if (!context) {
        throw new Error(`Set context_length for ${config.service_id}: ${this.name} does not report it`);
      }
      if (reported && context > reported) {
        console.error(`[starcast-node] ${config.service_id} needs ${context} context tokens but the server reports ${reported}. Offer withheld.`);
        return [];
      }
      const hardware = config.hardware_hint ?? (gpu ? { gpu: gpu.name, vram_gb: gpu.totalGb } : null);
      return [
        {
          service_id: config.service_id,
          aliases: config.aliases ?? [],
          protocols: config.protocols ?? [...BUYER_PROTOCOLS],
          modality: "text",
          verification_tier: "community",
          context_length: context,
          max_output_tokens: config.max_output_tokens ?? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, context),
          pricing_nusd: config.pricing_nusd,
          ...(config.supports_tools === undefined ? {} : { supports_tools: config.supports_tools }),
          ...(config.supports_reasoning === undefined ? {} : { supports_reasoning: config.supports_reasoning }),
          ...(hardware ? { hardware_hint: hardware } : {}),
          tee_attestation_url: null,
        },
      ];
    });
  }

  infer(request: CanonicalInferRequest, signal: AbortSignal, context?: import("./provider_budget.js").ExpenseContext): AsyncIterable<PluginEvent> {
    const config = this.configs.find((c) => c.service_id === request.service_id);
    return this.kind.run(this.upstream.forAttempt(context), request, config?.upstream_model ?? request.service_id, signal);
  }

  /** Model names with their context length, where the server tells it. */
  async #servedModels(): Promise<Map<string, number | undefined>> {
    const models = listOf((await this.upstream.getJson("models")).data);
    return new Map(models.map((m) => [String(m.id), countOf(m.max_model_len) || undefined]));
  }

  async #queueDepth(): Promise<number> {
    const { queueMetric } = this.kind;
    if (!queueMetric) return 0;
    try {
      const text = await (await this.upstream.get("/metrics")).text();
      const values = text
        .split("\n")
        .filter((line) => line.startsWith(`${queueMetric}{`) || line.startsWith(`${queueMetric} `))
        .map((line) => Number(line.slice(line.lastIndexOf(" ") + 1)));
      return Math.max(0, Math.round(values.reduce((sum, value) => sum + (value || 0), 0)));
    } catch {
      return 0;
    }
  }

  /** The GPU of this machine, if the model server runs here too. */
  async #localGpu(): Promise<Gpu | null> {
    return classifyHost(new URL(this.upstream.baseUrl).hostname) === "local" ? readGpu() : null;
  }
}

interface Gpu {
  name: string;
  totalGb: number;
  freeMb: number;
}

async function readGpu(): Promise<Gpu | null> {
  try {
    const { stdout } = await promisify(execFile)(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,memory.free", "--format=csv,noheader,nounits"],
      { timeout: 5_000 },
    );
    const gpus = stdout.trim().split("\n").map((line) => line.split(",").map((cell) => cell.trim()));
    const sum = (column: number) => gpus.reduce((total, gpu) => total + Number(gpu[column]), 0);
    const [totalMb, freeMb] = [sum(1), sum(2)];
    if (!gpus[0]?.[0] || !Number.isFinite(totalMb + freeMb)) return null;
    const name = gpus.length > 1 ? `${gpus.length}x ${gpus[0][0]}` : gpus[0][0];
    return { name: name.slice(0, 64), totalGb: Math.round(totalMb / 1024), freeMb: Math.round(freeMb) };
  } catch {
    return null;
  }
}
