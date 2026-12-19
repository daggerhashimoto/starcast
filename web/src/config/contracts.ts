import type { ContractConfig } from "../types/soroban";
import { findCatalogModel, normalizeWorkerUrl } from "./models";

export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
export const DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org";

/**
 * Default deployed Stellar Testnet contract IDs (Protocol 30 "Bell" + Protocol 25 "X-Ray").
 * Override live via URL query params (?channel=C...&worker=https://...&judge=C...&sac=C...&modelSlot=2) or the Settings drawer.
 */
export const DEFAULT_MPP_CHANNEL_ID =
  "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH";
export const DEFAULT_NATIVE_XLM_SAC_ID =
  "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const DEFAULT_OPML_JUDGE_ID =
  "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2";
export const DEFAULT_DEEPSEEK_MODEL_SLOT = 3;
export const DEFAULT_OPML_MODEL_SLOT = DEFAULT_DEEPSEEK_MODEL_SLOT;
export const DEFAULT_DEEPSEEK_WEIGHTS_ROOT =
  "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87";
export const DEFAULT_PROVIDER_ADDRESS =
  "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";
export const DEFAULT_OPML_WORKER_URL = "https://starcast-gateway.0ai.run";

// Archived R&D Testnet contracts (preserved for interactive reproducibility)
export const DEFAULT_ENGINE_ID =
  "CBTLILEKTYCITLVZXNS34CZ7LO5PM63VLIA3KX6VQNSHG3KFHKTHDNZO";
export const DEFAULT_VAULT_ID =
  "CCGAVKTG22E6TEUBYFW22UTG3QQ2AF4KRDVQYITOAEDQTMQFEE3HKK7H";
export const DEFAULT_AI_ARBITER_ID =
  "CB3OASGN2LBC3YOQ4PG7UEX3A4UYH2DY7R5OZREYOTVBURQCQCAFBAVX";

export const DEFAULT_BITGUARD_CARTRIDGE_ID = 1;
export const DEFAULT_TINYSTORY_CARTRIDGE_ID = 2;

/** Known funded Testnet address used for read-only simulations before wallet funding, and default beneficiary. */
export const TESTNET_DEPLOYER_ADDRESS = DEFAULT_PROVIDER_ADDRESS;

export const DEFAULT_CONTRACT_CONFIG: ContractConfig = {
  rpcUrl: DEFAULT_RPC_URL,
  networkPassphrase: DEFAULT_NETWORK_PASSPHRASE,
  friendbotUrl: DEFAULT_FRIENDBOT_URL,
  mppChannelId: DEFAULT_MPP_CHANNEL_ID,
  nativeXlmSacId: DEFAULT_NATIVE_XLM_SAC_ID,
  providerAddress: DEFAULT_PROVIDER_ADDRESS,
  deepseekWeightsRoot: DEFAULT_DEEPSEEK_WEIGHTS_ROOT,
  engineId: DEFAULT_ENGINE_ID,
  vaultId: DEFAULT_VAULT_ID,
  opmlJudgeId: DEFAULT_OPML_JUDGE_ID,
  aiArbiterId: DEFAULT_AI_ARBITER_ID,
  opmlWorkerUrl: DEFAULT_OPML_WORKER_URL,
  opmlModelSlot: DEFAULT_OPML_MODEL_SLOT,
  bitguardCartridgeId: DEFAULT_BITGUARD_CARTRIDGE_ID,
  tinystoryCartridgeId: DEFAULT_TINYSTORY_CARTRIDGE_ID,
};

export const STORAGE_KEY = "bitsoroban_contract_config_v6";

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0;
}

function sanitizeModelEndpoints(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d+$/.test(key) || !isNonEmptyString(val)) continue;
    const cleaned = normalizeWorkerUrl(val);
    if (/^https?:\/\//i.test(cleaned)) out[key] = cleaned;
  }
  return Object.keys(out).length ? out : undefined;
}

export function hasExplicitModelSlotParam(): boolean {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("modelSlot");
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(parsed) && parsed > 0;
}

export function loadContractConfig(): ContractConfig {
  let stored: Partial<ContractConfig> = {};
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      stored = JSON.parse(raw) as Partial<ContractConfig>;
    }
  } catch {
    stored = {};
  }

  const params = new URLSearchParams(window.location.search);
  const urlChannel = params.get("channel") ?? params.get("mppChannel");
  const urlSac = params.get("sac") ?? params.get("token");
  const urlProvider = params.get("provider");
  const urlEngine = params.get("engine");
  const urlVault = params.get("vault");
  const urlJudge = params.get("judge");
  const urlArbiter = params.get("arbiter");
  const urlWorker = params.get("worker");
  const urlModelSlot = params.get("modelSlot");
  const urlRpc = params.get("rpc");
  const urlBitguard = params.get("bitguardId");
  const urlTinystory = params.get("tinystoryId");

  const parsedModelSlot = urlModelSlot ? Number.parseInt(urlModelSlot, 10) : NaN;
  const parsedBitguard = urlBitguard ? Number.parseInt(urlBitguard, 10) : NaN;
  const parsedTinystory = urlTinystory ? Number.parseInt(urlTinystory, 10) : NaN;

  const resolvedSlot =
    Number.isInteger(parsedModelSlot) && parsedModelSlot > 0
      ? parsedModelSlot
      : typeof stored.opmlModelSlot === "number" && stored.opmlModelSlot > 0
        ? stored.opmlModelSlot
        : DEFAULT_CONTRACT_CONFIG.opmlModelSlot;
  const modelEndpoints = sanitizeModelEndpoints(stored.modelEndpoints);
  const presetForSlot = findCatalogModel(resolvedSlot);
  const fallbackRoot = presetForSlot?.weightsRoot ?? DEFAULT_CONTRACT_CONFIG.deepseekWeightsRoot;

  return {
    rpcUrl: isNonEmptyString(urlRpc)
      ? urlRpc.trim()
      : isNonEmptyString(stored.rpcUrl)
        ? stored.rpcUrl.trim()
        : DEFAULT_CONTRACT_CONFIG.rpcUrl,
    networkPassphrase: isNonEmptyString(stored.networkPassphrase)
      ? stored.networkPassphrase.trim()
      : DEFAULT_CONTRACT_CONFIG.networkPassphrase,
    friendbotUrl: isNonEmptyString(stored.friendbotUrl)
      ? stored.friendbotUrl.trim()
      : DEFAULT_CONTRACT_CONFIG.friendbotUrl,
    mppChannelId: isNonEmptyString(urlChannel)
      ? urlChannel.trim()
      : isNonEmptyString(stored.mppChannelId)
        ? stored.mppChannelId.trim()
        : DEFAULT_CONTRACT_CONFIG.mppChannelId,
    nativeXlmSacId: isNonEmptyString(urlSac)
      ? urlSac.trim()
      : isNonEmptyString(stored.nativeXlmSacId)
        ? stored.nativeXlmSacId.trim()
        : DEFAULT_CONTRACT_CONFIG.nativeXlmSacId,
    providerAddress: isNonEmptyString(urlProvider)
      ? urlProvider.trim()
      : isNonEmptyString(stored.providerAddress)
        ? stored.providerAddress.trim()
        : DEFAULT_CONTRACT_CONFIG.providerAddress,
    deepseekWeightsRoot:
      Number.isInteger(parsedModelSlot) && parsedModelSlot > 0
        ? fallbackRoot
        : isNonEmptyString(stored.deepseekWeightsRoot)
          ? stored.deepseekWeightsRoot.trim()
          : fallbackRoot,
    engineId: isNonEmptyString(urlEngine)
      ? urlEngine.trim()
      : isNonEmptyString(stored.engineId)
        ? stored.engineId.trim()
        : DEFAULT_CONTRACT_CONFIG.engineId,
    vaultId: isNonEmptyString(urlVault)
      ? urlVault.trim()
      : isNonEmptyString(stored.vaultId)
        ? stored.vaultId.trim()
        : DEFAULT_CONTRACT_CONFIG.vaultId,
    opmlJudgeId: isNonEmptyString(urlJudge)
      ? urlJudge.trim()
      : isNonEmptyString(stored.opmlJudgeId)
        ? stored.opmlJudgeId.trim()
        : DEFAULT_CONTRACT_CONFIG.opmlJudgeId,
    aiArbiterId: isNonEmptyString(urlArbiter)
      ? urlArbiter.trim()
      : isNonEmptyString(stored.aiArbiterId)
        ? stored.aiArbiterId.trim()
        : DEFAULT_CONTRACT_CONFIG.aiArbiterId,
    opmlWorkerUrl: isNonEmptyString(urlWorker)
      ? normalizeWorkerUrl(urlWorker)
      : isNonEmptyString(stored.opmlWorkerUrl)
        ? normalizeWorkerUrl(stored.opmlWorkerUrl)
        : DEFAULT_CONTRACT_CONFIG.opmlWorkerUrl,
    opmlModelSlot: resolvedSlot,
    ...(modelEndpoints ? { modelEndpoints } : {}),
    bitguardCartridgeId:
      Number.isInteger(parsedBitguard) && parsedBitguard > 0
        ? parsedBitguard
        : typeof stored.bitguardCartridgeId === "number" &&
            stored.bitguardCartridgeId > 0
          ? stored.bitguardCartridgeId
          : DEFAULT_CONTRACT_CONFIG.bitguardCartridgeId,
    tinystoryCartridgeId:
      Number.isInteger(parsedTinystory) && parsedTinystory > 0
        ? parsedTinystory
        : typeof stored.tinystoryCartridgeId === "number" &&
            stored.tinystoryCartridgeId > 0
          ? stored.tinystoryCartridgeId
          : DEFAULT_CONTRACT_CONFIG.tinystoryCartridgeId,
  };
}

export function saveContractConfig(config: ContractConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota errors in restricted browsing modes.
  }
}

export function resetContractConfig(): ContractConfig {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore
  }
  return { ...DEFAULT_CONTRACT_CONFIG };
}

export function stellarExpertTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

export function stellarLabContractUrl(contractId: string): string {
  return `https://lab.stellar.org/r/testnet/contract/${contractId}`;
}

export function stellarExpertAccountUrl(address: string): string {
  return `https://stellar.expert/explorer/testnet/account/${address}`;
}

export function truncateId(id: string, head = 6, tail = 6): string {
  if (id.length <= head + tail + 3) return id;
  return `${id.slice(0, head)}...${id.slice(-tail)}`;
}

export function formatStroopsToXlm(stroops: string | bigint | number): string {
  const n = typeof stroops === "bigint" ? stroops : BigInt(String(stroops));
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const whole = abs / 10_000_000n;
  const frac = (abs % 10_000_000n).toString().padStart(7, "0");
  const trimmed = frac.replace(/0+$/, "");
  const displayFrac = trimmed.length < 4 ? frac.slice(0, 4) : trimmed;
  return `${negative ? "-" : ""}${whole.toString()}.${displayFrac}`;
}

export function formatBalanceXlm(stroops: bigint): string {
  const whole = stroops / 10_000_000n;
  const frac = (stroops % 10_000_000n).toString().padStart(7, "0").slice(0, 2);
  return `${whole.toLocaleString("en-US")}.${frac}`;
}
