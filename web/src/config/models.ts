import type {
  ContractConfig,
  Mpp402Challenge,
  MppInfoResponse,
  MppRelayModelInfo,
  OpmlModelConfig,
} from "../types/soroban";

export function isUnverifiedRelay(
  info:
    | Pick<MppInfoResponse, "verification_mode" | "supports_opml_dispute" | "privacy_tier">
    | Pick<Mpp402Challenge, "verification_mode" | "supports_opml_dispute" | "privacy_tier">
    | null
    | undefined,
): boolean {
  if (!info) return false;
  if (info.supports_opml_dispute === false) return true;
  if (info.verification_mode?.toLowerCase() === "unverified_relay") return true;
  if (info.privacy_tier?.toUpperCase() === "UNVERIFIED_RELAY") return true;
  return false;
}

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
  verificationMode: "opml" | "unverified_relay";
  supportsOpmlDispute: boolean;
  provider?: string;
  bedrockModelId?: string;
  region?: string;
  maxContextTokens?: number;
  maxOutputTokens?: number;
  freeTierEnabled?: boolean;
  isAbliterated?: boolean;
}

export function describeModel(params: {
  slot: number;
  modelId?: string | null;
  displayName?: string | null;
  numLayers?: number | null;
  dModel?: number | null;
  quantScheme?: number | null;
  weightsRoot?: string | null;
  unverifiedRelay?: boolean;
  provider?: string | null;
  bedrockModelId?: string | null;
  region?: string | null;
  maxContextTokens?: number | null;
  maxOutputTokens?: number | null;
  freeTierEnabled?: boolean | null;
  isAbliterated?: boolean | null;
}): ModelDescriptor {
  const unverifiedRelay = Boolean(params.unverifiedRelay);
  const rawId = params.modelId?.trim() || "";
  if (unverifiedRelay) {
    const modelId = rawId || `relay-slot-${params.slot}`;
    const name =
      params.displayName?.trim() || (rawId ? cleanRepoName(rawId) : `Relay Model #${params.slot}`);
    const family = params.provider?.trim() || name.split(" ")[0] || "Relay";
    const providerLabel = params.provider?.trim();
    const regionLabel =
      params.region?.trim() && params.region.trim().toLowerCase() !== "global"
        ? params.region.trim()
        : undefined;
    const freeTierEnabled = Boolean(params.freeTierEnabled);
    const isAbliterated = Boolean(
      params.isAbliterated || /abliterat|uncensor/i.test(modelId) || /abliterat|uncensor/i.test(name),
    );
    const compactName = isAbliterated
      ? name.replace(/\s+(?:Abliterated|Uncensored)$/i, "").trim() || name
      : name;
    const shortName =
      compactName.length <= 20 ? compactName : `${compactName.slice(0, 19).trim()}…`;
    const badge = freeTierEnabled
      ? isAbliterated
        ? "Abliterated"
        : "Relay"
      : isAbliterated
        ? "Abliterated · Relay"
        : "UNVERIFIED_RELAY";
    return {
      slot: params.slot,
      modelId,
      name,
      shortName,
      family,
      badge,
      compactBadge: freeTierEnabled ? "Free" : "Relay",
      summary: [
        providerLabel,
        regionLabel,
        freeTierEnabled ? "Tier B relay" : "Tier B · Unverified relay",
      ]
        .filter(Boolean)
        .join(" · "),
      numLayers: Math.max(0, params.numLayers ?? 0),
      dModel: Math.max(0, params.dModel ?? 0),
      quantScheme: params.quantScheme ?? 0,
      weightsRoot: params.weightsRoot?.trim() || "",
      verificationMode: "unverified_relay",
      supportsOpmlDispute: false,
      ...(providerLabel ? { provider: providerLabel } : {}),
      ...(params.bedrockModelId ? { bedrockModelId: params.bedrockModelId } : {}),
      ...(regionLabel ? { region: regionLabel } : {}),
      ...(params.maxContextTokens ? { maxContextTokens: params.maxContextTokens } : {}),
      ...(params.maxOutputTokens ? { maxOutputTokens: params.maxOutputTokens } : {}),
      ...(freeTierEnabled ? { freeTierEnabled: true } : {}),
      ...(isAbliterated ? { isAbliterated: true } : {}),
    };
  }
  const preset = findCatalogModel(params.slot);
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
      verificationMode: "opml",
      supportsOpmlDispute: true,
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
    verificationMode: "opml",
    supportsOpmlDispute: true,
  };
}

export function describeOnChainModel(
  model: OpmlModelConfig,
  options?: { unverifiedRelay?: boolean; bedrockModelId?: string; region?: string },
): ModelDescriptor {
  return describeModel({
    slot: model.modelSlot,
    modelId: model.modelId,
    numLayers: model.numLayers,
    dModel: model.dModel,
    quantScheme: model.quantScheme,
    weightsRoot: model.modelWeightsRootHex,
    unverifiedRelay: options?.unverifiedRelay,
    bedrockModelId: options?.bedrockModelId,
    region: options?.region,
  });
}

export function describeGatewayInfo(info: MppInfoResponse): ModelDescriptor {
  const unverifiedRelay = isUnverifiedRelay(info);
  const matchingRelay = unverifiedRelay
    ? info.models?.find((m) => m.id === info.model_id || m.alias === info.model_id)
    : undefined;
  return describeModel({
    slot: info.model_slot,
    modelId: info.model_id,
    displayName: matchingRelay?.display_name,
    numLayers: info.num_layers,
    dModel: info.d_model,
    quantScheme: info.quant_scheme,
    weightsRoot: info.weights_root,
    unverifiedRelay,
    provider: matchingRelay?.provider,
    bedrockModelId: matchingRelay?.bedrock_model_id ?? info.bedrock_model_id,
    region: matchingRelay?.region ?? info.bedrock_region,
    maxContextTokens: matchingRelay?.max_context_tokens ?? info.max_model_len,
    maxOutputTokens: matchingRelay?.max_output_tokens ?? info.max_new_tokens_cap,
    freeTierEnabled: Boolean(info.free_tier?.enabled && matchingRelay?.free_tier_enabled),
    isAbliterated: matchingRelay?.is_abliterated,
  });
}

export function describeRelayModel(
  spec: MppRelayModelInfo,
  info: MppInfoResponse,
): ModelDescriptor {
  return describeModel({
    slot: info.model_slot,
    modelId: spec.alias || spec.id,
    displayName: spec.display_name,
    numLayers: 0,
    dModel: 0,
    quantScheme: 0,
    weightsRoot: info.weights_root,
    unverifiedRelay: true,
    provider: spec.provider,
    bedrockModelId: spec.bedrock_model_id,
    region: spec.region ?? info.bedrock_region,
    maxContextTokens: spec.max_context_tokens ?? info.max_model_len,
    maxOutputTokens: spec.max_output_tokens ?? info.max_new_tokens_cap,
    freeTierEnabled: Boolean(info.free_tier?.enabled && spec.free_tier_enabled),
    isAbliterated: spec.is_abliterated,
  });
}

export function normalizeWorkerUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function resolveModelWorkerUrl(config: ContractConfig, slot: number): string {
  const specific = config.modelEndpoints?.[String(slot)]?.trim();
  return normalizeWorkerUrl(specific || config.opmlWorkerUrl);
}
