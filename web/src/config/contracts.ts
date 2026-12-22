import { isValidContractIdStrKey, isValidPublicKeyStrKey } from "../lib/strkey";
import type { ContractConfig } from "../types/soroban";
import { findCatalogModel, normalizeWorkerUrl } from "./models";

export const DEFAULT_RPC_URL = "https://soroban-testnet.stellar.org";
export const DEFAULT_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
export const DEFAULT_FRIENDBOT_URL = "https://friendbot.stellar.org";

/**
 * Default deployed Stellar Testnet contract IDs (Protocol 30 "Bell" + Protocol 25 "X-Ray").
 * Override live via URL query params (?channel=C...&worker=https://...&judge=C...&token=C...&modelSlot=2) or the Settings drawer.
 * They pay, stake and settle in USDC; see AGENTS.md.
 */
export const DEFAULT_MPP_CHANNEL_ID =
  "CCS4YM2WB4MY3Q6HICSYKR6FQNZRNIBCPWY3RSDZY5Y6Y7PMWN74ZGNZ";
/**
 * Payments, stakes and bonds are in Circle's Testnet USDC. XLM only pays network fees and reserves.
 * The contract ID must be the Stellar Asset Contract of `DEFAULT_ASSET_CODE:DEFAULT_ASSET_ISSUER`.
 */
export const DEFAULT_TOKEN_CONTRACT_ID =
  "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const DEFAULT_ASSET_CODE = "USDC";
export const DEFAULT_ASSET_ISSUER = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
/** The native XLM contract. Channels opened before the move to USDC hold this token. */
export const XLM_TOKEN_CONTRACT_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
export const DEFAULT_OPML_JUDGE_ID =
  "CBBLMFOS4RBM6EQLGM5FFHCVUIXERIVB4TEQDA2EDODOHPGU2OXLKRGD";
export const DEFAULT_DEEPSEEK_MODEL_SLOT = 3;
export const DEFAULT_OPML_MODEL_SLOT = DEFAULT_DEEPSEEK_MODEL_SLOT;
export const DEFAULT_DEEPSEEK_WEIGHTS_ROOT =
  "1682f28031affc5223544a1627f00a52323d7a25a7294fa3fc8614f394560b87";
export const DEFAULT_PROVIDER_ADDRESS =
  "GDOLDCSQMBTUFDIKY5W6AXVOEWAM7NH5BYZV2LEOVY4V5Y4USK4M3SGV";
export const DEFAULT_OPML_WORKER_URL = "https://starcast-gateway.0ai.run";
/** The unified vault that pays for chats by default. The public host also runs its Coordinator. */
export const DEFAULT_MPP_VAULT_ID =
  "CDNXN6XYTAI4HCBGFPIP26IGDESYDWHJ4UUKXZTO6XMZFHZS7FBMNWLN";
export const DEFAULT_VAULT_COORDINATOR_URL = DEFAULT_OPML_WORKER_URL;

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
  tokenContractId: DEFAULT_TOKEN_CONTRACT_ID,
  assetCode: DEFAULT_ASSET_CODE,
  assetIssuer: DEFAULT_ASSET_ISSUER,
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
  mppVaultId: DEFAULT_MPP_VAULT_ID,
  vaultCoordinatorUrl: DEFAULT_VAULT_COORDINATOR_URL,
};

export const STORAGE_KEY = "bitsoroban_contract_config_v6";

/**
 * Built-in contracts from before the move to USDC. Saving any one setting saves them all, so a
 * browser can still hold these without anyone having chosen them. They fall back to the defaults.
 */
const RETIRED_CONTRACT_IDS: readonly string[] = [
  "CCTYBEIBXR4M6F2MZGIF7YT772YL2YP4H4M2BIGTJKLSAVILDNNXO3NH",
  "CDBOXKICWC4Z5S2VK3SV7RGKQ24W6HWJ7MJGGYFXT7EVL57PL75EYHE2",
];

function isCurrentContractId(raw: unknown): raw is string {
  return isValidContractId(raw) && !RETIRED_CONTRACT_IDS.includes(raw.trim());
}

function isNonEmptyString(val: unknown): val is string {
  return typeof val === "string" && val.trim().length > 0;
}

export function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "[::1]" || lower === "::1";
}

/** Allow `https://` for any host, or `http://` strictly for local loopback hosts. */
export function isValidEndpointUrl(raw: unknown): raw is string {
  if (!isNonEmptyString(raw)) return false;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") return isLoopbackHost(parsed.hostname);
    return false;
  } catch {
    return false;
  }
}

export function isValidContractId(raw: unknown): raw is string {
  return isValidContractIdStrKey(raw);
}

export function isValidPublicKey(raw: unknown): raw is string {
  return isValidPublicKeyStrKey(raw);
}

/** A classic Stellar asset code: 1 to 12 letters or digits. */
export function isValidAssetCode(raw: unknown): raw is string {
  return typeof raw === "string" && /^[A-Za-z0-9]{1,12}$/.test(raw.trim());
}

/**
 * Returns true when channels must pay a real external provider address (verifying
 * `challenge.provider_address === config.providerAddress`) rather than routing to
 * the browser's 1-click Testnet demo provider signer.
 */
export function isExternalProviderMode(config: ContractConfig): boolean {
  if (config.providerMode === "external") return true;
  if (config.networkPassphrase !== DEFAULT_NETWORK_PASSPHRASE) return true;
  if (
    config.providerMode !== "demo" &&
    config.providerAddress !== DEFAULT_PROVIDER_ADDRESS
  ) {
    return true;
  }
  return false;
}

function sanitizeModelEndpoints(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^\d+$/.test(key) || !isValidEndpointUrl(val)) continue;
    out[key] = normalizeWorkerUrl(val);
  }
  return Object.keys(out).length ? out : undefined;
}

export function hasExplicitModelSlotParam(): boolean {
  if (typeof window === "undefined") return false;
  const params = new URLSearchParams(window.location.search);
  const raw = params.get("modelSlot");
  const parsed = raw ? Number.parseInt(raw, 10) : NaN;
  return Number.isInteger(parsed) && parsed > 0;
}

export interface UrlConfigOverrides {
  fields: Partial<ContractConfig>;
  keys: (keyof ContractConfig)[];
  hasUntrustedOverride: boolean;
}

/**
 * Strictly validates URL query-parameter overrides and keeps them separate from
 * persisted `localStorage` config so crafted links can never poison stored settings.
 */
export function parseUrlConfigOverrides(search?: string): UrlConfigOverrides {
  const query =
    search !== undefined
      ? search
      : typeof window !== "undefined"
        ? window.location.search
        : "";
  const params = new URLSearchParams(query);
  const fields: Partial<ContractConfig> = {};
  const keys: (keyof ContractConfig)[] = [];
  const add = <K extends keyof ContractConfig>(key: K, value: ContractConfig[K]) => {
    fields[key] = value;
    keys.push(key);
  };

  const urlChannel = params.get("channel") ?? params.get("mppChannel");
  if (isValidContractId(urlChannel)) add("mppChannelId", urlChannel.trim());

  const urlToken = params.get("token") ?? params.get("sac");
  if (isValidContractId(urlToken)) add("tokenContractId", urlToken.trim());

  const urlProvider = params.get("provider");
  if (isValidPublicKey(urlProvider)) {
    add("providerAddress", urlProvider.trim());
    if (urlProvider.trim() !== DEFAULT_PROVIDER_ADDRESS) {
      add("providerMode", "external");
    }
  }

  const urlProviderMode = params.get("providerMode")?.trim().toLowerCase();
  if (urlProviderMode === "external" || urlProviderMode === "demo") {
    add("providerMode", urlProviderMode);
  }

  const urlEngine = params.get("engine");
  if (isValidContractId(urlEngine)) add("engineId", urlEngine.trim());

  const urlVault = params.get("vault");
  if (isValidContractId(urlVault)) add("vaultId", urlVault.trim());

  // `vault` above is the archived GuardedVault; the payment vault has its own parameters.
  const urlMppVault = params.get("mppVault");
  if (isValidContractId(urlMppVault)) add("mppVaultId", urlMppVault.trim());

  const urlCoordinator = params.get("coordinator");
  if (isValidEndpointUrl(urlCoordinator)) {
    add("vaultCoordinatorUrl", normalizeWorkerUrl(urlCoordinator));
  }

  const urlJudge = params.get("judge");
  if (isValidContractId(urlJudge)) add("opmlJudgeId", urlJudge.trim());

  const urlArbiter = params.get("arbiter");
  if (isValidContractId(urlArbiter)) add("aiArbiterId", urlArbiter.trim());

  const urlWorker = params.get("worker");
  if (isValidEndpointUrl(urlWorker)) add("opmlWorkerUrl", normalizeWorkerUrl(urlWorker));

  const urlRpc = params.get("rpc");
  if (isValidEndpointUrl(urlRpc)) add("rpcUrl", normalizeWorkerUrl(urlRpc));

  const urlModelSlot = params.get("modelSlot");
  const parsedModelSlot = urlModelSlot ? Number.parseInt(urlModelSlot, 10) : NaN;
  if (Number.isInteger(parsedModelSlot) && parsedModelSlot > 0) {
    add("opmlModelSlot", parsedModelSlot);
  }

  const urlBitguard = params.get("bitguardId");
  const parsedBitguard = urlBitguard ? Number.parseInt(urlBitguard, 10) : NaN;
  if (Number.isInteger(parsedBitguard) && parsedBitguard > 0) {
    add("bitguardCartridgeId", parsedBitguard);
  }

  const urlTinystory = params.get("tinystoryId");
  const parsedTinystory = urlTinystory ? Number.parseInt(urlTinystory, 10) : NaN;
  if (Number.isInteger(parsedTinystory) && parsedTinystory > 0) {
    add("tinystoryCartridgeId", parsedTinystory);
  }

  const isRemoteUrl = (url: string) => {
    try {
      return !isLoopbackHost(new URL(url).hostname);
    } catch {
      return true;
    }
  };
  const nonLoopbackWorkerOverride =
    !!fields.opmlWorkerUrl &&
    fields.opmlWorkerUrl !== DEFAULT_CONTRACT_CONFIG.opmlWorkerUrl &&
    isRemoteUrl(fields.opmlWorkerUrl);

  const hasUntrustedOverride =
    nonLoopbackWorkerOverride ||
    (fields.mppVaultId !== undefined &&
      fields.mppVaultId !== DEFAULT_CONTRACT_CONFIG.mppVaultId) ||
    (fields.vaultCoordinatorUrl !== undefined &&
      fields.vaultCoordinatorUrl !== DEFAULT_CONTRACT_CONFIG.vaultCoordinatorUrl &&
      isRemoteUrl(fields.vaultCoordinatorUrl)) ||
    (fields.rpcUrl !== undefined && fields.rpcUrl !== DEFAULT_CONTRACT_CONFIG.rpcUrl) ||
    (fields.mppChannelId !== undefined &&
      fields.mppChannelId !== DEFAULT_CONTRACT_CONFIG.mppChannelId) ||
    (fields.opmlJudgeId !== undefined &&
      fields.opmlJudgeId !== DEFAULT_CONTRACT_CONFIG.opmlJudgeId) ||
    (fields.tokenContractId !== undefined &&
      fields.tokenContractId !== DEFAULT_CONTRACT_CONFIG.tokenContractId) ||
    (fields.providerAddress !== undefined &&
      fields.providerAddress !== DEFAULT_CONTRACT_CONFIG.providerAddress);

  return { fields, keys, hasUntrustedOverride };
}

/** The vault and its Coordinator belong together. Empty means the user cleared them in Settings. */
function storedVault({ mppVaultId, vaultCoordinatorUrl }: Partial<ContractConfig>) {
  if (mppVaultId === "" && vaultCoordinatorUrl === "") return { mppVaultId, vaultCoordinatorUrl };
  if (isValidContractId(mppVaultId) && isValidEndpointUrl(vaultCoordinatorUrl))
    return {
      mppVaultId: mppVaultId.trim(),
      vaultCoordinatorUrl: normalizeWorkerUrl(vaultCoordinatorUrl),
    };
  return {
    mppVaultId: DEFAULT_CONTRACT_CONFIG.mppVaultId,
    vaultCoordinatorUrl: DEFAULT_CONTRACT_CONFIG.vaultCoordinatorUrl,
  };
}

export function loadStoredContractConfig(): ContractConfig {
  let stored: Partial<ContractConfig> = {};
  if (typeof window !== "undefined") {
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (raw) {
        stored = JSON.parse(raw) as Partial<ContractConfig>;
      }
    } catch {
      stored = {};
    }
  }

  const resolvedSlot =
    typeof stored.opmlModelSlot === "number" &&
    Number.isInteger(stored.opmlModelSlot) &&
    stored.opmlModelSlot > 0
      ? stored.opmlModelSlot
      : DEFAULT_CONTRACT_CONFIG.opmlModelSlot;
  const modelEndpoints = sanitizeModelEndpoints(stored.modelEndpoints);
  const presetForSlot = findCatalogModel(resolvedSlot);
  const fallbackRoot = presetForSlot?.weightsRoot ?? DEFAULT_CONTRACT_CONFIG.deepseekWeightsRoot;

  return {
    rpcUrl: isValidEndpointUrl(stored.rpcUrl)
      ? normalizeWorkerUrl(stored.rpcUrl)
      : DEFAULT_CONTRACT_CONFIG.rpcUrl,
    networkPassphrase: isNonEmptyString(stored.networkPassphrase)
      ? stored.networkPassphrase.trim()
      : DEFAULT_CONTRACT_CONFIG.networkPassphrase,
    friendbotUrl: isValidEndpointUrl(stored.friendbotUrl)
      ? normalizeWorkerUrl(stored.friendbotUrl)
      : DEFAULT_CONTRACT_CONFIG.friendbotUrl,
    mppChannelId: isCurrentContractId(stored.mppChannelId)
      ? stored.mppChannelId.trim()
      : DEFAULT_CONTRACT_CONFIG.mppChannelId,
    // Settings saved before the move to USDC stored `nativeXlmSacId`; it is ignored.
    tokenContractId: isValidContractId(stored.tokenContractId)
      ? stored.tokenContractId.trim()
      : DEFAULT_CONTRACT_CONFIG.tokenContractId,
    assetCode: isValidAssetCode(stored.assetCode)
      ? stored.assetCode.trim()
      : DEFAULT_CONTRACT_CONFIG.assetCode,
    assetIssuer: isValidPublicKey(stored.assetIssuer)
      ? stored.assetIssuer.trim()
      : DEFAULT_CONTRACT_CONFIG.assetIssuer,
    providerAddress: isValidPublicKey(stored.providerAddress)
      ? stored.providerAddress.trim()
      : DEFAULT_CONTRACT_CONFIG.providerAddress,
    ...(stored.providerMode === "external" || stored.providerMode === "demo"
      ? { providerMode: stored.providerMode }
      : {}),
    deepseekWeightsRoot: isNonEmptyString(stored.deepseekWeightsRoot)
      ? stored.deepseekWeightsRoot.trim()
      : fallbackRoot,
    engineId: isValidContractId(stored.engineId)
      ? stored.engineId.trim()
      : DEFAULT_CONTRACT_CONFIG.engineId,
    vaultId: isValidContractId(stored.vaultId)
      ? stored.vaultId.trim()
      : DEFAULT_CONTRACT_CONFIG.vaultId,
    opmlJudgeId: isCurrentContractId(stored.opmlJudgeId)
      ? stored.opmlJudgeId.trim()
      : DEFAULT_CONTRACT_CONFIG.opmlJudgeId,
    aiArbiterId: isValidContractId(stored.aiArbiterId)
      ? stored.aiArbiterId.trim()
      : DEFAULT_CONTRACT_CONFIG.aiArbiterId,
    opmlWorkerUrl: isValidEndpointUrl(stored.opmlWorkerUrl)
      ? normalizeWorkerUrl(stored.opmlWorkerUrl)
      : DEFAULT_CONTRACT_CONFIG.opmlWorkerUrl,
    opmlModelSlot: resolvedSlot,
    ...(modelEndpoints ? { modelEndpoints } : {}),
    ...(isNonEmptyString(stored.selectedRelayModel)
      ? { selectedRelayModel: stored.selectedRelayModel.trim() }
      : {}),
    bitguardCartridgeId:
      typeof stored.bitguardCartridgeId === "number" &&
      Number.isInteger(stored.bitguardCartridgeId) &&
      stored.bitguardCartridgeId > 0
        ? stored.bitguardCartridgeId
        : DEFAULT_CONTRACT_CONFIG.bitguardCartridgeId,
    tinystoryCartridgeId:
      typeof stored.tinystoryCartridgeId === "number" &&
      Number.isInteger(stored.tinystoryCartridgeId) &&
      stored.tinystoryCartridgeId > 0
        ? stored.tinystoryCartridgeId
        : DEFAULT_CONTRACT_CONFIG.tinystoryCartridgeId,
    ...storedVault(stored),
  };
}

export function loadContractConfig(): ContractConfig {
  const base = loadStoredContractConfig();
  const { fields } = parseUrlConfigOverrides();
  const merged: ContractConfig = { ...base, ...fields };
  if (fields.opmlModelSlot !== undefined) {
    const presetForSlot = findCatalogModel(fields.opmlModelSlot);
    merged.deepseekWeightsRoot =
      presetForSlot?.weightsRoot ?? DEFAULT_CONTRACT_CONFIG.deepseekWeightsRoot;
  }
  return merged;
}

export function saveContractConfig(config: ContractConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(config));
  } catch {
    // Ignore storage quota errors in restricted browsing modes.
  }
}

/**
 * Persist ONLY specific user-edited fields into `localStorage`, leaving any
 * active URL query-parameter overrides strictly memory-only.
 */
export function saveContractConfigPatch(patch: Partial<ContractConfig>): void {
  const stored = loadStoredContractConfig();
  const next: ContractConfig = { ...stored, ...patch };
  if (patch.modelEndpoints === undefined && "modelEndpoints" in patch) {
    delete next.modelEndpoints;
  }
  if (patch.selectedRelayModel === undefined && "selectedRelayModel" in patch) {
    delete next.selectedRelayModel;
  }
  saveContractConfig(next);
}

export function resetContractConfig(): ContractConfig {
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore
  }
  return { ...DEFAULT_CONTRACT_CONFIG };
}

export function hasNonDefaultContracts(config: ContractConfig): boolean {
  return (
    config.mppChannelId !== DEFAULT_CONTRACT_CONFIG.mppChannelId ||
    config.opmlJudgeId !== DEFAULT_CONTRACT_CONFIG.opmlJudgeId ||
    config.tokenContractId !== DEFAULT_CONTRACT_CONFIG.tokenContractId ||
    config.rpcUrl !== DEFAULT_CONTRACT_CONFIG.rpcUrl
  );
}

export function formatHostLabel(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export function stellarExpertTxUrl(txHash: string): string {
  return `https://stellar.expert/explorer/testnet/tx/${encodeURIComponent(txHash)}`;
}

export function stellarLabContractUrl(contractId: string): string {
  return `https://lab.stellar.org/r/testnet/contract/${encodeURIComponent(contractId)}`;
}

export function stellarExpertAccountUrl(address: string): string {
  return `https://stellar.expert/explorer/testnet/account/${encodeURIComponent(address)}`;
}

export function truncateId(id: string, head = 6, tail = 6): string {
  if (id.length <= head + tail + 3) return id;
  return `${id.slice(0, head)}...${id.slice(-tail)}`;
}

/** Units of the payment token per USDC. Wire amounts (`*_stroops`) count units of 1e-7 USDC. */
export const UNITS_PER_USDC = 10_000_000n;

/**
 * Most we offer to pay per operation, in stroops of XLM (0.01 XLM). The network charges the going
 * rate, usually 100, so this only matters when it is busy: at the 100 minimum, a wallet setup can
 * lose out to other DEX trades until it expires.
 */
export const MAX_FEE_PER_OPERATION = "100000";

/** Parse a USDC amount such as `"2.5"` into units. Throws on anything else, like the CLI. */
export function usdcToUnits(usdc: number | string): bigint {
  const str = String(usdc).trim();
  if (!/^\d+(\.\d+)?$/.test(str)) {
    throw new Error(`Invalid USDC amount: "${str}"`);
  }
  const [wholePart, fracPart = ""] = str.split(".");
  if (fracPart.length > 7) {
    throw new Error(`USDC amount "${str}" has more than 7 decimal places.`);
  }
  return BigInt(wholePart) * UNITS_PER_USDC + BigInt(fracPart.padEnd(7, "0") || "0");
}

/** Units as a plain decimal USDC string without trailing zeros (`42000` -> `0.0042`), as in the CLI. */
export function formatUsdcUnits(units: string | bigint | number): string {
  const value = typeof units === "bigint" ? units : BigInt(String(units));
  const neg = value < 0n;
  const abs = neg ? -value : value;
  const whole = abs / UNITS_PER_USDC;
  const frac = (abs % UNITS_PER_USDC).toString().padStart(7, "0").replace(/0+$/, "");
  const formatted = frac.length > 0 ? `${whole}.${frac}` : `${whole}`;
  return neg ? `-${formatted}` : formatted;
}

/** `42000` -> `0.0042 USDC`. */
export function formatUsdc(units: string | bigint | number): string {
  return `${formatUsdcUnits(units)} USDC`;
}

/** A per-token price with its per-1M-token equivalent: `10` -> `0.000001 USDC/token ($1 per 1M tokens)`. */
export function formatPricePerToken(units: string | bigint | number): string {
  const value = typeof units === "bigint" ? units : BigInt(String(units));
  return `${formatUsdcUnits(value)} USDC/token ($${formatUsdcUnits(value * 1_000_000n)} per 1M tokens)`;
}

/** USDC without trailing zeros, for amounts that people chose or compare. */
export function amount(units: bigint): string {
  return formatUsdcUnits(units);
}

/**
 * Metered USDC with at least four decimals (`53000` -> `0.0053`), so running totals keep their width.
 */
export function formatUsdcMeter(units: string | bigint | number): string {
  const n = typeof units === "bigint" ? units : BigInt(String(units));
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const whole = abs / UNITS_PER_USDC;
  const frac = (abs % UNITS_PER_USDC).toString().padStart(7, "0");
  const trimmed = frac.replace(/0+$/, "");
  const displayFrac = trimmed.length < 4 ? frac.slice(0, 4) : trimmed;
  return `${negative ? "-" : ""}${whole.toString()}.${displayFrac}`;
}

/** A wallet balance in USDC with two decimals and thousands separators. */
export function formatBalanceUsdc(units: bigint): string {
  const whole = units / UNITS_PER_USDC;
  const frac = (units % UNITS_PER_USDC).toString().padStart(7, "0").slice(0, 2);
  return `${whole.toLocaleString("en-US")}.${frac}`;
}

/** An XLM amount in stroops (network fees), with at least four decimals. */
export function formatStroopsToXlm(stroops: string | bigint | number): string {
  return formatUsdcMeter(stroops);
}

/** The XLM balance that pays network fees, with two decimals. */
export function formatBalanceXlm(stroops: bigint): string {
  return formatBalanceUsdc(stroops);
}

/**
 * The token a saved channel was opened with. Chats saved before the move to USDC stored it as
 * `nativeXlmSacId`, so they can still be recovered, settled or refunded in that token.
 */
export function openedToken(
  config: ContractConfig & { nativeXlmSacId?: string },
): string | undefined {
  return config.tokenContractId ?? config.nativeXlmSacId;
}

/** How to show amounts of one token. The formatters return the number; `unit` goes after it. */
export interface TokenMoney {
  /** False for a token other than the one this app pays in: never add it to a USDC total. */
  isPayment: boolean;
  unit: string;
  /** Running cost or balance, like `formatUsdcMeter`. */
  meter: (units: string | bigint | number) => string;
  /** Deposit or refund, like `formatUsdcUnits`. */
  amount: (units: string | bigint | number) => string;
}

/** XLM and USDC by name; any other token as raw units, since its decimals are unknown. */
export function tokenMoney(token: string | undefined, config: ContractConfig): TokenMoney {
  const isPayment = token === config.tokenContractId;
  const unit =
    isPayment
      ? config.assetCode
      : token === XLM_TOKEN_CONTRACT_ID
        ? "XLM"
        : token === DEFAULT_TOKEN_CONTRACT_ID
          ? DEFAULT_ASSET_CODE
          : undefined;
  if (unit) return { isPayment, unit, meter: formatUsdcMeter, amount: formatUsdcUnits };
  const raw = (units: string | bigint | number) => String(units);
  return {
    isPayment,
    unit: `units of token ${token ? truncateId(token, 4, 4) : "unknown"}`,
    meter: raw,
    amount: raw,
  };
}
