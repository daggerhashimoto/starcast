import type { ContractConfig, MppInfoResponse, OpmlModelConfig } from "../types/soroban";

export interface ModelPreset {
  slot: number;
  modelId: string;
  name: string;
  shortName: string;
  family: string;
  badge: string;
  compactBadge: string;
  summary: string;
  numLayers: number;
  dModel: number;
  quantScheme: number;
  weightsRoot: string;
}

export const SLOT_3_WEIGHTS_ROOT =
  "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87";
export const SLOT_4_WEIGHTS_ROOT =
  "2dd563e5cf6298205f59848903db243fed782f40f549ae329137ce926c619347";

export const MODEL_CATALOG: readonly ModelPreset[] = [
  {
    slot: 3,
    modelId: "Qwen/Qwen3-30B-A3B-Instruct-2507",
    name: "Qwen3 30B-A3B",
    shortName: "Qwen3 30B",
    family: "Qwen3",
    badge: "30B MoE",
    compactBadge: "30B",
    summary: "30.5B MoE · Standard instruct",
    numLayers: 48,
    dModel: 2048,
    quantScheme: 1,
    weightsRoot: SLOT_3_WEIGHTS_ROOT,
  },
  {
    slot: 4,
    modelId: "huihui-ai/Huihui-Qwen3-14B-abliterated-v2",
    name: "Qwen3 14B Abliterated",
    shortName: "Qwen3 14B",
    family: "Qwen3",
    badge: "14B Abliterated",
    compactBadge: "14B",
    summary: "14B dense · Abliterated v2",
    numLayers: 40,
    dModel: 5120,
    quantScheme: 1,
    weightsRoot: SLOT_4_WEIGHTS_ROOT,
  },
] as const;

export function findCatalogModel(slot: number): ModelPreset | undefined {
  return MODEL_CATALOG.find((m) => m.slot === slot);
}

function cleanRepoName(modelId: string): string {
  const leaf = (modelId.split("/").pop() ?? modelId).trim();
  return leaf
    .replace(/^Huihui-/i, "")
    .replace(/-Instruct-\d+$/i, "")
    .replace(/-Instruct$/i, "")
    .replace(/-AWQ$/i, "")
    .replaceAll("-", " ")
    .replace(/\s+/g, " ")
    .trim();
}

function inferCompactBadge(modelId: string, slot: number): string {
  const size = modelId.match(/\b(\d+(?:\.\d+)?[BM])\b/i);
  if (size) return size[1].toUpperCase();
  return `Slot ${slot}`;
}

export interface ModelDescriptor {
  slot: number;
  modelId: string;
  name: string;
  shortName: string;
  family: string;
  badge: string;
  compactBadge: string;
  summary: string;
  numLayers: number;
  dModel: number;
  quantScheme: number;
  weightsRoot: string;
}

export function describeModel(params: {
  slot: number;
  modelId?: string | null;
  numLayers?: number | null;
  dModel?: number | null;
  quantScheme?: number | null;
  weightsRoot?: string | null;
}): ModelDescriptor {
  const preset = findCatalogModel(params.slot);
  const rawId = params.modelId?.trim() || "";
  const matchesPreset =
    !!preset && (!rawId || rawId.toLowerCase() === preset.modelId.toLowerCase());
  if (preset && matchesPreset) {
    return {
      ...preset,
      numLayers: params.numLayers && params.numLayers > 0 ? params.numLayers : preset.numLayers,
      dModel: params.dModel && params.dModel > 0 ? params.dModel : preset.dModel,
      quantScheme:
        params.quantScheme !== undefined && params.quantScheme !== null
          ? params.quantScheme
          : preset.quantScheme,
      weightsRoot: params.weightsRoot?.trim() || preset.weightsRoot,
    };
  }
  const modelId = rawId || `opml-slot-${params.slot}`;
  const name = rawId ? cleanRepoName(rawId) : `Model Slot #${params.slot}`;
  const compactBadge = inferCompactBadge(modelId, params.slot);
  const family = name.split(" ")[0] || "Model";
  const shortName =
    name.length <= 18
      ? name
      : `${family} ${compactBadge}`.trim();
  const abliterated = /abliterat|uncensor/i.test(modelId);
  const badge = abliterated ? `${compactBadge} Abliterated` : compactBadge;
  const numLayers = params.numLayers && params.numLayers > 0 ? params.numLayers : 48;
  const dModel = params.dModel && params.dModel > 0 ? params.dModel : 2048;
  return {
    slot: params.slot,
    modelId,
    name,
    shortName,
    family,
    badge,
    compactBadge,
    summary: `Slot #${params.slot} · ${numLayers} layers · d=${dModel}`,
    numLayers,
    dModel,
    quantScheme: params.quantScheme ?? 1,
    weightsRoot: params.weightsRoot?.trim() || "",
  };
}

export function describeOnChainModel(model: OpmlModelConfig): ModelDescriptor {
  return describeModel({
    slot: model.modelSlot,
    modelId: model.modelId,
    numLayers: model.numLayers,
    dModel: model.dModel,
    quantScheme: model.quantScheme,
    weightsRoot: model.modelWeightsRootHex,
  });
}

export function describeGatewayInfo(info: MppInfoResponse): ModelDescriptor {
  return describeModel({
    slot: info.model_slot,
    modelId: info.model_id,
    numLayers: info.num_layers,
    dModel: info.d_model,
    quantScheme: info.quant_scheme,
    weightsRoot: info.weights_root,
  });
}

export function normalizeWorkerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function resolveModelWorkerUrl(config: ContractConfig, slot: number): string {
  const specific = config.modelEndpoints?.[String(slot)]?.trim();
  return normalizeWorkerUrl(specific || config.opmlWorkerUrl);
}
